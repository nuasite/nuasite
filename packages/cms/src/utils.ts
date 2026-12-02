import { createHash } from 'node:crypto'
import path from 'node:path'
import { getProjectRoot } from './config.ts'
import { currentProjectContext } from './project/context.ts'
import type { ManifestEntry } from './types.ts'

/**
 * Normalize a page path by removing query strings, hashes, and trailing slashes.
 * Handles both full URLs and plain pathnames.
 * Examples: '/about/' -> '/about', 'http://localhost/about?x=1' -> '/about'
 */
export function normalizePagePath(url: string): string {
	let pathname: string
	try {
		const parsed = new URL(url)
		pathname = parsed.pathname
	} catch {
		pathname = url.split('?')[0]?.split('#')[0] ?? ''
	}
	if (pathname.length > 1 && pathname.endsWith('/')) {
		pathname = pathname.slice(0, -1)
	}
	return pathname || '/'
}

/**
 * Generate a SHA256 hash of the given content
 */
export function sha256(content: string): string {
	return createHash('sha256').update(content, 'utf8').digest('hex')
}

/**
 * Generate a short hash (first 12 characters of SHA256)
 * Used for stableId to keep it reasonably short but still unique
 */
export function shortHash(content: string): string {
	return sha256(content).substring(0, 12)
}

/**
 * Generate a stable ID for an element based on its content and context.
 * This ID survives rebuilds as long as the content and structure remain similar.
 *
 * Components:
 * - tag name
 * - first 50 chars of text content
 * - source path (if available)
 */
export function generateStableId(
	tag: string,
	text: string,
	sourcePath?: string,
): string {
	const components = [
		tag,
		text.substring(0, 50).trim(),
		sourcePath || '',
	]

	return shortHash(components.join('|'))
}

/**
 * Generate a hash of the source snippet for conflict detection.
 * If the source file changes, this hash will differ from what's stored in manifest.
 */
export function generateSourceHash(sourceSnippet: string): string {
	return sha256(sourceSnippet)
}

/**
 * Generate a content hash for the entire manifest (all entries).
 * Used for quick drift detection without comparing individual entries.
 */
export function generateManifestContentHash(entries: Record<string, ManifestEntry>): string {
	// Sort keys for deterministic hashing
	const sortedKeys = Object.keys(entries).sort()
	const content = sortedKeys.map(key => {
		const entry = entries[key]!
		// Hash only content-relevant fields, not generated IDs
		return `${entry.tag}|${entry.text}|${entry.html || ''}|${entry.sourcePath || ''}`
	}).join('\n')

	return sha256(content)
}

/**
 * Generate per-source-file hashes for granular conflict detection.
 * Maps source file path -> hash of all entries from that file.
 */
export function generateSourceFileHashes(entries: Record<string, ManifestEntry>): Record<string, string> {
	// Group entries by source file
	const entriesByFile: Record<string, ManifestEntry[]> = {}

	for (const entry of Object.values(entries)) {
		const sourcePath = entry.sourcePath
		if (sourcePath) {
			if (!entriesByFile[sourcePath]) {
				entriesByFile[sourcePath] = []
			}
			entriesByFile[sourcePath].push(entry)
		}
	}

	// Generate hash for each file
	const hashes: Record<string, string> = {}
	for (const [filePath, fileEntries] of Object.entries(entriesByFile)) {
		// Sort entries by line number for determinism
		const sorted = fileEntries.sort((a, b) => (a.sourceLine || 0) - (b.sourceLine || 0))
		const content = sorted.map(e => `${e.sourceLine || 0}|${e.text}|${e.sourceSnippet || ''}`).join('\n')
		hashes[filePath] = sha256(content)
	}

	return hashes
}

// ============================================================================
// Regex Utility
// ============================================================================

/**
 * Escape special regex characters in a string for use in `new RegExp()`.
 */
export function escapeRegex(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Escape a string for safe use as a replacement in `String.prototype.replace()`.
 * Prevents `$1`, `$$`, `$&` etc. from being interpreted as backreferences.
 */
export function escapeReplacement(str: string): string {
	return str.replace(/\$/g, '$$$$')
}

// ============================================================================
// Path Resolution
// ============================================================================

/**
 * Resolve a source path to an absolute filesystem path.
 * If the path is already absolute it is returned as-is; otherwise it is
 * joined with the project root directory.
 */
export function resolveSourcePath(sourcePath: string): string {
	return path.isAbsolute(sourcePath) ? sourcePath : path.join(getProjectRoot(), sourcePath)
}

// ============================================================================
// Path Validation
// ============================================================================

/**
 * Resolve a user-provided file path and ensure it stays within the project root.
 * Throws if the resolved path escapes the project boundary.
 */
export function resolveAndValidatePath(filePath: string): string {
	const projectRoot = getProjectRoot()
	const resolvedRoot = path.resolve(projectRoot)
	// Absolute filesystem paths (e.g. /Users/...) stay intact;
	// project-relative paths with a leading slash (e.g. /src/content/...) get it stripped
	const isAbsoluteFs = filePath.startsWith(resolvedRoot)
	const normalizedPath = (!isAbsoluteFs && filePath.startsWith('/')) ? filePath.slice(1) : filePath
	const fullPath = path.isAbsolute(normalizedPath) ? path.resolve(normalizedPath) : path.resolve(projectRoot, normalizedPath)

	// Ensure the resolved path is within the project root
	if (!fullPath.startsWith(resolvedRoot + path.sep) && fullPath !== resolvedRoot) {
		throw new Error(`Path traversal detected: ${filePath}`)
	}

	return fullPath
}

// ============================================================================
// File Lock
// ============================================================================

/**
 * How long a write waits for another write of the same file. A write holds the lock while it may fetch
 * a remote image (15 s timeout each) and compile the file (under 0.5 s for 230 KB of `.astro`): 60 s
 * covers several such fetches, and a lock a cut-off request never released fails the wait instead.
 */
export const FILE_LOCK_WAIT_MS = 60_000

/** Another write held the file's lock for longer than the wait allows; the file was not touched. */
export class FileLockTimeoutError extends Error {
	constructor(filePath: string, waitMs: number) {
		super(
			`Another write to ${filePath} has held it for over ${
				waitMs / 1000
			} s; nothing was changed. If that write was cut off, the file stays locked until the editor restarts`,
		)
		this.name = 'FileLockTimeoutError'
	}
}

/**
 * Acquire a per-file lock for safe read-modify-write operations.
 * Returns a release function to call when done. Rejects with {@link FileLockTimeoutError} when
 * the lock is still held after `waitMs`: a request cut off while it held the lock never releases it.
 */
export async function acquireFileLock(filePath: string, waitMs = FILE_LOCK_WAIT_MS): Promise<() => void> {
	const fileLocks = currentProjectContext().state.fileLocks
	const key = path.resolve(filePath)
	const deadline = Date.now() + waitMs

	// Wait for any existing lock on this file
	for (let held = fileLocks.get(key); held; held = fileLocks.get(key)) {
		if (!await settlesWithin(held, deadline - Date.now())) throw new FileLockTimeoutError(filePath, waitMs)
	}

	let release!: () => void
	const lockPromise = new Promise<void>((resolve) => {
		release = resolve
	})
	fileLocks.set(key, lockPromise)

	return () => {
		fileLocks.delete(key)
		release()
	}
}

/** Whether `promise` settles within `ms`; the timer is cleared as soon as it does. */
async function settlesWithin(promise: Promise<void>, ms: number): Promise<boolean> {
	if (ms <= 0) return false
	let timer: ReturnType<typeof setTimeout> | undefined
	const timedOut = new Promise<false>(resolve => {
		timer = setTimeout(() => resolve(false), ms)
	})
	try {
		return await Promise.race([promise.then(() => true), timedOut])
	} finally {
		clearTimeout(timer)
	}
}

export { slugify } from './shared.ts'

/**
 * Return the first non-empty, trimmed line from a text block (e.g. markdown body).
 */
export function firstNonEmptyLine(text: string | undefined): string | undefined {
	return text
		?.split('\n')
		.find((line) => line.trim().length > 0)
		?.trim()
}

/**
 * Type-safe check for Node.js system errors (ENOENT, EEXIST, etc.).
 */
export function isNodeError(error: unknown, code: string): boolean {
	return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === code
}

/**
 * Escape HTML special characters to prevent injection.
 * Covers &, <, >, ", and ' — the full set needed for both text content and attribute values.
 */
export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
}

/**
 * Compute a POSIX-style relative import path from one file to another.
 * Ensures the result starts with `./' or `../` and uses forward slashes.
 */
export function relativeImportPath(fromFile: string, toFile: string): string {
	const fromDir = path.dirname(fromFile)
	let rel = path.relative(fromDir, toFile).split(path.sep).join('/')
	if (!rel.startsWith('.')) rel = `./${rel}`
	return rel
}
