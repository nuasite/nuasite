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
import { type DeclaredCollection, type ParseCache, type ParsedCollection, readContentConfig } from '../content-config-ast.ts'
import { globToRegExp } from '../fs/glob.ts'
import type { CmsFileSystem } from '../fs/types.ts'

interface SingletonGuardDeps {
	fs: CmsFileSystem
	contentDir: string
	parseCache: ParseCache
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

/** Why the entry at `sourcePath` must stay where it is, or `null` when no singleton loads it. */
export async function refusalOfSingletonLoss(
	deps: SingletonGuardDeps,
	collection: string,
	sourcePath: string,
	action: 'deleted' | 'renamed',
): Promise<string | null> {
	const owner = (await readSingletons(deps)).find(one => one.patterns === null ? one.name === collection : loads(one.base, one.patterns, sourcePath))
	return owner ? `"${owner.label}" is a single entry that the site depends on, so it cannot be ${action}. You can edit it instead.` : null
}

/**
 * Why no entry may be added at `targetPath`, or `null` when it may: always for a singleton whose entry is missing.
 * `collection` is the one the entry is created in; a move into place names none.
 */
export async function refusalOfSingletonAddition(deps: SingletonGuardDeps, targetPath: string, collection?: string): Promise<string | null> {
	for (const one of await readSingletons(deps)) {
		if (one.name !== collection && !(one.patterns && loads(one.base, one.patterns, targetPath))) continue
		const [existing] = await entryFiles(deps.fs, one)
		if (existing !== undefined) return `"${one.label}" can have only one entry, and it already has one: ${existing}`
	}
	return null
}

async function readSingletons(deps: SingletonGuardDeps): Promise<Singleton[]> {
	const { parsed, declared } = await readContentConfig(deps.fs, deps.parseCache)
	return [...parsed.values()].filter(one => one.singleton).map(one => ({
		name: one.name,
		label: one.label ?? one.name,
		...loaderOf(deps, one, declared.find(({ name }) => name === one.name)),
	}))
}

function loaderOf(
	deps: SingletonGuardDeps,
	parsed: ParsedCollection,
	declared: DeclaredCollection | undefined,
): Pick<Singleton, 'base' | 'patterns'> {
	if (declared?.loaderFile !== undefined) return { base: '.', patterns: [normalizeBasePath(declared.loaderFile)] }
	const base = normalizeBasePath(parsed.loaderBase ?? declared?.loaderBase ?? `${deps.contentDir}/${parsed.name}`)
	if (declared?.noLoader) return { base, patterns: [DEFAULT_ENTRY_PATTERN] }
	const patterns = parsed.loaderPattern === undefined ? declared?.loaderPatterns : [parsed.loaderPattern]
	return { base, patterns: patterns?.every(portRunsLoaderPattern) ? patterns : null }
}

const isNegated = (pattern: string): boolean => pattern.startsWith('!')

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
