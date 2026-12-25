import { analyzeAstroScript, type AstroSourceAnalysis, globToRegExp, parseFrontmatter as parseMarkdownFrontmatter } from '@nuasite/cms-core'
import path from 'node:path'

import { getProjectRoot } from '../config.ts'
import { projectFiles } from '../project/context.ts'
import type { CollectionDefinition, ManifestEntry } from '../types.ts'
import { resolveSourcePath } from '../utils.ts'
import { getCachedParsedFile } from './ast-parser.ts'
import { aliasedImportCandidates } from './import-aliases.ts'
import { projectRelativeSource } from './source-files.ts'
import type { CachedParsedFile } from './types.ts'
import { resolveImportPath } from './variable-extraction.ts'

/** Files whose imports and `astro:content` calls the walk reads. */
const MODULE_FILE = /\.(astro|[cm]?[jt]sx?)$/
/** Markdown pages: the walk follows their frontmatter `layout` and, in MDX, their ESM. */
const MARKDOWN_FILE = /\.mdx?$/

const NO_ANALYSIS: AstroSourceAnalysis = { imports: [], collectionCalls: [], collectionBindings: [] }

/** Analysis of a parsed script module, dropped together with its parse when the file changes. */
const scriptAnalyses = new WeakMap<CachedParsedFile, AstroSourceAnalysis>()

function analysisOf(filePath: string, parsed: CachedParsedFile): AstroSourceAnalysis {
	if (filePath.endsWith('.astro')) return parsed.frontmatterAnalysis ?? NO_ANALYSIS
	let analysis = scriptAnalyses.get(parsed)
	if (!analysis) {
		analysis = analyzeAstroScript(parsed.content)
		scriptAnalyses.set(parsed, analysis)
	}
	return analysis
}

/** The modules a source names outside its import declarations: re-exports (`export … from`) and `import('…')`. */
function otherModules(source: string): string[] {
	const named = source.matchAll(/\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+\w+)?|\{[^}]*\})\s*from\s*(['"])(.+?)\1|\bimport\(\s*(['"])(.+?)\3/g)
	return Array.from(named, match => match[2] ?? match[4]).filter(module => module !== undefined)
}

/** The patterns of the source's `import.meta.glob(…)` and `Astro.glob(…)` calls: one list for each call that spells them out. */
function globCalls(source: string): string[][] {
	const calls = source.matchAll(/\b(?:import\.meta\.glob(?:Eager)?|Astro\.glob)\s*(?:<[^()]*>)?\(\s*(\[[^\]]*\]|(['"`])[^'"`]*\2)/g)
	return Array.from(calls, ([, patterns = '']) => Array.from(patterns.matchAll(/(['"`])(.*?)\1/g), match => match[2] ?? ''))
}

/** The files (absolute) a glob call written in `importer` loads. */
async function globbedFiles(patterns: readonly string[], importer: string): Promise<string[]> {
	const root = getProjectRoot()
	const absolute = async (pattern: string): Promise<string[]> => {
		if (pattern.startsWith('/')) return [path.join(root, pattern)]
		if (pattern.startsWith('.')) return [path.resolve(path.dirname(importer), pattern)]
		return pattern.startsWith('**') ? [path.join(root, pattern)] : aliasedImportCandidates(pattern)
	}
	const all = async (list: readonly string[]) => (await Promise.all(list.map(absolute))).flat()
	const wanted = await all(patterns.filter(pattern => !pattern.startsWith('!')))
	const unwanted = (await all(patterns.filter(pattern => pattern.startsWith('!')).map(pattern => pattern.slice(1)))).map(globToRegExp)

	const found = new Set<string>()
	const walk = async (dir: string, matches: RegExp, deep: boolean): Promise<void> => {
		const entries = await projectFiles().readdir(dir).catch(() => [])
		for (const entry of entries) {
			const file = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				if (deep && entry.name !== 'node_modules' && !entry.name.startsWith('.')) await walk(file, matches, deep)
			} else if (matches.test(file) && !unwanted.some(pattern => pattern.test(file))) {
				found.add(file)
			}
		}
	}
	for (const pattern of wanted) {
		const fixed = pattern.split(/[*?{[]/)[0] ?? ''
		const dir = path.dirname(`${fixed}x`)
		await walk(dir, globToRegExp(pattern), pattern.slice(dir.length + 1).includes('/'))
	}
	return [...found]
}

/** What the static module graph of some files holds. */
interface ModuleGraph {
	/** Every file in it (absolute), data files the modules import included. */
	files: Set<string>
	/** Collections read through `astro:content` by a literal name. */
	read: Set<string>
	/** A `getCollection` name is not a literal. */
	readsAny: boolean
	/** At least one of the files it starts from is a module or markdown page that exists. */
	found: boolean
}

async function moduleGraph(files: readonly string[]): Promise<ModuleGraph> {
	const reached = new Set<string>()
	const read = new Set<string>()
	const visited = new Set<string>()
	let readsAny = false

	function record(analysis: AstroSourceAnalysis): void {
		for (const call of analysis.collectionCalls) {
			if (call.collectionName !== null) read.add(call.collectionName)
			else if (call.accessor === 'getCollection') readsAny = true
		}
	}

	async function follow(sources: readonly string[], importer: string): Promise<void> {
		await Promise.all(sources.map(async source => {
			const imported = await resolveImportPath(source, importer)
			if (!imported) return
			reached.add(path.normalize(imported))
			await visit(path.normalize(imported))
		}))
	}

	/** Whether the file is a module or markdown page that was read. */
	async function visit(filePath: string): Promise<boolean> {
		if (visited.has(filePath)) return false
		if (MODULE_FILE.test(filePath)) {
			visited.add(filePath)
			const parsed = await getCachedParsedFile(filePath)
			if (!parsed) return false
			const analysis = analysisOf(filePath, parsed)
			record(analysis)
			await follow([...analysis.imports.map(({ source }) => source), ...otherModules(parsed.content)], filePath)
			for (const patterns of globCalls(parsed.content)) {
				await Promise.all((await globbedFiles(patterns, filePath)).map(async file => {
					reached.add(file)
					await visit(file)
				}))
			}
			return true
		}
		if (MARKDOWN_FILE.test(filePath)) {
			visited.add(filePath)
			let content: string
			try {
				content = await projectFiles().readFile(filePath)
			} catch {
				return false
			}
			const { frontmatter, content: body } = parseMarkdownFrontmatter(content)
			const sources = typeof frontmatter.layout === 'string' ? [frontmatter.layout] : []
			if (filePath.endsWith('.mdx')) {
				const analysis = analyzeAstroScript(mdxEsm(body))
				record(analysis)
				sources.push(...analysis.imports.map(({ source }) => source))
			}
			await follow(sources, filePath)
			return true
		}
		return false
	}

	const roots = files.map(file => resolveSourcePath(file))
	const found = await Promise.all(roots.map(visit))
	return { files: new Set([...roots, ...reached]), read, readsAny, found: found.some(Boolean) }
}

/**
 * The files (root-relative) a page can be built from: `files` and everything they import, directly or
 * not. Text found by its content anywhere else is another page's, however equal it reads.
 */
export async function filesBehind(files: readonly string[]): Promise<Set<string>> {
	return new Set([...(await moduleGraph(files)).files].map(projectRelativeSource))
}

/**
 * The collections read through `astro:content` in the static module graph of `files`, plus the
 * `seeds` and every collection they reference. All of them when no file of `files` is a module or
 * markdown page that exists (a dynamic route's page found by URL) or a `getCollection` name is not a literal.
 */
export async function collectionsReadBy(
	files: readonly string[],
	collections: Record<string, CollectionDefinition>,
	seeds: Iterable<string> = [],
): Promise<Set<string>> {
	const { read, readsAny, found } = await moduleGraph(files)
	if (readsAny || !found) return new Set(Object.keys(collections))

	for (const seed of seeds) read.add(seed)
	// A rendered entry can show the entries its reference fields point to.
	const queue = [...read]
	for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
		for (const field of collections[name]?.fields ?? []) {
			const referenced = field.type === 'reference' || (field.type === 'array' && field.itemType === 'reference') ? field.collection : undefined
			if (referenced && !read.has(referenced)) {
				read.add(referenced)
				queue.push(referenced)
			}
		}
	}
	return new Set([...read].filter(name => collections[name]))
}

/**
 * The collections a page reads, walked from its own files, the files it is rendered from and every
 * file one of its elements is annotated with. The collections its entries are tagged with are seeds.
 */
export function collectionsReadByPage(
	entries: Record<string, ManifestEntry>,
	files: readonly string[],
	collections: Record<string, CollectionDefinition>,
): Promise<Set<string>> {
	const shown = Object.values(entries).flatMap(({ collectionName }) => collectionName ? [collectionName] : [])
	return collectionsReadBy(renderedBy(entries, files), collections, shown)
}

/** {@link filesBehind} a page: walked from the same files as {@link collectionsReadByPage}. */
export function filesBehindPage(entries: Record<string, ManifestEntry>, files: readonly string[]): Promise<Set<string>> {
	return filesBehind(renderedBy(entries, files))
}

function renderedBy(entries: Record<string, ManifestEntry>, files: readonly string[]): string[] {
	const rendered = new Set(files.map(projectRelativeSource))
	for (const { sourcePath } of Object.values(entries)) {
		// Annotations name templates; a collection data file an entry was attributed to is no root.
		if (sourcePath && MODULE_FILE.test(sourcePath)) rendered.add(projectRelativeSource(sourcePath))
	}
	return [...rendered]
}

/**
 * The ESM of an MDX body: blocks whose first line starts with `import` or `export`, up to a blank
 * line, as MDX reads them. Fenced code is skipped.
 */
function mdxEsm(body: string): string {
	const blocks: string[] = []
	let inFence = false
	let block: string[] | undefined
	for (const line of body.split('\n')) {
		if (/^(```|~~~)/.test(line)) inFence = !inFence
		if (inFence || line.trim() === '') {
			if (block) blocks.push(block.join('\n'))
			block = undefined
		} else if (block) block.push(line)
		else if (/^(import|export)\b/.test(line)) block = [line]
	}
	if (block) blocks.push(block.join('\n'))
	return blocks.join('\n')
}

/** The data files of the entries of `names`, as the indexes spell them (project-relative). */
export function entryFilesOf(names: ReadonlySet<string>, collections: Record<string, CollectionDefinition>): Set<string> {
	const files = new Set<string>()
	for (const name of names) {
		for (const entry of collections[name]?.entries ?? []) files.add(entry.sourcePath)
	}
	return files
}
