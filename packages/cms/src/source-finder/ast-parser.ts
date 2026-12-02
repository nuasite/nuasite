import type { Node as AstroNode } from '@astrojs/compiler/types'
import { parse as parseBabel } from '@babel/parser'
import type { File } from '@babel/types'
import { analyzeAstroScript } from '@nuasite/cms-core'

import { getErrorCollector } from '../error-collector.ts'
import { currentProjectContext, projectFiles } from '../project/context.ts'
import { getParsedFileCache } from './cache.ts'
import type { BabelFile, CachedParsedFile, ParsedAstroFile } from './types.ts'
import { extractImports, extractPropAliases, extractVariableDefinitions } from './variable-extraction.ts'

// ============================================================================
// Astro File Parsing
// ============================================================================

/**
 * Parse an Astro file and return both template AST and frontmatter content
 */
export async function parseAstroFile(content: string): Promise<ParsedAstroFile> {
	const result = await currentProjectContext().parseAstro(content, { position: true })

	// Find frontmatter node
	let frontmatterContent: string | null = null
	let frontmatterStartLine = 0

	for (const child of result.ast.children) {
		if (child.type === 'frontmatter') {
			frontmatterContent = child.value
			frontmatterStartLine = child.position?.start.line ?? 1
			break
		}
	}

	return {
		ast: result.ast,
		frontmatterContent,
		frontmatterStartLine,
	}
}

/**
 * Parse frontmatter JavaScript/TypeScript with Babel
 * @param content - The frontmatter content to parse
 * @param filePath - Optional file path for error reporting
 */
export function parseFrontmatter(content: string, filePath?: string): BabelFile | null {
	const file = parseFrontmatterFile(content, filePath)
	return file ? toBabelFile(file) : null
}

function parseFrontmatterFile(content: string, filePath?: string): File | null {
	try {
		return parseBabel(content, {
			sourceType: 'module',
			plugins: ['typescript'],
			errorRecovery: true,
		})
	} catch (error) {
		// Record parse errors for aggregated reporting
		if (filePath) {
			getErrorCollector().addWarning(
				`Frontmatter parse: ${filePath}`,
				error instanceof Error ? error.message : String(error),
			)
		}
		return null
	}
}

/** The extractors walk Babel's tree through the narrower local node types. */
function toBabelFile(file: File): BabelFile {
	return file as unknown as BabelFile
}

// ============================================================================
// Cached File Access
// ============================================================================

/**
 * Get a cached parsed file, parsing it if not cached.
 * Concurrent lookups of the same file share one parse (within a request; see `InFlight`).
 */
export async function getCachedParsedFile(filePath: string): Promise<CachedParsedFile | null> {
	const cache = getParsedFileCache()
	const cached = cache.get(filePath)
	if (cached) return cached

	// Keyed by the file's version too: a lookup after a change never joins a parse of the older content.
	const state = currentProjectContext().state
	return state.parsing.join(`${filePath}\0${state.fileVersion(filePath)}`, () => parseAndCacheFile(filePath, cache))
}

async function parseAndCacheFile(
	filePath: string,
	cache: Map<string, CachedParsedFile>,
): Promise<CachedParsedFile | null> {
	const state = currentProjectContext().state
	const versionAtRead = state.fileVersion(filePath)
	/** Cached only when the file has not changed since it was read: a late parse of older content must not replace a newer one. */
	const keep = (entry: CachedParsedFile): CachedParsedFile => {
		if (state.fileVersion(filePath) === versionAtRead) cache.set(filePath, entry)
		return entry
	}
	try {
		const content = await projectFiles().readFile(filePath)
		// A parse of the same content that another request finished while this one read.
		const settled = cache.get(filePath)
		if (settled?.content === content) return settled
		const earlier = state.takeEarlierParse(filePath, content)
		if (earlier) return keep(earlier)
		const lines = content.split('\n')

		// Only parse .astro files with AST
		if (!filePath.endsWith('.astro')) {
			// For tsx/jsx, just cache content/lines for regex search
			const entry: CachedParsedFile = {
				content,
				lines,
				ast: { type: 'root', children: [] } as unknown as AstroNode,
				frontmatterContent: null,
				frontmatterAnalysis: null,
				frontmatterStartLine: 0,
				variableDefinitions: [],
				propAliases: new Map(),
				imports: [],
			}
			return keep(entry)
		}

		const { ast, frontmatterContent, frontmatterStartLine } = await parseAstroFile(content)

		let variableDefinitions: CachedParsedFile['variableDefinitions'] = []
		let propAliases: Map<string, string> = new Map()
		let imports: CachedParsedFile['imports'] = []
		const frontmatterFile = frontmatterContent ? parseFrontmatterFile(frontmatterContent, filePath) : null
		if (frontmatterFile) {
			const frontmatterAst = toBabelFile(frontmatterFile)
			variableDefinitions = extractVariableDefinitions(frontmatterAst, frontmatterStartLine)
			propAliases = extractPropAliases(frontmatterAst)
			imports = extractImports(frontmatterAst)
		}

		const entry: CachedParsedFile = {
			content,
			lines,
			ast,
			frontmatterContent,
			frontmatterAnalysis: frontmatterFile ? analyzeAstroScript(frontmatterFile) : null,
			frontmatterStartLine,
			variableDefinitions,
			propAliases,
			imports,
		}

		return keep(entry)
	} catch {
		state.forgetEarlierParse(filePath)
		return null
	}
}
