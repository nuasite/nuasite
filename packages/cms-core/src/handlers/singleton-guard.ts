/**
 * A singleton is one file the site reads by name, so its entry may be edited but not deleted, renamed or joined by
 * another. Every entry mutation asks here, whichever client it came from.
 *
 * The question is asked about the file, not only about the collection named in the request: the same file can be
 * addressed through another name (the dev API takes the folder for the collection, and several collections can share
 * a base).
 */

import path from 'node:path'
import { normalizeBasePath } from '../base-path.ts'
import { DEFAULT_ENTRY_PATTERN } from '../check-entries.ts'
import { globLoaderFiles, portRunsLoaderPattern } from '../collection-scanner.ts'
import { type DeclaredCollection, type DeclaredSingleton, type ParseCache, readContentConfig } from '../content-config-ast.ts'
import { globToRegExp } from '../fs/glob.ts'
import type { CmsFileSystem } from '../fs/types.ts'

export interface SingletonGuardDeps {
	fs: CmsFileSystem
	contentDir: string
	parseCache: ParseCache
	/**
	 * Keeps every other mutation that touches a singleton waiting until this one is committed, so that two at once
	 * do not each count the entries before the other's write. Resolves to `false` when the wait was given up.
	 */
	holdSingletons?: () => Promise<boolean>
}

interface Singleton {
	name: string
	/** What a person knows it by. */
	label: string
	base: string
	/** The loader's patterns, or `null` when they cannot be run here: its files are then told only by the collection's name. */
	patterns: string[] | null
}

const ENTRY_FILE = /\.(?:mdx?|json|ya?ml)$/

const BUSY = 'Another change of a single entry has not finished in time; nothing was changed. Try again.'

/**
 * Why the entry at `sourcePath` must stay where it is, or `null` when it may go: no singleton loads it, or the
 * singleton keeps another entry (one that ended up with several has to be brought back to one). `moved` is what goes
 * with the entry, the folder in a layout where the folder carries its name.
 */
export async function refusalOfSingletonLoss(
	deps: SingletonGuardDeps,
	collection: string,
	sourcePath: string,
	action: 'deleted' | 'renamed',
	moved = sourcePath,
): Promise<string | null> {
	const isFolder = moved !== sourcePath
	const loadsEntry = (one: Singleton) => one.patterns === null ? one.name === collection : loads(one.base, one.patterns, sourcePath)
	const concerned = (await readSingletons(deps)).filter(one => isFolder || loadsEntry(one))
	if (concerned.length === 0) return null
	if (!await holdSingletons(deps)) return BUSY

	for (const one of concerned) {
		// Without its patterns there is no telling which of the files are its own.
		const files = one.patterns === null ? [] : await entryFiles(deps.fs, one)
		const remaining = files.filter(file => !isWithin(moved, file))
		const losesEntry = loadsEntry(one) || remaining.length < files.length
		if (losesEntry && remaining.length === 0) {
			return `"${one.label}" is a single entry that the site depends on, so it cannot be ${action}. You can edit it instead.`
		}
	}
	return null
}

/**
 * Why no entry may be added at `targetPath`, or `null` when it may: always for a singleton whose entry is missing.
 * `collection` is the one the entry is created in; a move into place names none.
 */
export async function refusalOfSingletonAddition(deps: SingletonGuardDeps, targetPath: string, collection?: string): Promise<string | null> {
	const concerned = (await readSingletons(deps)).filter(one =>
		one.name === collection || (one.patterns !== null && loads(one.base, one.patterns, targetPath))
	)
	if (concerned.length === 0) return null
	if (!await holdSingletons(deps)) return BUSY

	for (const one of concerned) {
		const [existing] = await entryFiles(deps.fs, one)
		if (existing !== undefined) return `"${one.label}" can have only one entry, and it already has one: ${existing}`
	}
	return null
}

async function holdSingletons(deps: SingletonGuardDeps): Promise<boolean> {
	return deps.holdSingletons === undefined || await deps.holdSingletons()
}

async function readSingletons(deps: SingletonGuardDeps): Promise<Singleton[]> {
	const { singletons, declared } = await readContentConfig(deps.fs, deps.parseCache)
	return singletons.map(one => ({
		name: one.name,
		label: one.label ?? one.name,
		...loaderOf(deps, one, declared.find(({ name }) => name === one.name)),
	}))
}

function loaderOf(
	deps: SingletonGuardDeps,
	singleton: DeclaredSingleton,
	declared: DeclaredCollection | undefined,
): Pick<Singleton, 'base' | 'patterns'> {
	if (declared?.loaderFile !== undefined) return { base: '.', patterns: [normalizeBasePath(declared.loaderFile)] }
	const base = normalizeBasePath(singleton.loaderBase ?? declared?.loaderBase ?? `${deps.contentDir}/${singleton.name}`)
	if (declared?.noLoader) return { base, patterns: [DEFAULT_ENTRY_PATTERN] }
	const patterns = singleton.loaderPattern === undefined ? declared?.loaderPatterns : [singleton.loaderPattern]
	return { base, patterns: patterns?.every(portRunsLoaderPattern) ? patterns : null }
}

const isNegated = (pattern: string): boolean => pattern.startsWith('!')

/** Whether `file` is `moved` or lies in it. Case aside, as in {@link loads}. */
function isWithin(moved: string, file: string): boolean {
	return `${file}/`.toLowerCase().startsWith(`${moved}/`.toLowerCase())
}

/** Whether a loader with these patterns loads `file`; a `!` pattern takes files out again. */
function loads(base: string, patterns: string[], file: string): boolean {
	const relative = path.posix.relative(base, file)
	// Case aside: on a case-insensitive disk `SITE` opens `site.json` too.
	const matches = (pattern: string) => new RegExp(globToRegExp(path.posix.normalize(pattern)).source, 'i').test(relative)
	return patterns.some(one => !isNegated(one) && matches(one)) && !patterns.some(one => isNegated(one) && matches(one.slice(1)))
}

/** The entries a singleton has, root-relative, the ones the collection scan lists. */
async function entryFiles(fs: CmsFileSystem, { base, patterns }: Singleton): Promise<string[]> {
	const listed = await Promise.all(
		(patterns ?? [DEFAULT_ENTRY_PATTERN]).filter(one => !isNegated(one)).map(one => globLoaderFiles(fs, base, one)),
	)
	return listed.flat()
		.map(relative => path.posix.join(base, relative))
		.filter(file => ENTRY_FILE.test(file) && (patterns === null || loads(base, patterns, file)))
}
