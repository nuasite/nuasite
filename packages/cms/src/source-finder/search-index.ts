import type { ComponentNode, ElementNode, Node as AstroNode, TextNode } from '@astrojs/compiler/types'
import { parse as parseBabel } from '@babel/parser'
import type { Expression } from '@babel/types'
import path from 'node:path'

import { getProjectRoot } from '../config.ts'
import { currentProjectContext, projectFiles } from '../project/context.ts'
import { forEachYielding } from '../project/host-yield.ts'
import { escapeRegex } from '../utils.ts'
import { buildDefinitionPath, parseExpressionPath } from './ast-extractors.ts'
import { getCachedParsedFile } from './ast-parser.ts'
import {
	addToImageSearchIndex,
	addToTextSearchIndex,
	getDirectoryCache,
	getDirtyFiles,
	getImageSearchIndex,
	getMarkdownFileCache,
	getTextSearchIndex,
	getTranslationKeyIndex,
	isSearchIndexInitialized,
	removeAllFromIndexes,
	removeFileFromIndexes,
	setCollectionTextIndex,
	setSearchIndexInitialized,
} from './cache.ts'
import { definitionSnippet, extractAstroImageOriginalUrl, extractImageSnippet, normalizeText } from './snippet-utils.ts'
import type { CachedParsedFile, ImageIndexEntry, SearchIndexEntry, SourceLocation } from './types.ts'

/** Collection data files live under this path — used to prefer them over templates */
const CONTENT_DIR_PREFIX = 'src/content/'

function isCollectionFile(file: string): boolean {
	return file.includes(CONTENT_DIR_PREFIX)
}

// ============================================================================
// File Collection
// ============================================================================

/**
 * Collect all .astro files in a directory recursively
 */
export async function collectAstroFiles(dir: string): Promise<string[]> {
	const cache = getDirectoryCache()
	const cached = cache.get(dir)
	if (cached) return cached

	const results: string[] = []

	try {
		const entries = await projectFiles().readdir(dir)

		await Promise.all(entries.map(async (entry) => {
			const fullPath = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				const subFiles = await collectAstroFiles(fullPath)
				results.push(...subFiles)
			} else if (entry.isFile() && (entry.name.endsWith('.astro') || entry.name.endsWith('.tsx') || entry.name.endsWith('.jsx'))) {
				results.push(fullPath)
			}
		}))
	} catch {
		// Directory doesn't exist
	}

	cache.set(dir, results)
	return results
}

// ============================================================================
// Index Initialization
// ============================================================================

/**
 * Initialize search index by pre-scanning all source files.
 * This is much faster than searching per-entry.
 * Safe to call concurrently — callers share one build (within a request; see `InFlight`).
 */
export async function initializeSearchIndex(): Promise<void> {
	if (isSearchIndexInitialized()) return
	await currentProjectContext().state.searchIndexBuild.join('index', doInitializeSearchIndex)
}

async function doInitializeSearchIndex(): Promise<void> {
	const state = currentProjectContext().state
	const clearsAtStart = state.clears
	const marksAtStart = state.marks
	const srcDir = path.join(getProjectRoot(), 'src')
	const searchDirs = [
		path.join(srcDir, 'components'),
		path.join(srcDir, 'pages'),
		path.join(srcDir, 'layouts'),
	]

	// Collect all Astro files first
	const allFiles: string[] = []
	for (const dir of searchDirs) {
		try {
			const files = await collectAstroFiles(dir)
			allFiles.push(...files)
		} catch {
			// Directory doesn't exist
		}
	}

	const parsed = await Promise.all(allFiles.map(filePath => getCachedParsedFile(filePath).catch(() => null)))
	// Image-like values from content collection data files (JSON/YAML), and text values from translation
	// dictionaries under i18n/locales folders, for `{t(locale, 'key')}`-rendered content whose text lives in JSON.
	const dataFiles = await readContentCollectionData()
	const translationFiles = await readTranslationFiles()

	// A full clear since the start: what was read may predate it, so the next use builds again.
	if (state.clears !== clearsAtStart) return
	// Everything is read: the index is replaced in one go, so a build another request runs beside this
	// one, or one cut off halfway, never leaves a mix of both. Files are indexed in path order, as lookups
	// that take the first of several equal matches must not depend on which read finished first.
	removeAllFromIndexes()
	allFiles.forEach((filePath, index) => {
		const cached = parsed[index]
		if (!cached) return
		const relFile = path.relative(getProjectRoot(), filePath)
		indexFileContent(cached, relFile)
		indexFileImages(cached, relFile)
	})
	for (const { filePath, content } of dataFiles) indexDataFileImages(filePath, content)
	for (const { filePath, content } of translationFiles) indexJsonTextValues(content, path.relative(getProjectRoot(), filePath))
	setSearchIndexInitialized(true)
	// A file that changed while this build read may have been read before the change: the next reindex reads it again.
	for (const [file, mark] of state.changedFiles) {
		if (mark > marksAtStart) state.dirtyFiles.set(file, mark)
	}
}

// ============================================================================
// Incremental Re-indexing
// ============================================================================

/**
 * Re-index only files that changed since the last indexing.
 * Much faster than a full rebuild — only re-parses dirty files.
 * Safe to call concurrently — callers share one run (within a request; see `InFlight`).
 *
 * Also clears the markdown file cache so collection content is re-read.
 */
export async function reindexDirtyFiles(): Promise<void> {
	if (getDirtyFiles().size === 0) return
	await currentProjectContext().state.reindex.join('index', doReindexDirtyFiles)
}

async function doReindexDirtyFiles(): Promise<void> {
	const dirty = [...getDirtyFiles()]
	if (dirty.length === 0) return

	const projectRoot = getProjectRoot()

	// Also clear the markdown file cache and collection text index
	// so collection content is re-read and re-indexed from disk
	getMarkdownFileCache().clear()
	setCollectionTextIndex(null)

	const state = currentProjectContext().state
	for (const [absPath, mark] of dirty) {
		const relFile = path.relative(projectRoot, absPath)
		const index = await readForReindex(absPath)
		// Changed again since this read: a reindex that read the newer content indexes it, not this older one.
		if (state.changedFiles.get(absPath) !== mark) continue
		// The file's entries are replaced only once it is read, with no turn of the event loop between:
		// a reindex beside this one, or one cut off, never leaves the file half indexed or indexed twice.
		removeFileFromIndexes(relFile)
		index?.(relFile)
		// A file stays dirty until it is indexed, so one a cut-off reindex never reached is indexed by the next.
		getDirtyFiles().delete(absPath)
	}
}

/** Reads a changed file for the index: what indexes it, or nothing when it is gone or holds nothing to index. */
async function readForReindex(absPath: string): Promise<((relFile: string) => void) | undefined> {
	if (absPath.endsWith('.astro') || absPath.endsWith('.tsx') || absPath.endsWith('.jsx')) {
		const cached = await getCachedParsedFile(absPath).catch(() => null)
		if (!cached) return undefined
		return relFile => {
			indexFileContent(cached, relFile)
			indexFileImages(cached, relFile)
		}
	}
	if (!DATA_FILE_PATTERN.test(absPath)) return undefined
	let content: string
	try {
		content = await projectFiles().readFile(absPath)
	} catch {
		return undefined
	}
	return relFile => {
		// Content collection data file — re-index images from it
		indexDataFileImages(absPath, content)
		if (isTranslationFilePath(absPath)) indexJsonTextValues(content, relFile)
	}
}

// ============================================================================
// Content Indexing
// ============================================================================

// Helper for indexing - get text content from node
// Treats <br> elements as whitespace to match rendered HTML behavior
function getTextContent(node: AstroNode): string {
	if (node.type === 'text') {
		return (node as TextNode).value
	}
	// Treat <br> elements as whitespace (they create line breaks in rendered HTML)
	if (node.type === 'element' && (node as ElementNode).name.toLowerCase() === 'br') {
		return ' '
	}
	// Treat <wbr> elements as empty (word break opportunity, no visible content)
	if (node.type === 'element' && (node as ElementNode).name.toLowerCase() === 'wbr') {
		return ''
	}
	if ('children' in node && Array.isArray(node.children)) {
		return node.children.map(getTextContent).join('')
	}
	return ''
}

// Helper for indexing - check for expression children
function hasExpressionChild(node: AstroNode): { found: boolean; varNames: string[] } {
	const varNames: string[] = []
	if (node.type === 'expression') {
		const exprText = getTextContent(node)
		const fullPath = parseExpressionPath(exprText)
		if (fullPath) {
			varNames.push(fullPath)
		}
		return { found: true, varNames }
	}
	if ('children' in node && Array.isArray(node.children)) {
		for (const child of node.children) {
			const result = hasExpressionChild(child)
			if (result.found) {
				varNames.push(...result.varNames)
			}
		}
	}
	return { found: varNames.length > 0, varNames }
}

/**
 * Extract complete tag snippet including content and indentation.
 * Local version for indexing (to avoid circular dependency)
 */
function extractCompleteTagSnippet(lines: string[], startLine: number, tag: string): string {
	const escapedTag = escapeRegex(tag)
	const openTagPattern = new RegExp(`<${escapedTag}(?:[\\s>]|$)`, 'gi')
	const selfClosingPattern = new RegExp(`<${escapedTag}[^>]*/>`, 'gi')
	const closeTagPattern = new RegExp(`</${escapedTag}>`, 'gi')

	let actualStartLine = startLine
	const startLineContent = lines[startLine] || ''
	if (!openTagPattern.test(startLineContent)) {
		for (let i = startLine - 1; i >= Math.max(0, startLine - 20); i--) {
			const line = lines[i]
			if (!line) continue
			openTagPattern.lastIndex = 0
			if (openTagPattern.test(line)) {
				actualStartLine = i
				break
			}
		}
	}

	const snippetLines: string[] = []
	let depth = 0
	let foundClosing = false

	for (let i = actualStartLine; i < Math.min(actualStartLine + 30, lines.length); i++) {
		const line = lines[i] ?? ''

		// Preserve blank lines verbatim so the writer's `content.includes(snippet)`
		// check passes — file content has the blank lines, the snippet must too.
		snippetLines.push(line)
		if (!line) continue

		const openTags = countMatches(line, openTagPattern)
		const selfClosing = countMatches(line, selfClosingPattern)
		const closeTags = countMatches(line, closeTagPattern)

		depth += openTags - selfClosing - closeTags

		if (selfClosing > 0 || (depth <= 0 && (closeTags > 0 || openTags > 0))) {
			foundClosing = true
			break
		}
	}

	if (!foundClosing && snippetLines.length > 1) {
		return snippetLines[0]!
	}

	return snippetLines.join('\n')
}

/** Count global-regex matches on a string without allocating the match array. */
function countMatches(str: string, pattern: RegExp): number {
	pattern.lastIndex = 0
	let count = 0
	while (pattern.exec(str) !== null) count++
	return count
}

/**
 * Extract the opening tag from source lines with its start line number.
 * Local version for indexing (to avoid circular dependency)
 */
function extractOpeningTagWithLine(
	lines: string[],
	startLine: number,
	tag: string,
): { snippet: string; startLine: number } | undefined {
	const escapedTag = escapeRegex(tag)
	const openTagPattern = new RegExp(`<${escapedTag}(?:[\\s>]|$)`, 'gi')
	const openTagMatcher = new RegExp(`<${escapedTag}[^>]*>`, 'i')
	const selfClosingMatcher = new RegExp(`<${escapedTag}[^>]*/\\s*>`, 'i')

	let actualStartLine = startLine
	const startLineContent = lines[startLine] || ''
	if (!openTagPattern.test(startLineContent)) {
		for (let i = startLine - 1; i >= Math.max(0, startLine - 20); i--) {
			const line = lines[i]
			if (!line) continue
			openTagPattern.lastIndex = 0
			if (openTagPattern.test(line)) {
				actualStartLine = i
				break
			}
		}
	}

	const snippetLines: string[] = []
	for (let i = actualStartLine; i < Math.min(actualStartLine + 10, lines.length); i++) {
		const line = lines[i]
		if (!line) continue

		snippetLines.push(line)
		const combined = snippetLines.join('\n')

		const openTagMatch = combined.match(openTagMatcher)
		if (openTagMatch) {
			return { snippet: openTagMatch[0], startLine: actualStartLine }
		}

		const selfClosingMatch = combined.match(selfClosingMatcher)
		if (selfClosingMatch) {
			return { snippet: selfClosingMatch[0], startLine: actualStartLine }
		}
	}

	return undefined
}

/**
 * Extract a plain string from a JS expression source when it is a single string
 * literal — `'foo'`, `"foo"`, or a substitution-free template literal `` `foo` ``.
 * Returns null for anything else (variables, calls, concatenation, templates with `${}`).
 *
 * Used to index component props authored as `prop={\`literal text\`}` — the
 * Astro compiler exposes the raw expression source, not the resolved value.
 */
export function extractSimpleStringLiteral(exprText: string): string | null {
	const trimmed = exprText.trim()
	if (trimmed.length < 2) return null
	const quote = trimmed[0]
	if (quote !== "'" && quote !== '"' && quote !== '`') return null
	if (trimmed[trimmed.length - 1] !== quote) return null
	const inner = trimmed.slice(1, -1)
	// Reject template literals containing `${...}` substitutions — only literal templates qualify.
	if (quote === '`') {
		// `\\` → escaped backslash (still literal), `\$` → escaped dollar (still literal),
		// any other `$` followed by `{` means an expression substitution.
		const stripped = inner.replace(/\\[\\$`]/g, '')
		if (/\$\{/.test(stripped)) return null
	} else if (/[\r\n]/.test(inner)) {
		// Multi-line plain string isn't valid JS; bail.
		return null
	}
	// Decode common escapes: \\ \' \" \` \n \r \t plus generic `\X`.
	return inner.replace(/\\(.)/g, (_, ch) => {
		if (ch === 'n') return '\n'
		if (ch === 'r') return '\r'
		if (ch === 't') return '\t'
		return ch
	})
}

/**
 * Index all searchable text content from a parsed file
 */
export function indexFileContent(cached: CachedParsedFile, relFile: string): void {
	// Walk AST and collect all text elements
	function visit(node: AstroNode, parentExpression: AstroNode | null) {
		// Track the nearest ancestor expression node (contains .map() context)
		const currentExpr = node.type === 'expression' ? node : parentExpression

		if ((node.type === 'element' || node.type === 'component')) {
			const elemNode = node as ElementNode | ComponentNode
			const tag = elemNode.name.toLowerCase()
			const textContent = getTextContent(elemNode)
			const normalizedText = normalizeText(textContent)
			const line = elemNode.position?.start.line ?? 0

			// Variable references are indexed by their *resolved* value, so we don't
			// gate on the rendered expression text length — `<li>{t}</li>` has
			// textContent "t" (length 1) but resolves to real strings via .map().
			const exprInfo = hasExpressionChild(elemNode)
			if (exprInfo.found && exprInfo.varNames.length > 0) {
				for (const exprPath of exprInfo.varNames) {
					let directMatch = false
					for (const def of cached.variableDefinitions) {
						const defPath = buildDefinitionPath(def)
						if (defPath === exprPath) {
							directMatch = true
							const normalizedDef = normalizeText(def.value)

							addToTextSearchIndex({
								file: relFile,
								line: def.line,
								snippet: definitionSnippet(cached.lines, def),
								type: 'variable',
								variableName: defPath,
								definitionLine: def.line,
								normalizedText: normalizedDef,
								tag,
							})
						}
					}

					// `.map()`-driven {item.label} — trace the loop param through to the
					// data source array and index every concrete element.
					if (!directMatch && currentExpr) {
						indexExpressionTextRef(exprPath, currentExpr, cached, relFile, tag)
					}
				}
			}

			if (normalizedText && normalizedText.length >= 2) {
				// Index static text content. The snippet keeps its wrapping tag: the
				// writer's fallbacks (inline-child replacement, `<br>` normalization)
				// need the complete element to reason about what is inside it.
				const snippet = extractCompleteTagSnippet(cached.lines, line - 1, tag)
				const openingTagInfo = extractOpeningTagWithLine(cached.lines, line - 1, tag)

				addToTextSearchIndex({
					file: relFile,
					line,
					snippet,
					openingTagSnippet: openingTagInfo?.snippet,
					type: 'static',
					normalizedText,
					tag,
				})
			}

			// Also index component props
			if (node.type === 'component') {
				for (const attr of elemNode.attributes) {
					if (attr.type !== 'attribute' || !attr.value) continue

					let propValue: string | null = null
					if (attr.kind === 'quoted') {
						propValue = attr.value
					} else if (attr.kind === 'expression') {
						// Common author pattern: pass a string-literal prop with backticks
						// (e.g. `heading={\`Tři bytové domy...\`}`) so smart quotes can sit
						// inside without escaping. Render-time the value is plain text — to
						// the dev-middleware fallback, the rendered element looks like static
						// content. Index the literal so source lookup can find the call site.
						propValue = extractSimpleStringLiteral(attr.value)
					}
					if (!propValue) continue

					const normalizedValue = normalizeText(propValue)
					if (!normalizedValue || normalizedValue.length < 2) continue

					addToTextSearchIndex({
						file: relFile,
						line: attr.position?.start.line ?? line,
						snippet: cached.lines[(attr.position?.start.line ?? line) - 1] || '',
						type: 'prop',
						variableName: attr.name,
						normalizedText: normalizedValue,
						tag,
					})
				}
			}
		}

		if ('children' in node && Array.isArray(node.children)) {
			for (const child of node.children) {
				visit(child, currentExpr)
			}
		}
	}

	visit(cached.ast, null)
}

/**
 * Index text from an expression-based `{loopVar.prop}` (or `{loopVar}`) by tracing
 * the loop variable through enclosing `.map()` calls back to the data source array,
 * then adding every concrete array element's matching property to the text index.
 *
 * Without this, `<a>{item.label}</a>` inside `links.map((item) => ...)` would
 * never match definitions like `links[0].label` because `item` isn't a variable
 * definition — it's a `.map()` callback parameter.
 */
function indexExpressionTextRef(
	exprPath: string,
	parentExpression: AstroNode,
	cached: CachedParsedFile,
	relFile: string,
	tag: string,
): void {
	const baseMatch = exprPath.match(/^(\w+)(.*)$/)
	if (!baseMatch) return
	const baseVar = baseMatch[1]!
	const suffix = baseMatch[2] ?? ''

	const exprTexts: string[] = []
	if ('children' in parentExpression && Array.isArray(parentExpression.children)) {
		for (const child of parentExpression.children) {
			if (child.type === 'text' && (child as TextNode).value) {
				exprTexts.push((child as TextNode).value)
			}
		}
	}
	if (exprTexts.length === 0) return

	const resolved = resolveMapChain(exprTexts, baseVar)
	if (!resolved) return

	// Only one of leafSuffix and suffix is non-empty in well-formed code:
	// destructured `{label}` resolves to leafSuffix=".label"; simple-param
	// `{item.label}` resolves to leafSuffix="" with suffix=".label".
	const leafRegex = makeLeafPathRegex({
		arrayPath: resolved.arrayPath,
		leafSuffix: resolved.leafSuffix + suffix,
	})

	for (const def of cached.variableDefinitions) {
		const defPath = buildDefinitionPath(def)
		if (!leafRegex.test(defPath)) continue
		const normalizedDef = normalizeText(def.value)
		if (normalizedDef.length < 2) continue
		addToTextSearchIndex({
			file: relFile,
			line: def.line,
			snippet: definitionSnippet(cached.lines, def),
			type: 'variable',
			variableName: defPath,
			definitionLine: def.line,
			normalizedText: normalizedDef,
			tag,
		})
	}
}

export interface ResolvedMapChain {
	/** Source array path with [*] wildcards for nested chains, e.g. "links" or "categories[*].images" */
	arrayPath: string
	/** Leaf suffix appended to a concrete element. Empty for simple params, ".<propName>" for destructured. */
	leafSuffix: string
}

/**
 * Parsed `.map()` invocation found in expression text.
 * Either has a simple parameter name OR a list of destructured property names.
 */
interface MapInvocation {
	arrayExpr: string
	/** Simple callback parameter, e.g. `(item)` → `"item"`. Null when the callback destructures. */
	param: string | null
	/** Destructured property names from `({ a, b: bAlias = 'x' })`. Captures the local binding name. */
	destructured: string[]
}

/**
 * Parse all `.map(...)` invocations from joined expression text. Captures both simple
 * params (`(item)`) and destructured object params (`({ label, href })`).
 */
function parseMapInvocations(fullText: string): MapInvocation[] {
	const mapPattern = /([\w.[\]]+)\.map\(\s*(?:\(\s*(\w+)|\(\s*\{([^}]+)\})/g
	const maps: MapInvocation[] = []
	let match: RegExpExecArray | null
	while ((match = mapPattern.exec(fullText)) !== null) {
		const arrayExpr = match[1]!
		const simple = match[2] ?? null
		const destructured: string[] = match[3]
			? match[3].split(',').map((entry) => {
				// Capture the *local binding* — alias for `prop: alias`, otherwise prop itself.
				const trimmed = entry.trim()
				if (!trimmed) return ''
				const renameMatch = trimmed.match(/^(\w+)\s*:\s*(\w+)/)
				if (renameMatch) return renameMatch[2]!
				const nameMatch = trimmed.match(/^(\w+)/)
				return nameMatch?.[1] ?? ''
			}).filter(Boolean)
			: []
		maps.push({ arrayExpr, param: simple, destructured })
	}
	return maps
}

const BARE_IDENTIFIER = /^[A-Za-z_$][\w$]*$/

function walkAccessor(node: Expression): { base: string; suffix: string } | null {
	if (node.type === 'Identifier') {
		return { base: node.name, suffix: '' }
	}
	if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
		if (node.object.type === 'Super') return null
		const inner = walkAccessor(node.object)
		if (!inner) return null
		const { property, computed } = node
		let part: string
		if (!computed && property.type === 'Identifier') {
			part = `.${property.name}`
		} else if (computed && property.type === 'NumericLiteral') {
			part = `[${property.value}]`
		} else {
			return null
		}
		return { base: inner.base, suffix: inner.suffix + part }
	}
	return null
}

function parseAccessorChain(exprText: string): { base: string; suffix: string } | null {
	if (BARE_IDENTIFIER.test(exprText)) return { base: exprText, suffix: '' }
	try {
		const file = parseBabel(exprText, { sourceType: 'module', plugins: ['typescript'] })
		const stmt = file.program.body[0]
		if (!stmt || stmt.type !== 'ExpressionStatement') return null
		return walkAccessor(stmt.expression)
	} catch {
		return null
	}
}

/**
 * Resolve a `.map()` callback parameter back to the source array path.
 *
 * Examples:
 *   `images.map((img) => …)` looking for `img`
 *     → `{ arrayPath: "images", leafSuffix: "" }`
 *   `categories.map((cat) => cat.images.map((img) => …))` looking for `img`
 *     → `{ arrayPath: "categories[*].images", leafSuffix: "" }`
 *   `links.map(({ label, href }) => …)` looking for `label`
 *     → `{ arrayPath: "links", leafSuffix: ".label" }`
 *   `services.map((service) => …)` looking for `service.image`
 *     → `{ arrayPath: "services", leafSuffix: ".image" }`
 *
 * Returns null when the name doesn't appear as a parameter or destructured binding.
 */
export function resolveMapChain(exprTexts: string[], paramName: string): ResolvedMapChain | null {
	const maps = parseMapInvocations(exprTexts.join(''))
	if (maps.length === 0) return null

	const access = parseAccessorChain(paramName)
	const baseName = access?.base ?? paramName
	const memberSuffix = access?.suffix ?? ''

	const directMap = maps.find((m) => m.param === baseName)
		?? maps.find((m) => m.destructured.includes(baseName))
	if (!directMap) return null

	const isDestructured = directMap.param !== baseName
	const leafSuffix = (isDestructured ? `.${baseName}` : '') + memberSuffix

	// Resolve the array expression by substituting outer .map() params (chained / nested loops).
	let arrayPath = directMap.arrayExpr
	for (const outerMap of maps) {
		if (outerMap === directMap) continue
		if (!outerMap.param) continue // Outer destructure can't appear as the head of `arrayExpr`.
		if (arrayPath === outerMap.param || arrayPath.startsWith(outerMap.param + '.')) {
			const suffix = arrayPath.slice(outerMap.param.length)
			const resolvedOuter = resolveMapChain(exprTexts, outerMap.param)
			arrayPath = (resolvedOuter ? resolvedOuter.arrayPath : outerMap.arrayExpr) + '[*]' + suffix
		}
	}

	return { arrayPath, leafSuffix }
}

/**
 * Build a map of locally-imported asset bindings (e.g. `import hero from './x.png'`)
 * to their absolute on-disk paths. Only relative imports with an image extension are
 * included — these are the bindings that can appear as `<Image src={hero} />`.
 */
function buildImportedAssetMap(imports: CachedParsedFile['imports'], relFile: string): Map<string, string> {
	const map = new Map<string, string>()
	const fromDir = path.dirname(path.join(getProjectRoot(), relFile))
	for (const imp of imports) {
		if (!imp.source.startsWith('.') || !IMAGE_EXTENSIONS.test(imp.source)) continue
		map.set(imp.localName, path.resolve(fromDir, imp.source))
	}
	return map
}

/**
 * Index images from an expression-based src={variable} by tracing
 * the variable through .map() calls back to the data source array,
 * then adding each array element to the image search index.
 */
function indexExpressionImageSrc(
	exprValue: string,
	parentExpression: AstroNode,
	cached: CachedParsedFile,
	relFile: string,
	isTemplateImg: boolean,
): void {
	// Collect text content from the expression node (contains the .map() calls)
	const exprTexts: string[] = []
	if ('children' in parentExpression && Array.isArray(parentExpression.children)) {
		for (const child of parentExpression.children) {
			if (child.type === 'text' && (child as TextNode).value) {
				exprTexts.push((child as TextNode).value)
			}
		}
	}

	if (exprTexts.length === 0) return

	// Resolve the .map() chain to find the source array path
	const resolved = resolveMapChain(exprTexts, exprValue)
	if (!resolved) return

	const leafRegex = makeLeafPathRegex(resolved)

	for (const def of cached.variableDefinitions) {
		const defPath = buildDefinitionPath(def)
		// Match definitions that are leaves under the array
		// e.g., simple: "images" matches "images[0]", "images[1]"
		// e.g., destructured: arrayPath="links", leafSuffix=".src" matches "links[0].src"
		// e.g., nested: "categories[*].images" matches "categories[0].images[0]", etc.
		if (leafRegex.test(defPath)) {
			const snippet = cached.lines[def.line - 1]?.trim() || ''
			addToImageSearchIndex({
				file: relFile,
				line: def.line,
				snippet,
				src: def.value,
				isTemplateImg,
			})
		}
	}
}

/**
 * Compile a wildcard array path into the inner regex body. `[*]` segments
 * become `\[\d+\]`; everything else is escaped literal.
 *
 * Examples:
 *   "links"               → /links/
 *   "categories[*].images" → /categories\[\d+\]\.images/
 */
export function wildcardPathToRegexBody(arrayPath: string): string {
	const segments = arrayPath.split('[*]')
	let body = ''
	for (let i = 0; i < segments.length; i++) {
		body += escapeRegex(segments[i]!)
		if (i < segments.length - 1) body += '\\[\\d+\\]'
	}
	return body
}

/**
 * Build a regex that matches concrete leaf paths *one level under* a resolved
 * .map() chain — appends `\[\d+\]` for the array element index, then the
 * literal `leafSuffix` (e.g. `.label`).
 */
export function makeLeafPathRegex({ arrayPath, leafSuffix }: ResolvedMapChain): RegExp {
	return new RegExp('^' + wildcardPathToRegexBody(arrayPath) + '\\[\\d+\\]' + escapeRegex(leafSuffix) + '$')
}

/**
 * Check if a definition path is a direct element of the given array path.
 *
 * e.g., "images[0]" is a child of "images"
 * e.g., "categories[0].images[1]" is a child of "categories[*].images"
 * e.g., "categories[0].images[1].url" is NOT a child (too deep)
 */
export function isChildOfArray(defPath: string, arrayPath: string): boolean {
	return makeLeafPathRegex({ arrayPath, leafSuffix: '' }).test(defPath)
}

/** The slot a child of a component goes to, as the template writes it. */
function slotOf(node: AstroNode): string {
	if (!('attributes' in node) || !Array.isArray(node.attributes)) return ''
	const slot = node.attributes.find(({ name }) => name === 'slot')
	return slot ? `${slot.kind} ${slot.value}` : ''
}

/**
 * Index all images from a parsed file
 */
export function indexFileImages(cached: CachedParsedFile, relFile: string): void {
	// For Astro files, use AST
	if (relFile.endsWith('.astro')) {
		// Map locally-imported asset bindings (e.g. `import hero from './hero.png'`)
		// to the absolute on-disk path so dev-mode optimized URLs that embed that
		// path (e.g. `/@image/...?f=/abs/path/hero.png`) can resolve back to the
		// `<Image src={hero} />` JSX site.
		const importedAssetAbsPath = buildImportedAssetMap(cached.imports, relFile)

		function visit(node: AstroNode, parentExpression: AstroNode | null, components: string) {
			// Track the nearest ancestor expression node (contains .map() context)
			const currentExpr = node.type === 'expression' ? node : parentExpression

			if (node.type === 'element' || node.type === 'component') {
				const elemNode = node as ElementNode | ComponentNode
				const isImg = node.type === 'element' && elemNode.name.toLowerCase() === 'img'
				const isImageComponent = node.type === 'component' && elemNode.name === 'Image'

				if (isImg || isImageComponent) {
					for (const attr of elemNode.attributes) {
						if (attr.type !== 'attribute' || attr.name !== 'src' || !attr.value) continue

						const isExpression = (attr as any).kind === 'expression'
						const srcLine = attr.position?.start.line ?? elemNode.position?.start.line ?? 0

						if (isExpression) {
							const importedAbs = importedAssetAbsPath.get(attr.value)
							if (importedAbs) {
								const snippet = extractImageSnippet(cached.lines, srcLine - 1)
								addToImageSearchIndex({ file: relFile, line: srcLine, snippet, src: importedAbs, isTemplateImg: isImg })
							}
							if (currentExpr) {
								// `.map()`-driven src={item.foo} — trace through to data source
								indexExpressionImageSrc(attr.value, currentExpr, cached, relFile, isImg)
							}
						} else {
							// Static src="..." — index directly
							const snippet = extractImageSnippet(cached.lines, srcLine - 1)
							const inComponents = currentExpr ? undefined : components
							addToImageSearchIndex({ file: relFile, line: srcLine, snippet, src: attr.value, isTemplateImg: isImg, inComponents })
						}
					}
				}
			}

			if ('children' in node && Array.isArray(node.children)) {
				const component = node.type === 'component' ? `${components}/${node.position?.start.offset}` : undefined
				for (const child of node.children) {
					visit(child, currentExpr, component === undefined ? components : `${component}:${slotOf(child)}`)
				}
			}
		}
		visit(cached.ast, null, '')
	} else {
		// For tsx/jsx, use regex
		const srcPatterns = [/src="([^"]+)"/g, /src='([^']+)'/g]
		for (let i = 0; i < cached.lines.length; i++) {
			const line = cached.lines[i]
			if (!line) continue

			for (const pattern of srcPatterns) {
				pattern.lastIndex = 0
				let match: RegExpExecArray | null
				while ((match = pattern.exec(line)) !== null) {
					const snippet = extractImageSnippet(cached.lines, i)
					addToImageSearchIndex({
						file: relFile,
						line: i + 1,
						snippet,
						src: match[1]!,
					})
				}
			}
		}
	}
}

// ============================================================================
// Content Collection Data File Indexing
// ============================================================================

/** Image-like file extensions to match in data file values */
const IMAGE_EXTENSIONS = /\.(jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?)$/i

/**
 * Read the content collection data files (JSON/YAML, Markdown frontmatter) for their image paths:
 * values like `"image": "/assets/photo.webp"` that get rendered through template expressions
 * (e.g., `src={person.image}`). In path order.
 */
async function readContentCollectionData(): Promise<FileContent[]> {
	const contentDir = path.join(getProjectRoot(), 'src', 'content')
	const entries = await projectFiles().readdir(contentDir).catch(() => null)
	if (!entries) return [] // No content directory

	const dataFiles: string[] = []
	for (const entry of entries) {
		if (entry.isDirectory()) {
			await collectDataFiles(path.join(contentDir, entry.name), dataFiles)
		}
	}
	dataFiles.sort()

	const contents = new Map<string, string>()
	await forEachYielding(dataFiles, async (filePath) => {
		try {
			contents.set(filePath, await projectFiles().readFile(filePath))
		} catch {
			// Skip unreadable files
		}
	})
	return readInOrder(dataFiles, contents)
}

interface FileContent {
	filePath: string
	content: string
}

function readInOrder(files: readonly string[], contents: ReadonlyMap<string, string>): FileContent[] {
	return files.flatMap(filePath => {
		const content = contents.get(filePath)
		return content === undefined ? [] : [{ filePath, content }]
	})
}

function indexDataFileImages(filePath: string, content: string): void {
	const relFile = path.relative(getProjectRoot(), filePath)
	if (filePath.endsWith('.json')) {
		indexJsonImages(content, relFile)
	} else if (filePath.endsWith('.yaml') || filePath.endsWith('.yml')) {
		indexYamlImages(content, relFile)
	} else if (filePath.endsWith('.md') || filePath.endsWith('.mdx')) {
		indexFrontmatterImages(content, relFile)
	}
}

const DATA_FILE_PATTERN = /\.(json|ya?ml|mdx?)$/

async function collectDataFiles(dir: string, results: string[]): Promise<void> {
	try {
		const entries = await projectFiles().readdir(dir)
		await Promise.all(entries.map(async (entry) => {
			const fullPath = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				await collectDataFiles(fullPath, results)
			} else if (entry.isFile() && DATA_FILE_PATTERN.test(entry.name)) {
				results.push(fullPath)
			}
		}))
	} catch {
		// Directory doesn't exist
	}
}

function indexJsonImages(content: string, relFile: string): void {
	const lines = content.split('\n')
	// Match JSON string values that look like image paths
	const pattern = /:\s*"([^"]+)"/g
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!
		let match
		pattern.lastIndex = 0
		while ((match = pattern.exec(line)) !== null) {
			const value = match[1]!
			if (IMAGE_EXTENSIONS.test(value)) {
				addToImageSearchIndex({
					file: relFile,
					line: i + 1,
					snippet: line.trim(),
					src: value,
				})
			}
		}
	}
}

function indexYamlImages(content: string, relFile: string): void {
	indexYamlLikeLines(content.split('\n'), relFile, 0)
}

function indexFrontmatterImages(content: string, relFile: string): void {
	// Only scan YAML frontmatter (between --- markers)
	const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
	if (!fmMatch) return
	indexYamlLikeLines(fmMatch[1]!.split('\n'), relFile, 1)
}

/** Shared YAML key-value image scanner used by both indexYamlImages and indexFrontmatterImages */
function indexYamlLikeLines(lines: string[], relFile: string, lineOffset: number): void {
	const pattern = /^\s*[\w-]+:\s*(.+)/
	for (let i = 0; i < lines.length; i++) {
		const match = lines[i]!.match(pattern)
		if (!match) continue
		const value = match[1]!.trim().replace(/^['"]|['"]$/g, '')
		if (IMAGE_EXTENSIONS.test(value)) {
			addToImageSearchIndex({
				file: relFile,
				line: i + 1 + lineOffset,
				snippet: lines[i]!.trim(),
				src: value,
			})
		}
	}
}

// ============================================================================
// Translation Dictionary Indexing (i18n JSON files)
// ============================================================================

/** Directory names conventionally used for translation dictionaries */
const I18N_DIR_NAMES = new Set(['i18n', 'locales', 'locale', 'translations', 'dictionaries'])

/** Tag marker for entries that have no single originating template tag */
const TRANSLATION_TAG_MARKER = '*'

/**
 * Return true if `absPath` lives under a directory commonly used for
 * translation dictionaries (i18n, locales, translations, dictionaries).
 */
export function isTranslationFilePath(absPath: string): boolean {
	if (!absPath.endsWith('.json')) return false
	const segments = absPath.split(path.sep)
	return segments.some((segment) => I18N_DIR_NAMES.has(segment.toLowerCase()))
}

/**
 * Read the JSON dictionaries under `src/i18n`, `src/locales`, etc. for their text values.
 * These cover templates that render strings through helpers like `{t(locale, 'key')}` —
 * the rendered text lives in a JSON file rather than the template itself, so without
 * this index the source finder has no way to associate the two. In path order.
 */
async function readTranslationFiles(): Promise<FileContent[]> {
	const srcDir = path.join(getProjectRoot(), 'src')
	const translationFiles: string[] = []
	await collectTranslationFiles(srcDir, translationFiles)
	translationFiles.sort()

	const contents = new Map<string, string>()
	await Promise.all(translationFiles.map(async (filePath) => {
		try {
			contents.set(filePath, await projectFiles().readFile(filePath))
		} catch {
			// Skip unreadable files
		}
	}))
	return readInOrder(translationFiles, contents)
}

/**
 * Walk `dir` and push any .json files that live inside a conventional i18n folder
 * (at any depth) into `results`.
 */
async function collectTranslationFiles(dir: string, results: string[]): Promise<void> {
	try {
		const entries = await projectFiles().readdir(dir)
		await Promise.all(entries.map(async (entry) => {
			const fullPath = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				if (I18N_DIR_NAMES.has(entry.name.toLowerCase())) {
					await collectJsonFilesRecursive(fullPath, results)
				} else if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) {
					await collectTranslationFiles(fullPath, results)
				}
			}
		}))
	} catch {
		// Directory doesn't exist
	}
}

async function collectJsonFilesRecursive(dir: string, results: string[]): Promise<void> {
	try {
		const entries = await projectFiles().readdir(dir)
		await Promise.all(entries.map(async (entry) => {
			const fullPath = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				await collectJsonFilesRecursive(fullPath, results)
			} else if (entry.isFile() && entry.name.endsWith('.json')) {
				results.push(fullPath)
			}
		}))
	} catch {
		// Directory doesn't exist
	}
}

/** JSON escape sequences that decode to a single character */
const JSON_ESCAPE_MAP: Record<string, string> = {
	'\\"': '"',
	'\\\\': '\\',
	'\\/': '/',
	'\\n': '\n',
	'\\r': '\r',
	'\\t': '\t',
	'\\b': '\b',
	'\\f': '\f',
}

function unescapeJsonString(raw: string): string {
	return raw.replace(/\\["\\/nrtbf]|\\u[0-9a-fA-F]{4}/g, (match) => {
		if (match.startsWith('\\u')) {
			return String.fromCharCode(parseInt(match.slice(2), 16))
		}
		return JSON_ESCAPE_MAP[match] ?? match
	})
}

/**
 * Find a template element with the given tag whose descendant expression
 * references the given string literal (e.g. a translation key passed to
 * `t(locale, 'nav.key')` or an object lookup like `cs['nav.key']`).
 *
 * Used to recover the template source location for an element whose rendered
 * text came from a translation dictionary — class/attribute edits need to
 * point at the template even when text edits point at the JSON.
 *
 * Only `templates` (absolute) are read, and several such elements give none: which one was rendered is not known.
 */
export async function findTemplateElementUsingStringLiteral(
	stringLiteral: string,
	tag: string,
	templates: readonly string[],
): Promise<{ file: string; line: number; lines: string[] } | undefined> {
	const found: Array<{ file: string; line: number; lines: string[] }> = []
	for (const template of templates) {
		const cached = await getCachedParsedFile(template)
		if (!cached) continue
		for (const line of elementLinesUsingStringLiteral(cached.ast, stringLiteral, tag)) {
			found.push({ file: path.relative(getProjectRoot(), template), line, lines: cached.lines })
		}
	}
	return found.length === 1 ? found[0] : undefined
}

function elementLinesUsingStringLiteral(
	ast: AstroNode,
	stringLiteral: string,
	tag: string,
): number[] {
	const tagLower = tag.toLowerCase()
	const quotedPatterns = [`'${stringLiteral}'`, `"${stringLiteral}"`, `\`${stringLiteral}\``]

	const result: number[] = []

	function visit(node: AstroNode) {
		if ((node.type === 'element' || node.type === 'component') && node.name.toLowerCase() === tagLower) {
			const elemNode = node as ElementNode | ComponentNode
			const exprText = getExpressionText(elemNode)
			if (exprText && quotedPatterns.some((p) => exprText.includes(p))) {
				if (elemNode.position) result.push(elemNode.position.start.line)
				return
			}
		}
		if ('children' in node && Array.isArray(node.children)) {
			for (const child of node.children) visit(child)
		}
	}

	visit(ast)
	return result
}

/** Collect the combined text of every expression descendant of `node`. */
function getExpressionText(node: AstroNode): string {
	let text = ''
	function visit(n: AstroNode) {
		if (n.type === 'expression') {
			text += getTextContent(n)
			return
		}
		if ('children' in n && Array.isArray(n.children)) {
			for (const child of n.children) visit(child)
		}
	}
	visit(node)
	return text
}

/**
 * Extract the JSON dictionary key from a translation-file snippet.
 * Expects a line shaped like `  "nav.whatsHappening": "Co se děje v EduArt?",`
 * and returns `"nav.whatsHappening"`.
 */
export function extractTranslationKeyFromSnippet(snippet: string): string | undefined {
	const match = snippet.match(/^\s*"((?:[^"\\]|\\.)*)"\s*:/)
	return match?.[1]
}

/**
 * Extract all string key/value pairs from a JSON file and add each one to the
 * text search index with a wildcard tag. The dictionary key is retained on
 * each entry so a template expression like `{t(locale, 'nav.prague4')}` can
 * resolve directly to the JSON line via the literal key. Non-user-facing
 * values (paths, URLs, image assets, single characters) are skipped.
 */
export function indexJsonTextValues(content: string, relFile: string): void {
	const lines = content.split('\n')
	// Match `"key": "value"` pairs on a single line, handling backslash escapes.
	// Nested objects aren't matched (their `"key":` is followed by `{`, not `"`).
	const pattern = /"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/g
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!
		pattern.lastIndex = 0
		let match: RegExpExecArray | null
		while ((match = pattern.exec(line)) !== null) {
			const key = unescapeJsonString(match[1]!)
			const value = unescapeJsonString(match[2]!)
			if (!value) continue
			if (IMAGE_EXTENSIONS.test(value)) continue
			if (value.startsWith('/') || value.startsWith('./') || value.startsWith('../')) continue
			if (/^https?:\/\//.test(value)) continue

			const normalized = normalizeText(value)
			if (normalized.length < 2) continue

			addToTextSearchIndex({
				file: relFile,
				line: i + 1,
				snippet: line,
				type: 'static',
				normalizedText: normalized,
				tag: TRANSLATION_TAG_MARKER,
				translationKey: key,
			})
		}
	}
}

// ============================================================================
// Index Lookup
// ============================================================================

/** Helper to build SourceLocation from a text index entry */
function textEntryToLocation(entry: SearchIndexEntry): SourceLocation {
	return {
		file: entry.file,
		line: entry.line,
		snippet: entry.snippet,
		openingTagSnippet: entry.openingTagSnippet,
		type: entry.type,
		variableName: entry.variableName,
		definitionLine: entry.definitionLine,
	}
}

/** Helper to build SourceLocation from an image index entry */
export function imageEntryToLocation(entry: ImageIndexEntry): SourceLocation {
	return {
		file: entry.file,
		line: entry.line,
		snippet: entry.snippet,
		type: 'static',
	}
}

/**
 * Classify a candidate result by file priority and stash it into the right
 * bucket. Returns the result if it's a collection-file match (caller should
 * return immediately — collection data files are always authoritative).
 */
interface RankedMatches {
	page?: SourceLocation
	rendered?: SourceLocation
	other?: SourceLocation
}

/** Best candidate found so far, in priority order. */
function bestMatch(matches: RankedMatches): SourceLocation | undefined {
	return matches.page ?? matches.rendered ?? matches.other
}

function rankAndStash(
	file: string,
	result: SourceLocation,
	pageFiles: readonly string[] | undefined,
	matches: RankedMatches,
	renderedFiles?: readonly string[],
): SourceLocation | undefined {
	if (isCollectionFile(file)) return result
	if (pageFiles?.includes(file)) matches.page ??= result
	else if (renderedFiles?.includes(file)) matches.rendered ??= result
	else matches.other ??= result
	return undefined
}

/**
 * The i18n dictionary entries of a literal key (e.g. `nav.prague4`) whose value is the rendered text. An
 * entry with another value belongs to another language, and several with the same value cannot be told apart.
 */
export function translationsOf(key: string, normalizedText: string): SourceLocation[] {
	const entries = getTranslationKeyIndex().get(key) ?? []
	return entries.filter(entry => entry.normalizedText === normalizedText).map(textEntryToLocation)
}

/**
 * Look up a `variable`-type index hit for `textContent`+`tag` constrained to a
 * specific source file. Used when an entry already has a sourcePath (set from
 * Astro's `data-astro-source-file`) but we want to upgrade the sourceLine from
 * the JSX template line to the actual variable definition line. Same-file
 * constraint avoids cross-file false positives where the same string lives in
 * an unrelated file.
 *
 * Astro stamps `data-astro-source-file` with an absolute filesystem path while
 * the search index stores paths relative to the project root, so the caller's
 * `file` is normalized to relative form before comparison.
 */
export function findVariableHitInFile(
	textContent: string,
	tag: string,
	file: string,
): SourceLocation | undefined {
	const normalizedSearch = normalizeText(textContent)
	const tagLower = tag.toLowerCase()
	const fileRel = toProjectRelativePath(file)
	const index = getTextSearchIndex()
	for (const entry of index) {
		if (entry.file !== fileRel) continue
		if (entry.type !== 'variable') continue
		if (entry.normalizedText !== normalizedSearch) continue
		if (entry.tag !== tagLower) continue
		return textEntryToLocation(entry)
	}
	return undefined
}

/**
 * Convert a file path to project-relative form, accepting either absolute
 * paths (as Astro stamps them) or already-relative paths (as the index uses).
 */
export function toProjectRelativePath(file: string): string {
	if (!path.isAbsolute(file)) return file
	return path.relative(getProjectRoot(), file)
}

/**
 * Fast text lookup using pre-built index.
 *
 * Priority order: collection data files > entries in `pageFiles` > entries in `renderedFiles` > anything
 * else. Translation-tag (i18n dictionary) hits beat non-collection template
 * matches — a dictionary entry is an authoritative translatable signal
 * whereas a same-text template hit is often coincidental.
 *
 * With `within` (the files the page is built from), the priorities do not apply: an edit is written to
 * what this returns, so it is the only place in those files that holds the text, or nothing.
 */
export function findInTextIndex(
	textContent: string,
	tag: string,
	pageFiles?: readonly string[],
	renderedFiles?: readonly string[],
	within?: ReadonlySet<string>,
): SourceLocation | undefined {
	const normalizedSearch = normalizeText(textContent)
	const tagLower = tag.toLowerCase()
	const index = getTextSearchIndex()
	if (within) return onlyTextIn(index, normalizedSearch, tagLower, within)
	const matches: RankedMatches = {}
	let translationHit: SourceLocation | undefined

	for (const entry of index) {
		if (entry.normalizedText !== normalizedSearch) continue
		if (entry.tag === tagLower) {
			const collectionHit = rankAndStash(entry.file, textEntryToLocation(entry), pageFiles, matches, renderedFiles)
			if (collectionHit) return collectionHit
		} else if (entry.tag === TRANSLATION_TAG_MARKER) {
			translationHit ??= textEntryToLocation(entry)
		}
	}
	if (translationHit) return translationHit
	const sameTag = bestMatch(matches)
	if (sameTag) return sameTag

	if (normalizedSearch.length > 10) {
		const textPreview = normalizedSearch.slice(0, Math.min(30, normalizedSearch.length))
		for (const entry of index) {
			if (entry.tag !== tagLower) continue
			if (!entry.normalizedText.includes(textPreview)) continue
			const collectionHit = rankAndStash(entry.file, textEntryToLocation(entry), pageFiles, matches, renderedFiles)
			if (collectionHit) return collectionHit
		}
		const partial = bestMatch(matches)
		if (partial) return partial
	}

	for (const entry of index) {
		if (entry.normalizedText !== normalizedSearch) continue
		const collectionHit = rankAndStash(entry.file, textEntryToLocation(entry), pageFiles, matches, renderedFiles)
		if (collectionHit) return collectionHit
	}

	return bestMatch(matches)
}

/** Whether any of the files `within` holds the text, in one place or in several. */
export function textIndexHolds(textContent: string, within: ReadonlySet<string>): boolean {
	const text = normalizeText(textContent)
	return getTextSearchIndex().some(entry => entry.normalizedText === text && within.has(entry.file))
}

/** The one place in the files `within` that holds the text: in an element of that tag or a dictionary, else in any. */
function onlyTextIn(index: readonly SearchIndexEntry[], text: string, tag: string, within: ReadonlySet<string>): SourceLocation | undefined {
	const holding = index.filter(entry => entry.normalizedText === text && within.has(entry.file))
	const sameTag = holding.filter(entry => entry.tag === tag || entry.tag === TRANSLATION_TAG_MARKER)
	const [first, ...others] = sameTag.length > 0 ? sameTag : holding
	if (!first || others.some(entry => entry.file !== first.file || entry.line !== first.line)) return undefined
	return textEntryToLocation(first)
}

/**
 * Extract the pathname from a src value (handles both absolute URLs and relative paths)
 */
function extractPathname(src: string): string {
	try {
		return new URL(src).pathname
	} catch {
		return (src.split('?')[0] ?? src)
	}
}

/**
 * Fast image lookup using pre-built index.
 *
 * Priority order:
 *   1. `preferredLocation` (file, srcOccurrence) — Nth index entry for
 *      (src, file). Deterministic per-DOM-order; preferred over `line` because
 *      Astro's `data-astro-source-loc` often points at a common ancestor and
 *      collides for multiple imgs sharing the same src.
 *   2. `preferredLocation` (file, line) exact match — used when occurrence
 *      isn't provided (Astro's stamping happens to be precise enough).
 *   3. Collection data files (always authoritative), but only entries in `readableEntryFiles` (the
 *      collections the page reads), and only when one entry holds the URL: an equal URL elsewhere is
 *      no evidence of which entry was rendered.
 *   4. Entries in `pageFiles` — disambiguates same image across multiple pages.
 *   5. Any other match.
 *
 * It answers with the likeliest place. For an edit use `findOnlyImage`, which knows the page.
 */
export function findInImageIndex(
	imageSrc: string,
	pageFiles: readonly string[] | undefined,
	preferredLocation: { file?: string; line?: number; srcOccurrence?: number } | undefined,
	readableEntryFiles: ReadonlySet<string>,
): SourceLocation | undefined {
	const index = getImageSearchIndex()

	// Dev-mode optimized URLs (`/_image?href=...`, `/@image/...?f=...`) embed the source
	// path; try both the raw URL and the decoded path so callers don't need to pre-decode.
	const decoded = extractAstroImageOriginalUrl(imageSrc)
	const candidates = decoded && decoded !== imageSrc ? [imageSrc, decoded] : [imageSrc]
	// Astro stamps absolute paths in `data-astro-source-file`; the index uses
	// project-relative paths. Normalize before comparing.
	const preferredFile = preferredLocation?.file ? toProjectRelativePath(preferredLocation.file) : undefined
	const preferredLine = preferredLocation?.line
	const preferredOccurrence = preferredLocation?.srcOccurrence

	const matches: RankedMatches = {}
	const collectionHits = new CollectionHits(readableEntryFiles)
	let occurrenceCounter = 0
	let occurrenceMatch: SourceLocation | undefined
	let lineMatch: SourceLocation | undefined
	const pageSet = pageFiles?.length ? new Set(pageFiles) : undefined
	// Scope occurrence counting: if preferredFile is set, only that file.
	// Otherwise fall back to pageFiles. Otherwise count across the whole index.
	const occurrenceScope = (file: string): boolean => {
		if (preferredFile) return file === preferredFile
		if (pageSet) return pageSet.has(file)
		return true
	}
	for (const entry of index) {
		if (!candidates.includes(entry.src)) continue
		if (collectionHits.take(entry)) continue
		if (occurrenceScope(entry.file)) {
			if (preferredOccurrence !== undefined && occurrenceCounter++ === preferredOccurrence) {
				occurrenceMatch ??= imageEntryToLocation(entry)
			}
			if (preferredLine !== undefined && entry.line === preferredLine && (!preferredFile || entry.file === preferredFile)) {
				lineMatch ??= imageEntryToLocation(entry)
			}
		}
		rankAndStash(entry.file, imageEntryToLocation(entry), pageFiles, matches)
	}
	const collectionMatch = collectionHits.unique()
	if (collectionMatch) return collectionMatch
	if (occurrenceMatch) return occurrenceMatch
	if (lineMatch) return lineMatch
	const exact = matches.page ?? matches.other
	if (exact) return exact

	// Fallback: path suffix matching for CDN-transformed URLs
	// e.g., rendered src "/cdn-cgi/image/.../assets/photo.webp" should match
	// authored src "https://cdn.nuasite.com/assets/photo.webp"
	const suffixCollectionHits = new CollectionHits(readableEntryFiles)
	for (const entry of index) {
		if (!isTransformedFrom(imageSrc, entry.src)) continue
		if (suffixCollectionHits.take(entry)) continue
		rankAndStash(entry.file, imageEntryToLocation(entry), pageFiles, matches)
	}

	return suffixCollectionHits.unique() ?? bestMatch(matches)
}

/** Whether a rendered URL can be a CDN's transformation of an authored one: one path ends with the other. */
function isTransformedFrom(rendered: string, authored: string): boolean {
	const renderedPath = extractPathname(rendered)
	const authoredPath = extractPathname(authored)
	return authoredPath.length > 5 && (renderedPath.endsWith(authoredPath) || authoredPath.endsWith(renderedPath))
}

/** What Astro says of an image's source. */
export interface ImageAnnotation {
	file?: string
	line?: number
	/** Only an element around the image is annotated, not the image. */
	isInherited?: boolean
}

/** Where an image of a page is written. */
export interface OnlyImage {
	/** Its place, when it is certain. */
	location?: SourceLocation
	/** The image as that place writes it. */
	src?: string
	/** The places it can be from, when more than one is left. */
	places?: readonly ImageIndexEntry[]
	/** Some file of the page, or an entry it reads, holds the image. Without a `location` which one it is cannot be told. */
	held: boolean
}

/**
 * The one place an image of a page is written in, among the files the page is built from (`within`) and
 * the entries it may show (`readableEntryFiles`). An annotated image is the one on its line, or the only
 * one in its file; a file that does not hold it passes it on from elsewhere, where only a single place counts.
 * With only an annotated ancestor (`isInherited`) it comes from a component or loaded HTML, never from an
 * `<img>` of a template: when one shows an equal image, the source cannot be told.
 */
export function findOnlyImage(
	imageSrc: string,
	annotation: ImageAnnotation,
	readableEntryFiles: ReadonlySet<string>,
	within: ReadonlySet<string>,
): OnlyImage {
	const decoded = extractAstroImageOriginalUrl(imageSrc)
	const inReach = getImageSearchIndex().filter(({ file }) => isCollectionFile(file) ? readableEntryFiles.has(file) : within.has(file))
	const exact = inReach.filter(({ src }) => src === imageSrc || src === decoded)
	const matching = exact.length > 0 ? exact : inReach.filter(({ src }) => isTransformedFrom(imageSrc, src))
	if (matching.length === 0) return { held: false }
	if (annotation.isInherited && matching.some(({ isTemplateImg }) => isTemplateImg)) return { held: true }

	const annotatedFile = annotation.file ? toProjectRelativePath(annotation.file) : undefined
	const inFile = matching.filter(({ file }) => file === annotatedFile)
	const onLine = inFile.filter(({ line }) => line === annotation.line)
	const candidates = onLine.length > 0 ? onLine : inFile.length > 0 ? inFile : matching
	const [first, ...others] = candidates
	const certain = first && others.every(({ file, line }) => file === first.file && line === first.line) && !holdsImageTwice(first)
	return { held: true, ...(certain ? { location: imageEntryToLocation(first), src: first.src } : { places: candidates }) }
}

/** Whether the source an image was found in gives the same image to two elements: the line does not tell them apart. */
function holdsImageTwice({ snippet, src }: ImageIndexEntry): boolean {
	return snippet.split(/\bsrc\s*=/).slice(1).filter(attribute => attribute.replace(/^\s*\{?\s*["'`]/, '').startsWith(src)).length > 1
}

/** Image index matches in collection data files, kept apart from template matches. */
class CollectionHits {
	private first: ImageIndexEntry | undefined
	private ambiguous = false

	constructor(private readonly readableEntryFiles: ReadonlySet<string>) {}

	/** Whether `entry` is in collection data; it counts only when it is in a readable entry. */
	take(entry: ImageIndexEntry): boolean {
		if (!isCollectionFile(entry.file)) return false
		if (!this.readableEntryFiles.has(entry.file)) return true
		if (this.first && this.first.file !== entry.file) this.ambiguous = true
		this.first ??= entry
		return true
	}

	/** The match when exactly one readable entry holds the URL. */
	unique(): SourceLocation | undefined {
		return this.first && !this.ambiguous ? imageEntryToLocation(this.first) : undefined
	}
}
