import { createHash } from 'node:crypto'
import { createReadStream, type Dirent, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { EXIT, SiteError } from './errors.ts'
import { type IgnoreRules, ignoreRules } from './ignore-rules.ts'
import { LINK_FILE } from './link.ts'
import { isErrorCode } from './private-store.ts'

export interface LocalFile {
	/** Relative to the site, with `/` on every system. */
	path: string
	size: number
	/** `sha256:` and 64 hex digits. */
	hash: string
}

export type LeftOutReason = 'secret' | 'symbolic-link' | 'dependencies-or-build' | 'not-a-file'

export interface LeftOut {
	path: string
	reason: LeftOutReason
}

export interface FolderListing {
	paths: string[]
	leftOut: LeftOut[]
	/** How many files and folders .gitignore keeps out. */
	ignored: number
}

/** What the listing reads of a disk. */
export interface FolderReader {
	entries(directory: string): { name: string; kind: 'file' | 'directory' | 'link' | 'other' }[]
	/** Null when there is no such file. */
	text(file: string): string | null
}

const DISK: FolderReader = {
	entries: directory => {
		let entries: Dirent[]
		try {
			entries = readdirSync(directory, { withFileTypes: true })
		} catch {
			throw unreadable(directory)
		}
		return entries.map(entry => ({
			name: entry.name,
			kind: entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
		}))
	},
	text: file => {
		try {
			return readFileSync(file, 'utf8')
		} catch (error) {
			if (isErrorCode(error, 'ENOENT') || isErrorCode(error, 'ENOTDIR')) return null
			// Rules that are there and cannot be read are not the same as no rules.
			throw unreadable(file)
		}
	},
}

/** Folders with what is installed or built, and git's own. Nua Site takes nothing from most of them either. */
const NEVER_SENT_FOLDERS = new Set(['.git', 'node_modules', 'dist', '.astro', '.wrangler', '.output', '.vercel', '.netlify', '.cache', '.turbo'])
const SYSTEM_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
const SECRET_NAMES = new Set(['.npmrc', '.netrc', '.pgpass', '.pypirc', '.git-credentials', '.htpasswd'])
const SECRET_PREFIXES = ['.env', '.dev.vars', '.yarnrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']
const SECRET_ENDINGS = ['.env', '.pem', '.key', '.p12', '.pfx', '.ppk', '.jks', '.keystore']
/** Data under a name like this may be honest content of a site, so a person is asked instead. */
const SECRET_SOUNDING = /(^auth(?!or)|credential|secret|password|service[-_.]?account).*\.(json|ya?ml|toml|ini|conf|cfg|xml|csv|txt)$/i

/** Far more than a push may have: a folder this large is not one site. */
const MAX_FILES = 20_000

function isSecret(name: string): boolean {
	return SECRET_NAMES.has(name) || name.includes('.tfstate') || SECRET_PREFIXES.some(prefix => name.startsWith(prefix))
		|| SECRET_ENDINGS.some(ending => name.endsWith(ending))
}

export function soundsSecret(path: string): boolean {
	return SECRET_SOUNDING.test(basename(path))
}

/**
 * The files of the folder that belong to the site. Secrets, git's folder, dependencies and build output stay out whatever
 * .gitignore says, symbolic links too (they may lead out of the folder); then .gitignore decides, as in git.
 */
export function listFolder(root: string, disk: FolderReader = DISK, outer: IgnoreRules = ignoreRules(root, disk)): FolderListing {
	const listing: FolderListing = { paths: [], leftOut: [], ignored: 0 }

	const visit = (directory: string, above: IgnoreRules) => {
		const entries = disk.entries(join(root, directory)).toSorted((a, b) => (a.name < b.name ? -1 : 1))
		const rules = above.inside(directory, entries.map(({ name }) => name))
		for (const { name, kind } of entries) {
			const path = directory === '' ? name : `${directory}/${name}`
			const lowerName = name.toLowerCase()
			if (path === LINK_FILE || SYSTEM_FILES.has(lowerName)) continue
			if (isSecret(lowerName)) listing.leftOut.push({ path, reason: 'secret' })
			else if (NEVER_SENT_FOLDERS.has(lowerName)) listing.leftOut.push({ path, reason: 'dependencies-or-build' })
			else if (rules.leavesOut(path, kind === 'directory')) listing.ignored++
			else if (kind === 'link') listing.leftOut.push({ path, reason: 'symbolic-link' })
			else if (kind === 'other') listing.leftOut.push({ path, reason: 'not-a-file' })
			else if (kind === 'directory') visit(path, rules)
			else if (listing.paths.push(path) > MAX_FILES) throw tooManyFiles()
		}
	}
	visit('', outer)
	return listing
}

function tooManyFiles(): SiteError {
	return new SiteError({
		code: 'too_many_files',
		exit: EXIT.failed,
		message: `This folder has more than ${MAX_FILES} files.`,
		next: 'Check that it is the folder of the site, and put what does not belong to it into .gitignore.',
	})
}

const HASHED_AT_ONCE = 8

export async function hashFiles(root: string, paths: readonly string[]): Promise<LocalFile[]> {
	const files: LocalFile[] = []
	await inParallel(paths, HASHED_AT_ONCE, async (path, index) => {
		const digest = createHash('sha256')
		let size = 0
		try {
			for await (const chunk of createReadStream(join(root, ...path.split('/')))) {
				digest.update(chunk)
				size += chunk.length
			}
		} catch {
			throw unreadable(path)
		}
		files[index] = { path, size, hash: `sha256:${digest.digest('hex')}` }
	})
	return files
}

/** The bytes the hash was made of; anything else on the disk by now is not what the person agreed to send. */
export async function readHashed(root: string, { path, hash }: LocalFile): Promise<Uint8Array<ArrayBuffer>> {
	let bytes: Uint8Array<ArrayBuffer>
	try {
		bytes = new Uint8Array(readFileSync(join(root, ...path.split('/'))))
	} catch {
		throw unreadable(path)
	}
	if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` === hash) return bytes
	throw new SiteError({
		code: 'file_changed',
		exit: EXIT.failed,
		message: `${path} changed while the push was running. Nothing was written to the site.`,
		next: 'Run nua push again.',
	})
}

function unreadable(path: string): SiteError {
	return new SiteError({
		code: 'file_unreadable',
		exit: EXIT.failed,
		message: `${path} cannot be read.`,
		next: `Check ${basename(path)}, or put it into .gitignore.`,
	})
}

export async function inParallel<T>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
	let next = 0
	let failed = false
	const worker = async () => {
		while (next < items.length && !failed) {
			const index = next++
			try {
				await work(items[index]!, index)
			} catch (error) {
				failed = true
				throw error
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}
