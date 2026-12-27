import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, sep } from 'node:path'
import { EXIT, SiteError } from './errors.ts'
import { type IgnoreLayer, isIgnored, parseIgnoreFile } from './gitignore.ts'
import { LINK_FILE } from './link.ts'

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
	entries: directory =>
		readdirSync(directory, { withFileTypes: true }).map(entry => ({
			name: entry.name,
			kind: entry.isSymbolicLink() ? 'link' : entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : 'other',
		})),
	text: file => {
		try {
			return readFileSync(file, 'utf8')
		} catch {
			return null
		}
	},
}

/** Folders with what is installed or built, and git's own. Nua Site takes nothing from most of them either. */
const NEVER_SENT_FOLDERS = new Set(['.git', 'node_modules', 'dist', '.astro', '.wrangler', '.output', '.vercel', '.netlify', '.cache', '.turbo'])
const SYSTEM_FILES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini'])
const SECRET_NAMES = new Set(['.npmrc', '.netrc', '.pgpass', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'])
const SECRET_PREFIXES = ['.env', '.dev.vars']
const SECRET_ENDINGS = ['.pem', '.key', '.p12', '.pfx']

/** Far more than a push may have: a folder this large is not one site. */
const MAX_FILES = 20_000

function isSecret(name: string): boolean {
	return SECRET_NAMES.has(name) || SECRET_PREFIXES.some(prefix => name.startsWith(prefix)) || SECRET_ENDINGS.some(ending => name.endsWith(ending))
}

/**
 * The files of the folder that belong to the site. Secrets, git's folder, dependencies and build output stay out whatever
 * .gitignore says, symbolic links too (they may lead out of the folder); then .gitignore decides, as in git.
 */
export function listFolder(root: string, disk: FolderReader = DISK, outerLayers: IgnoreLayer[] = layersAbove(root, disk)): FolderListing {
	const listing: FolderListing = { paths: [], leftOut: [], ignored: 0 }

	const visit = (directory: string, above: readonly IgnoreLayer[]) => {
		const absolute = directory === '' ? root : join(root, ...directory.split('/'))
		const own = disk.text(join(absolute, '.gitignore'))
		const layers = own === null ? above : [...above, layerOf(own, directory === '' ? '' : `${directory}/`)]
		for (const { name, kind } of disk.entries(absolute).toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
			const path = directory === '' ? name : `${directory}/${name}`
			const lowerName = name.toLowerCase()
			if (path === LINK_FILE || SYSTEM_FILES.has(lowerName)) continue
			if (isSecret(lowerName)) listing.leftOut.push({ path, reason: 'secret' })
			else if (NEVER_SENT_FOLDERS.has(lowerName)) listing.leftOut.push({ path, reason: 'dependencies-or-build' })
			else if (isIgnored(layers, path, kind === 'directory')) listing.ignored++
			else if (kind === 'link') listing.leftOut.push({ path, reason: 'symbolic-link' })
			else if (kind === 'other') listing.leftOut.push({ path, reason: 'not-a-file' })
			else if (kind === 'directory') visit(path, layers)
			else if (listing.paths.push(path) > MAX_FILES) throw tooManyFiles()
		}
	}
	visit('', outerLayers)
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

function layerOf(text: string, prefix: string): IgnoreLayer {
	return { rules: parseIgnoreFile(text), pathFor: path => (path.startsWith(prefix) ? path.slice(prefix.length) : null) }
}

/** The ignore files that apply from outside the site: the user's own, the repository's, and those of the folders above. */
function layersAbove(root: string, disk: FolderReader): IgnoreLayer[] {
	const everywhere = disk.text(userIgnoreFile(root))
	const layers: IgnoreLayer[] = everywhere === null ? [] : [layerOf(everywhere, '')]
	const top = repositoryOf(root)
	if (top === null) return layers
	const inside = relative(top, root).split(sep).filter(name => name !== '')
	/** Rules of a folder above the site see its paths with the folders between them in front. */
	const add = (text: string | null, between: string[]) => {
		if (text !== null) layers.push({ rules: parseIgnoreFile(text), pathFor: path => [...between, path].join('/') })
	}
	add(disk.text(join(top, '.git', 'info', 'exclude')), inside)
	for (let depth = 0; depth < inside.length; depth++) add(disk.text(join(top, ...inside.slice(0, depth), '.gitignore')), inside.slice(depth))
	return layers
}

function repositoryOf(root: string): string | null {
	for (let directory = root;; directory = dirname(directory)) {
		if (existsSync(join(directory, '.git'))) return directory
		if (directory === dirname(directory)) return null
	}
}

function userIgnoreFile(root: string): string {
	const configured = spawnSync('git', ['config', '--path', 'core.excludesFile'], { cwd: root, encoding: 'utf8' })
	const file = configured.status === 0 ? configured.stdout.trim() : ''
	return file === '' ? join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'ignore') : file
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
