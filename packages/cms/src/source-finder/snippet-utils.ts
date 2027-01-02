import path from 'node:path'
import { parse as parseYaml } from 'yaml'

import { isHugoStyleEntry } from '../astro-image-paths.ts'
import { getProjectRoot } from '../config.ts'
import { decodeEntities } from '../handlers/element-span.ts'
import { projectFiles } from '../project/context.ts'
import type { Attribute, CollectionDefinition, ManifestEntry } from '../types.ts'
import { escapeRegex, generateSourceHash, resolveSourcePath } from '../utils.ts'
import { buildDefinitionPath } from './ast-extractors.ts'
import { getCachedParsedFile } from './ast-parser.ts'
import {
	buildCollectionTextIndex,
	findFieldInCollectionEntry,
	findFieldsInCollectionEntry,
	lookupCollectionText,
	readableCollectionsHoldText,
} from './collection-finder.ts'
import { collectionsReadByPage, entryFilesOf, filesBehindPage } from './collection-reach.ts'
import {
	elementPlaces,
	equalValues,
	expressionPlaces,
	findAttributeSourceLocation,
	namesIn,
	passedLiteralPlaces,
	Places,
	textSearch,
	type ValueSearch,
} from './cross-file-tracker.ts'
import { findImagesNearLine, findImageSourceLocation, findOnlyImageSource } from './image-finder.ts'
import {
	extractTranslationKeyFromSnippet,
	findInTextIndex,
	findTemplateElementUsingStringLiteral,
	findVariableHitInFile,
	imageEntryToLocation,
	initializeSearchIndex,
	isTranslationFilePath,
	textIndexHolds,
	toProjectRelativePath,
	translationsOf,
} from './search-index.ts'
import { astroFilesUnder, projectTemplatesAmong, templateSearchDirs } from './source-files.ts'
import type { CachedParsedFile, CollectionReferenceIndex, ImageIndexEntry, ImageMatch, PageSources, SourceLocation } from './types.ts'

// ============================================================================
// Text Normalization
// ============================================================================

/**
 * Normalize text for comparison (handles escaping and entities)
 */
export function normalizeText(text: string): string {
	const unescaped = text
		.trim()
		.replace(/\\'/g, "'") // Escaped single quotes
		.replace(/\\"/g, '"') // Escaped double quotes
		.replace(/<br\s*\/?>/gi, '\n') // Normalize <br> tags to newlines
		.replace(/<wbr\s*\/?>/gi, '') // Strip <wbr> tags (word break opportunity, no visible content)
	// Entities are decoded once the tags are handled, so an escaped `&lt;br&gt;` stays text.
	return decodeEntities(unescaped)
		.replace(/\s+/g, ' ') // Normalize whitespace
		.toLowerCase()
}

/**
 * Does this snippet render the given text directly?
 *
 * A raw `includes` is not enough: the rendered text carries decoded entities
 * (U+00A0 for `&nbsp;`), a literal `<br>` where the source writes
 * `<br class="..." />`, and no inline markup where the source has `<strong>`.
 * Missing those makes static template text look like a dynamic expression and
 * sends the lookup off to the search index, which then resolves the text in
 * whatever file happens to be indexed first.
 */
export function snippetContainsText(snippet: string, text: string): boolean {
	if (snippet.includes(text)) return true

	// A nested CMS element stands in the text as `{{cms:cms-5}}`; its own source
	// sits between the surrounding runs, so each run is matched in turn.
	const segments = text.split(CMS_PLACEHOLDER_PATTERN).map(normalizeText).filter(Boolean)
	// Nothing but placeholders — the element is a container and its children carry
	// the text, which the writer resolves through them.
	if (segments.length === 0) return true

	// Inline children (`<strong>`, styled spans) break the text into pieces that
	// are only contiguous once the tags are out of the way. Both spellings matter:
	// `Nua<span>Site</span>` renders `NuaSite`, `a<br>b` renders as two words.
	const candidates = [
		normalizeText(snippet),
		normalizeText(snippet.replace(/<[^>]+>/g, ' ')),
		normalizeText(snippet.replace(/<[^>]+>/g, '')),
	]
	return candidates.some(candidate => containsInOrder(candidate, segments))
}

const CMS_PLACEHOLDER_PATTERN = /\{\{cms:[^}]+\}\}/

/** Are all of `segments` present in `haystack`, in order and without overlap? */
function containsInOrder(haystack: string, segments: string[]): boolean {
	let from = 0
	for (const segment of segments) {
		const at = haystack.indexOf(segment, from)
		if (at === -1) return false
		from = at + segment.length
	}
	return true
}

/**
 * The source text a variable definition occupies. Usually one line, but an
 * initializer split across lines (`'one ' +\n'two'`) needs all of them — the
 * writer has to see the whole chain to rewrite it.
 */
export function definitionSnippet(lines: string[], def: { line: number; endLine?: number }): string {
	if (!def.endLine || def.endLine <= def.line) return lines[def.line - 1] || ''
	return lines.slice(def.line - 1, def.endLine).join('\n')
}

/**
 * Strip markdown syntax for text comparison
 */
export function stripMarkdownSyntax(text: string): string {
	return text
		.replace(/^#+\s+/, '') // Headers
		.replace(/\*\*([^*]+)\*\*/g, '$1') // Bold
		.replace(/\*([^*]+)\*/g, '$1') // Italic
		.replace(/__([^_]+)__/g, '$1') // Bold (underscore)
		.replace(/_([^_]+)_/g, '$1') // Italic (underscore)
		.replace(/`([^`]+)`/g, '$1') // Inline code
		.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1') // Links
		.replace(/^\s*[-*+]\s+/, '') // List items
		.replace(/^\s*\d+\.\s+/, '') // Numbered lists
		.trim()
}

/**
 * Find the 1-indexed line number where a text value is defined as a string literal.
 * Searches for the text inside quote delimiters ("text", 'text', or `text`).
 * Returns the line number, or undefined if not found.
 */
export function findTextDefinitionLine(
	content: string,
	lines: string[],
	text: string,
): number | undefined {
	// Search for the text inside string delimiters
	for (const quote of ['"', "'", '`']) {
		const searchStr = `${quote}${text}${quote}`
		const idx = content.indexOf(searchStr)
		if (idx !== -1) {
			return content.substring(0, idx).split('\n').length
		}
	}

	// Also try with common escape sequences (e.g., escaped quotes within the text)
	const escapedForDouble = text.replace(/"/g, '\\"')
	if (escapedForDouble !== text) {
		const idx = content.indexOf(`"${escapedForDouble}"`)
		if (idx !== -1) {
			return content.substring(0, idx).split('\n').length
		}
	}

	return undefined
}

// ============================================================================
// Snippet Extraction
// ============================================================================

/**
 * Extract complete tag snippet including content and indentation.
 * Exported for use in html-processor to populate sourceSnippet.
 *
 * When startLine points to a line inside the element (e.g., the text content line),
 * this function searches backwards to find the opening tag first.
 */
export function extractCompleteTagSnippet(lines: string[], startLine: number, tag: string): string {
	const escapedTag = escapeRegex(tag)
	// Opening tag — followed by whitespace/`>`, or at end of line (multi-line tag).
	const openTagPattern = new RegExp(`<${escapedTag}(?:[\\s>]|$)`, 'gi')
	const selfClosingPattern = new RegExp(`<${escapedTag}[^>]*/>`, 'gi')
	const closeTagPattern = new RegExp(`</${escapedTag}>`, 'gi')

	let actualStartLine = startLine
	const startLineContent = lines[startLine] || ''
	if (!openTagPattern.test(startLineContent)) {
		// Search backwards for the opening tag.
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

		// Preserve blank lines verbatim — the snippet must match the file byte-for-byte
		// so the writer's `content.includes(sourceSnippet)` check passes. Blank lines
		// are common between frontmatter and the template body.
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
 * Extract just the opening tag from source lines (e.g., `<a href="/foo" class="btn">`)
 * Handles multi-line opening tags.
 *
 * @param lines - Source file lines
 * @param startLine - 0-indexed line number where element starts
 * @param tag - The tag name
 * @returns The opening tag string, or undefined if can't extract
 */
export function extractOpeningTagSnippet(lines: string[], startLine: number, tag: string): string | undefined {
	const result = extractOpeningTagWithLine(lines, startLine, tag)
	return result?.snippet
}

/**
 * Extract the opening tag from source lines along with its starting line number.
 * Handles multi-line opening tags.
 *
 * @param lines - Source file lines
 * @param startLine - 0-indexed line number where element starts
 * @param tag - The tag name
 * @returns Object with the opening tag snippet and 0-indexed startLine, or undefined if can't extract
 */
export function extractOpeningTagWithLine(
	lines: string[],
	startLine: number,
	tag: string,
): { snippet: string; startLine: number } | undefined {
	const escapedTag = escapeRegex(tag)
	const openTagPattern = new RegExp(`<${escapedTag}(?:[\\s>]|$)`, 'gi')
	// Match `<tag …>` (the closing > of the opening tag), or `<tag … />` (self-closing).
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
 * Update attribute source information from an opening tag snippet.
 * Determines whether each attribute is static (quoted value) or dynamic (expression).
 * - For static attributes: sourcePath/Line/Snippet point to the template file
 * - For dynamic attributes: sourcePath/Line/Snippet point to where the VALUE is defined
 *
 * @param openingTagSnippet - The opening tag string (e.g., `<a href={url} class="btn">`)
 * @param attributes - Existing attributes with resolved values (isStatic will be updated)
 * @param sourceFilePath - The source file path (used for static attrs and as starting point for dynamic attr tracing)
 * @param openingTagStartLine - 1-indexed line number where the opening tag starts in the source file
 * @param templates - The templates of the page (absolute) a prop is followed in; every template of the project without it
 * @returns Updated attributes with sourcePath, sourceLine, and sourceSnippet
 */
export async function updateAttributeSources(
	openingTagSnippet: string,
	attributes: Record<string, Attribute>,
	sourceFilePath?: string,
	openingTagStartLine?: number,
	sourceLines?: string[],
	templates?: readonly string[],
): Promise<Record<string, Attribute>> {
	const result: Record<string, Attribute> = {}

	// Normalize the snippet (remove newlines, collapse whitespace for easier parsing)
	const normalized = openingTagSnippet.replace(/\s+/g, ' ')

	// Split opening tag into lines for finding attribute line numbers
	const snippetLines = openingTagSnippet.split('\n')

	// Process each attribute
	const attrPromises = Object.entries(attributes).map(async ([attrName, attr]) => {
		const { value } = attr

		// Check for expression attribute: attr={expression} or attr={`template`}
		const escapedAttrName = escapeRegex(attrName)
		const exprPattern = new RegExp(`${escapedAttrName}\\s*=\\s*\\{([^}]+)\\}`, 'i')
		const exprMatch = normalized.match(exprPattern)

		if (exprMatch) {
			const expression = exprMatch[1]!.trim()
			const isTemplateLiteral = expression.startsWith('`') && expression.endsWith('`')
			const cleanExpression = isTemplateLiteral ? expression.slice(1, -1) : expression

			// For dynamic attributes, search by VALUE to find the source definition
			if (sourceFilePath) {
				const sourceLocation = await findAttributeSourceLocation(cleanExpression, value, sourceFilePath, templates)
				if (sourceLocation) {
					return [attrName, {
						value,
						sourcePath: sourceLocation.file,
						sourceLine: sourceLocation.line,
						sourceSnippet: sourceLocation.snippet,
					}] as const
				}
			}

			// Prefer a template-level miss over falling back to the entry
			// sourcePath, which may be an unrelated file (e.g. an i18n JSON).
			if (sourceFilePath) {
				const attrLine = findAttributeLineInSnippet(attrName, snippetLines, openingTagStartLine)
				return [attrName, {
					value,
					sourcePath: sourceFilePath,
					sourceLine: attrLine,
					sourceSnippet: (attrLine && sourceLines) ? sourceLines[attrLine - 1] || '' : undefined,
				}] as const
			}

			return [attrName, { value }] as const
		}

		// Check for static attribute: attr="value" or attr='value'
		const staticPattern = new RegExp(`${escapedAttrName}\\s*=\\s*["']([^"']*)["']`, 'i')
		const staticMatch = normalized.match(staticPattern)

		if (staticMatch) {
			const attrLine = findAttributeLineInSnippet(attrName, snippetLines, openingTagStartLine)

			return [attrName, {
				value,
				sourcePath: sourceFilePath,
				sourceLine: attrLine,
				sourceSnippet: (attrLine && sourceLines) ? sourceLines[attrLine - 1] || '' : undefined,
			}] as const
		}

		// Check for boolean attribute (just the attribute name, no value)
		const boolPattern = new RegExp(`\\s${escapedAttrName}(?:\\s|>|/>)`, 'i')
		if (boolPattern.test(normalized)) {
			const attrLine = findAttributeLineInSnippet(attrName, snippetLines, openingTagStartLine)

			return [attrName, {
				value,
				sourcePath: sourceFilePath,
				sourceLine: attrLine,
				sourceSnippet: (attrLine && sourceLines) ? sourceLines[attrLine - 1] || '' : undefined,
			}] as const
		}

		// Fallback: couldn't determine source type, keep original
		return [attrName, attr] as const
	})

	const results = await Promise.all(attrPromises)
	for (const [attrName, attrValue] of results) {
		result[attrName] = attrValue
	}

	return result
}

/**
 * Find the 1-indexed line number of an attribute within an opening tag snippet.
 */
function findAttributeLineInSnippet(
	attrName: string,
	snippetLines: string[],
	startLine?: number,
): number | undefined {
	if (!startLine) return undefined
	const attrPattern = new RegExp(`(?:^|\\s)${escapeRegex(attrName)}(?:\\s*=|\\s|>|/>|$)`, 'i')
	for (let i = 0; i < snippetLines.length; i++) {
		if (attrPattern.test(snippetLines[i]!)) {
			return startLine + i
		}
	}
	return undefined
}

/**
 * Update colorClasses entries with source info from the class attribute in the opening tag.
 * All color classes come from the same `class="..."` attribute, so they share the same source location.
 */
export function updateColorClassSources(
	openingTagSnippet: string,
	colorClasses: Record<string, Attribute>,
	sourceFilePath?: string,
	openingTagStartLine?: number,
	sourceLines?: string[],
): Record<string, Attribute> {
	const snippetLines = openingTagSnippet.split('\n')
	const classLine = findAttributeLineInSnippet('class', snippetLines, openingTagStartLine)
	const sourceSnippet = (classLine && sourceLines) ? sourceLines[classLine - 1] || '' : undefined

	const result: Record<string, Attribute> = {}
	for (const [key, attr] of Object.entries(colorClasses)) {
		result[key] = {
			...attr,
			sourcePath: sourceFilePath,
			sourceLine: classLine,
			sourceSnippet,
		}
	}
	return result
}

/**
 * Extract innerHTML from a complete tag snippet.
 * Given `<p class="foo">content here</p>`, returns `content here`.
 *
 * @param snippet - The complete tag snippet from source
 * @param tag - The tag name (e.g., 'p', 'h1')
 * @returns The innerHTML portion, or undefined if can't extract
 */
export function extractInnerHtmlFromSnippet(snippet: string, tag: string): string | undefined {
	// Match opening tag (with any attributes) and extract content until closing tag
	// Handle both single-line and multi-line cases
	const escapedTag = escapeRegex(tag)
	const openTagPattern = new RegExp(`<${escapedTag}(?:\\s[^>]*)?>`, 'i')
	const closeTagPattern = new RegExp(`</${escapedTag}>`, 'i')

	const openMatch = snippet.match(openTagPattern)
	if (!openMatch) return undefined

	const openTagEnd = openMatch.index! + openMatch[0].length
	const closeMatch = snippet.match(closeTagPattern)
	if (!closeMatch) return undefined

	const closeTagStart = closeMatch.index!

	// Extract content between opening and closing tags
	if (closeTagStart > openTagEnd) {
		return snippet.substring(openTagEnd, closeTagStart)
	}

	return undefined
}

/**
 * Extract the full <img> tag snippet from source lines
 */
export function extractImageSnippet(lines: string[], startLine: number): string {
	const snippetLines: string[] = []
	let foundClosing = false

	for (let i = startLine; i < Math.min(startLine + 10, lines.length); i++) {
		const line = lines[i]
		if (!line) continue

		snippetLines.push(line)

		// Check if this line contains the closing of the img tag
		// img tags can be self-closing /> or just >
		if (line.includes('/>') || (line.includes('<img') && line.includes('>'))) {
			foundClosing = true
			break
		}
	}

	if (!foundClosing && snippetLines.length > 1) {
		return snippetLines[0]!
	}

	return snippetLines.join('\n')
}

/**
 * Read source file and extract the complete element at the specified line.
 *
 * @param sourceFile - Path to source file (relative to cwd)
 * @param sourceLine - 1-indexed line number
 * @param tag - The tag name
 * @returns The complete element from source, or undefined if can't extract
 */
export async function extractSourceSnippet(
	sourceFile: string,
	sourceLine: number,
	tag: string,
): Promise<string | undefined> {
	try {
		const filePath = resolveSourcePath(sourceFile)

		const content = await projectFiles().readFile(filePath)
		const lines = content.split('\n')

		// Extract the complete tag snippet (including wrapper element)
		return extractCompleteTagSnippet(lines, sourceLine - 1, tag)
	} catch {
		return undefined
	}
}

// ============================================================================
// Manifest Enhancement
// ============================================================================

/**
 * Build the manifest entry produced when rendered text resolved to a
 * translation-dictionary file (e.g. `src/i18n/cs.json`).
 *
 * Text edits target the JSON entry (`sourcePath`/`sourceLine`/`sourceSnippet`),
 * while `attributes.*` and `colorClasses.*` keep pointing at the template's
 * `<tag>` — those edits belong on the element, not the dictionary.
 */
async function applyTranslationSource(
	entry: ManifestEntry,
	indexHit: SourceLocation,
	attributes: ManifestEntry['attributes'],
	colorClasses: ManifestEntry['colorClasses'],
	pageTemplates: readonly string[] | undefined,
): Promise<ManifestEntry> {
	const hitSnippet = indexHit.snippet ?? ''
	let resolvedAttributes = attributes
	let resolvedColorClasses = colorClasses

	// When the hit comes from an i18n dictionary, look up the template element
	// that references the translation key so attr/class edits can target it.
	const needsTemplateLookup = isTranslationFilePath(indexHit.file)
		&& ((attributes && !hasAnySourcePath(attributes)) || (colorClasses && !hasAnySourcePath(colorClasses)))

	if (needsTemplateLookup && entry.tag) {
		const translationKey = extractTranslationKeyFromSnippet(hitSnippet)
		if (translationKey) {
			const templates = pageTemplates ?? await astroFilesUnder(templateSearchDirs())
			const templateLoc = await findTemplateElementUsingStringLiteral(translationKey, entry.tag, templates)
			if (templateLoc) {
				const openingTagInfo = extractOpeningTagWithLine(templateLoc.lines, templateLoc.line - 1, entry.tag)
				if (openingTagInfo) {
					const openingStartLine = openingTagInfo.startLine + 1
					if (attributes) {
						resolvedAttributes = await updateAttributeSources(
							openingTagInfo.snippet,
							attributes,
							templateLoc.file,
							openingStartLine,
							templateLoc.lines,
							templates,
						)
					}
					if (colorClasses) {
						resolvedColorClasses = updateColorClassSources(
							openingTagInfo.snippet,
							colorClasses,
							templateLoc.file,
							openingStartLine,
							templateLoc.lines,
						)
					}
				}
			}
		}
	}

	return {
		...entry,
		sourcePath: indexHit.file,
		sourceLine: indexHit.line,
		sourceSnippet: hitSnippet,
		variableName: indexHit.variableName,
		allowStyling: false,
		attributes: resolvedAttributes,
		colorClasses: resolvedColorClasses,
		sourceHash: generateSourceHash(hitSnippet || entry.text || ''),
	}
}

/** True when any of the attribute/colorClass values already carries a sourcePath. */
function hasAnySourcePath(bag: Record<string, { sourcePath?: string }>): boolean {
	for (const key in bag) {
		if (bag[key]?.sourcePath) return true
	}
	return false
}

/**
 * Extract string literals from every `{…}` expression in an Astro snippet.
 * Intended to recover translation keys from patterns like:
 *   {t(locale, 'nav.prague4')}
 *   {cs['nav.prague4']}
 *   {dict.nav['prague4']}
 *
 * Nested braces inside template strings can fool the naive brace tracker but
 * not in ways that matter here — we only care about literal string arguments.
 */
export function extractStringLiteralsFromExpressions(snippet: string): string[] {
	const pattern = /'((?:[^'\\]|\\.)+)'|"((?:[^"\\]|\\.)+)"|`((?:[^`\\$]|\\.)+)`/g
	return expressionCode(snippet).flatMap(code =>
		Array.from(code.matchAll(pattern), ([, single, double, template]) => single ?? double ?? template ?? '')
	)
}

/** What is inside each outermost `{…}` of a snippet. */
function expressionCode(snippet: string): string[] {
	const found: string[] = []
	let depth = 0
	let exprStart = -1
	for (let i = 0; i < snippet.length; i++) {
		const ch = snippet[i]
		if (ch === '{') {
			if (depth === 0) exprStart = i + 1
			depth++
		} else if (ch === '}') {
			depth--
			if (depth === 0 && exprStart >= 0) {
				found.push(snippet.slice(exprStart, i))
				exprStart = -1
			}
		}
	}
	return found
}

/**
 * When the template expression references a literal translation key (e.g.
 * `{t(locale, 'nav.prague4')}`), look the key up directly in the i18n index
 * and return its places in the dictionaries whose value is the rendered text.
 */
function translationPlaces(snippet: string, entryText: string): Places {
	const found = new Places()
	const normalizedText = normalizeText(entryText)
	for (const literal of extractStringLiteralsFromExpressions(snippet)) {
		for (const hit of translationsOf(literal, normalizedText)) found.add(hit)
	}
	return found
}

/**
 * The variables and paths a snippet renders, like `title` and `links[0].href` of `{title}` and `{links[0].href}`.
 * Without any, the code it has instead, like `title.trim()`.
 */
function expressionsIn(snippet: string): string[] {
	const paths = Array.from(snippet.matchAll(/\{\s*(\w+(?:\.\w+|\[\d+\])*)\s*\}/g), match => match[1] ?? '')
	if (paths.length > 0) return paths
	const code = expressionCode(snippet).join('\n')
	return code.trim() ? [code] : []
}

/** Where the values the expressions show are written, followed from each variable they name. */
async function followExpressions(filePath: string, expressions: readonly string[], search: ValueSearch): Promise<Places> {
	const found = new Places()
	for (const expression of expressions) {
		const paths = /^[\w.[\]]+$/.test(expression) ? [expression] : namesIn(expression)
		for (const path of paths) found.addAll(await expressionPlaces(filePath, path, search))
	}
	return found
}

/** Where the text of an element, which its source gets from an expression, is written. Several places: which one is not known. */
async function dynamicTextPlaces(
	entry: ManifestEntry,
	tag: string,
	filePath: string,
	cached: CachedParsedFile,
	snippet: string,
	search: ValueSearch,
): Promise<Places> {
	const expressions = expressionsIn(snippet)
	const traced = await elementPlaces(filePath, tag, search, entry.sourceLine)
	if (traced.size === 0) traced.addAll(await followExpressions(filePath, expressions, search))
	if (traced.size > 0) return traced

	// An explicit `{t(locale, 'key')}` is a stronger signal than an equal value.
	const translated = translationPlaces(snippet, entry.text ?? '')
	if (translated.size > 0) return translated

	const equal = equalValues(filePath, cached, expressions, search.holds)
	// An expression that was followed and led nowhere has its value from elsewhere: an equal prop is not its source.
	if (equal.size > 0 || expressions.length > 0) return equal
	const takesProps = cached.propAliases.size > 0 || cached.content.includes('Astro.props')
	return takesProps ? passedLiteralPlaces(search) : equal
}

/** Whether the expression of an image is an imported value, like `{hero.src}`: such an image is changed at its import. */
function isImported(expression: string, { imports }: CachedParsedFile): boolean {
	const name = expression.match(/^\{\s*(\w+)(?:\.\w+|\[\d+\])*\s*\}$/)?.[1]
	return imports.some(({ localName }) => localName === name)
}

/** How often an Astro file uses an imported name: anywhere in its code, and in the expressions of its template. */
function countUses(content: string, name: string): number {
	const frontmatter = content.match(/^\s*---\r?\n[\s\S]*?\r?\n---/)?.[0] ?? ''
	const code = frontmatter.replace(/^\s*import\b.*$/gm, '')
	const inCode = code.match(new RegExp(`\\b${escapeRegex(name)}\\b`, 'g')) ?? []
	const inTemplate = content.slice(frontmatter.length).match(new RegExp(`\\{[^{}"'\`]*\\b${escapeRegex(name)}\\b`, 'g')) ?? []
	return inCode.length + inTemplate.length
}

/**
 * The path of an image address written in `file`, from the project root when it is a file's, without a query. `undefined`
 * when only a build can tell (an alias, a part of an expression).
 */
function imagePathOf(address: string, file: string): string | undefined {
	const written = address.replace(/[?#].*$/, '').replace(/^(?:[a-z][a-z\d+.-]*:)?\/\/[^/]*/i, '')
	if (written.startsWith('/')) {
		const fromRoot = toProjectRelativePath(written)
		return fromRoot.startsWith('..') ? written : `/${fromRoot}`
	}
	const isRelative = written.startsWith('./') || written.startsWith('../')
	return isRelative ? path.posix.join('/', path.posix.dirname(toProjectRelativePath(file)), written) : undefined
}

/**
 * How many times `content` names the image `src` of `writtenIn`. Another image with the same file name is not counted,
 * unless its address can lead to this one: a CDN or an expression can put something before it, as the lookup of an image allows too.
 */
function countImageAddresses(content: string, file: string, src: string, writtenIn: string): number {
	const wanted = imagePathOf(src, writtenIn)
	const addresses = content.matchAll(new RegExp(`(\\}?)([^\\s"'\`(){}<>,=]*)${escapeRegex(path.basename(src))}([^\\s"'\`(){}<>,]*)`, 'g'))
	let count = 0
	for (const [whole, expression] of addresses) {
		const address = expression ? undefined : imagePathOf(whole, file)
		if (address === undefined || wanted === undefined || address.endsWith(wanted) || wanted.endsWith(address)) count++
	}
	return count
}

/** The `srcset` of the image tag a snippet begins in or holds, empty when it is not clear which tag that is. */
function ownSrcsetOf(snippet = ''): string {
	const [tag, ...others] = snippet.match(/^[^<>]+(?=>)|<(?:img|Image)\b[^<>]*(?=>)/g) ?? []
	return others.length === 0 ? tag?.match(/\bsrcset\s*=\s*(?:"[^"]*"|'[^']*')/i)?.[0] ?? '' : ''
}

/** An entry whose source is not certain: without one it cannot be edited. */
function withoutSource(entry: ManifestEntry): ManifestEntry {
	const { sourcePath: _path, sourceLine: _line, sourceSnippet: _snippet, ...rest } = entry
	return rest
}

/**
 * Enhance manifest entries with actual source snippets from source files.
 * This reads the source files and extracts the innerHTML at the specified locations.
 * For images, it finds the correct line containing the src attribute.
 *
 * @param entries - Manifest entries to enhance
 * @returns Enhanced entries with sourceSnippet and openingTagSnippet populated
 */
export async function enhanceManifestWithSourceSnippets(
	entries: Record<string, ManifestEntry>,
	collectionDefinitions?: Record<string, CollectionDefinition>,
	pageFiles?: readonly string[],
	page?: PageSources,
): Promise<Record<string, ManifestEntry>> {
	// Ensure the search index is ready (returns immediately if already built,
	// otherwise waits for the in-flight initialization or triggers a new one).
	await initializeSearchIndex()

	const enhanced: Record<string, ManifestEntry> = {}

	// Build a reverse-reference index once so we don't recompute per entry
	const referenceIndex: CollectionReferenceIndex = new Map()
	if (collectionDefinitions) {
		for (const [colName, colDef] of Object.entries(collectionDefinitions)) {
			for (const field of colDef.fields) {
				const target = field.type === 'reference'
					? field.collection
					: (field.type === 'array' && field.itemType === 'reference')
					? field.collection
					: undefined
				if (target) {
					let arr = referenceIndex.get(target)
					if (!arr) {
						arr = []
						referenceIndex.set(target, arr)
					}
					arr.push({ collection: colName, fieldName: field.name, ...(field.type === 'array' && { isArray: true }) })
				}
			}
		}
	}

	// Build collection text index upfront for O(1) lookups in both entries and augment phases
	if (collectionDefinitions && Object.keys(collectionDefinitions).length > 0) {
		await buildCollectionTextIndex(collectionDefinitions)
	}

	// Propagate collectionName/collectionSlug from wrapper entries to their children.
	// The HTML processor only sets collection info on the wrapper element itself;
	// child entries (images, text) need it for direct data-file resolution.
	// Build parent→children lookup, then propagate down the tree.
	const childrenOf = new Map<string, ManifestEntry[]>()
	for (const entry of Object.values(entries)) {
		if (entry.parentComponentId) {
			const siblings = childrenOf.get(entry.parentComponentId)
			if (siblings) siblings.push(entry)
			else childrenOf.set(entry.parentComponentId, [entry])
		}
	}
	const propagateCollection = (parentId: string, name: string, slug: string) => {
		const children = childrenOf.get(parentId)
		if (!children) return
		for (const child of children) {
			if (!child.collectionName) {
				child.collectionName = name
				child.collectionSlug = slug
				propagateCollection(child.id, name, slug)
			}
		}
	}
	for (const entry of Object.values(entries)) {
		if (entry.collectionName && entry.collectionSlug) {
			propagateCollection(entry.id, entry.collectionName, entry.collectionSlug)
		}
	}

	// The collections a value found in collection data may be attributed to, computed on first need.
	let readable: Promise<ReadonlySet<string>> | undefined
	const readableCollections = (): Promise<ReadonlySet<string>> => {
		if (!collectionDefinitions) return Promise.resolve(new Set())
		readable ??= collectionsReadByPage(entries, [...(pageFiles ?? []), ...(page?.renderedFiles ?? [])], collectionDefinitions)
		return readable
	}

	// The files the page is built from; without `page` the caller asks about the whole project.
	let behind: Promise<{ files: ReadonlySet<string>; withEntries: ReadonlySet<string>; templates: string[] }> | undefined
	const filesBehindThisPage = async () => {
		if (!page) return undefined
		const route = page.routeFile ? [page.routeFile] : []
		behind ??= filesBehindPage(entries, [...(pageFiles ?? []), ...page.renderedFiles, ...route]).then(async files => ({
			files,
			withEntries: new Set([...files, ...entryFilesOf(await readableCollections(), collectionDefinitions ?? {})]),
			templates: projectTemplatesAmong([...files]),
		}))
		return behind
	}

	// Shared file read cache — avoids redundant fs.readFile calls
	// when many entries share the same source file
	const fileContentCache = new Map<string, { content: string; lines: string[] }>()
	const readFileWithCache = async (filePath: string): Promise<{ content: string; lines: string[] }> => {
		const cached = fileContentCache.get(filePath)
		if (cached) return cached
		const content = await projectFiles().readFile(filePath)
		const lines = content.split('\n')
		const result = { content, lines }
		fileContentCache.set(filePath, result)
		return result
	}

	/**
	 * Whether nothing else in the `files` can show the image found at `location`. The image index does not know
	 * every prop, so a second place that names the image, or its import, can be the one an element shows.
	 */
	const readOrEmpty = (file: string) => readFileWithCache(resolveSourcePath(file)).then(({ content }) => content, () => '')
	/** How many times the `files` name the image, without the `srcset` of the `places` themselves: that is not another use. */
	const countNamings = async (
		src: string,
		places: ReadonlyArray<Pick<SourceLocation, 'file' | 'snippet'>>,
		files: ReadonlySet<string>,
	): Promise<number> => {
		const writtenIn = places[0]?.file ?? ''
		const counts = await Promise.all([...files].map(async file => countImageAddresses(await readOrEmpty(file), file, src, writtenIn)))
		const own = places.map(({ file, snippet }) => -countImageAddresses(ownSrcsetOf(snippet), file, src, writtenIn))
		return [...counts, ...own].reduce((sum, count) => sum + count, 0)
	}
	const isOnlyUse = async (location: SourceLocation, src: string, files: ReadonlySet<string>): Promise<boolean> => {
		if (await countNamings(src, [location], files) > 1) return false
		const imported = location.snippet?.match(/\bsrc=\{\s*(\w+)/)?.[1]
		return !imported || countUses(await readOrEmpty(location.file), imported) === 1
	}

	/**
	 * The place of the `occurrence`-th element that shows an image the page writes several times. Certain only when
	 * one file writes them all outside of expressions and in the same slot of the same components, nothing else names the
	 * image, and the page shows it as many times as it is written: then the elements come in the order of the source.
	 */
	const placeInOrder = async (
		places: readonly ImageIndexEntry[],
		shownSrc: string,
		occurrence: number | undefined,
		files: ReadonlySet<string>,
	): Promise<SourceLocation | undefined> => {
		const [first] = places
		if (!first || first.inComponents === undefined || occurrence === undefined) return undefined
		const shown = Object.values(entries).filter(other => other.imageMetadata?.src === shownSrc)
		if (shown.length !== places.length || shown.some(other => other.sourceLine !== undefined)) return undefined
		if (new Set(places.map(({ line }) => line)).size !== places.length) return undefined
		if (places.some(({ file, src, isTemplateImg }) => file !== first.file || src !== first.src || !isTemplateImg)) return undefined
		if (places.some(({ inComponents }) => inComponents !== first.inComponents)) return undefined
		if (await countNamings(first.src, places, files) !== places.length) return undefined
		const place = [...places].sort((a, b) => a.line - b.line)[occurrence]
		return place && imageEntryToLocation(place)
	}

	// Built lazily on first need — most entry sets don't have any astroImage <Image> tags
	// rendered outside `<Content />`, in which case we never iterate the collections.
	let astroImageIndex: AstroImageCollectionIndex | undefined
	const getAstroImageIndex = () => {
		if (!astroImageIndex && collectionDefinitions) {
			astroImageIndex = buildAstroImageCollectionIndex(collectionDefinitions)
		}
		return astroImageIndex
	}

	// Process entries in parallel for better performance
	const entryPromises = Object.entries(entries).map(async ([id, entry]) => {
		// An element marked with a field or prop address is edited through it: no snippet is looked up.
		if (entry.fieldAddress || entry.propAddress) return [id, entry] as const

		// A whole list was read from its template while marking; only its attributes are still to be traced.
		if (entry.isList && entry.sourcePath && entry.sourceLine && entry.sourceSnippet) {
			const listed: ManifestEntry = { ...entry, sourceHash: generateSourceHash(entry.sourceSnippet) }
			try {
				const { lines } = await readFileWithCache(resolveSourcePath(entry.sourcePath))
				const openingTag = extractOpeningTagWithLine(lines, entry.sourceLine - 1, entry.tag)
				if (openingTag) {
					const line = openingTag.startLine + 1
					if (entry.attributes) listed.attributes = await updateAttributeSources(openingTag.snippet, entry.attributes, entry.sourcePath, line, lines)
					if (entry.colorClasses) listed.colorClasses = updateColorClassSources(openingTag.snippet, entry.colorClasses, entry.sourcePath, line, lines)
				}
			} catch {
				// The file cannot be read any more: the list keeps what marking found.
			}
			return [id, listed] as const
		}

		// Handle image entries specially - find the line with src attribute
		if (entry.imageMetadata?.src) {
			// Rendered from a markdown body no entry is known for: no template is its source.
			if (entry.textResolved === false) return [id, entry] as const
			// Astro `image()` URLs (`/_image?href=/@fs/.../src/content/<collection>/<...>`)
			// embed the source path. If we can match that path to a collection entry's
			// directory, treat this image as belonging to that entry — even when no
			// ancestor was tagged as the collection wrapper (e.g. a `<Image>` rendered
			// outside `<Content />`).
			if (!entry.collectionName) {
				const index = getAstroImageIndex()
				const inferred = index && inferCollectionFromAstroImageUrl(entry.imageMetadata.src, index)
				if (inferred) {
					entry.collectionName = inferred.collectionName
					entry.collectionSlug = inferred.collectionSlug
				}
			}

			// ── Collection images: resolve directly from the data file ──
			// When an image belongs to a known collection entry, bypass the search index
			// entirely. Astro hashes image filenames (e.g. ./photo.jpg → /assets/a1b2c3.webp),
			// making reverse URL lookup unreliable. Instead, look up the image field(s)
			// directly in the collection entry's data file.
			if (entry.collectionName && entry.collectionSlug && collectionDefinitions) {
				const imageLocation = await resolveCollectionImageField(
					entry,
					collectionDefinitions,
					referenceIndex,
				)
				if (imageLocation) {
					return [id, imageLocation] as const
				}
			}

			// ── Non-collection images: find via search index / AST ──
			const behindPage = await filesBehindThisPage()
			const readableEntryFiles = entryFilesOf(await readableCollections(), collectionDefinitions ?? {})
			const { src, srcSet, srcOccurrence } = entry.imageMetadata
			let imageLocation: SourceLocation | undefined
			let held = false
			if (behindPage) {
				const hasOwnLine = entry.sourceLine !== undefined
				// A file without a line is not where the image is written. See `imageAnnotation` in the marking.
				const isInherited = !hasOwnLine && entry.sourcePath !== undefined
				const annotation = isInherited ? { isInherited } : { file: entry.sourcePath, line: entry.sourceLine }
				const only = findOnlyImageSource(src, srcSet, annotation, readableEntryFiles, behindPage.files)
				imageLocation = only.location
				held = only.held
				if (!hasOwnLine) {
					entry = withoutSource(entry)
					if (only.location && only.src && !await isOnlyUse(only.location, only.src, behindPage.withEntries)) return [id, entry] as const
					if (only.places && !isInherited) imageLocation = await placeInOrder(only.places, src, srcOccurrence, behindPage.withEntries)
				}
			} else {
				// Always pass preferredLocation when srcOccurrence is set, even if
				// entry.sourcePath is missing: html-processor populates srcOccurrence
				// independently of Astro's source attribution.
				const preferredLocation = entry.sourcePath || srcOccurrence !== undefined
					? { file: entry.sourcePath, line: entry.sourceLine, srcOccurrence }
					: undefined
				imageLocation = await findImageSourceLocation(src, srcSet, pageFiles, preferredLocation, readableEntryFiles)
			}

			// The element Astro points at when the image is not written there but reaches it through an
			// expression (src={variable}). What the expression leads to goes before an equal image elsewhere.
			let throughExpression: ManifestEntry | undefined
			const ownFile = entry.sourcePath ? toProjectRelativePath(entry.sourcePath) : undefined
			if (entry.sourcePath && entry.sourceLine && (!imageLocation || behindPage)) {
				try {
					const filePath = resolveSourcePath(entry.sourcePath)
					const cached = await getCachedParsedFile(filePath)
					const nearby = cached && findImagesNearLine(cached.ast, entry.sourceLine, cached.lines)
					const nearbyImg = nearby?.images.length === 1 && !nearby.isMaybePassed ? nearby.images[0] : undefined
					const isInOwnFile = imageLocation?.file === ownFile
					// An equal image in the same file is this one only when no expression can give the element its own.
					const isWrittenHere = isInOwnFile && !nearby?.isMaybePassed && !nearby?.images.some(({ expression }) => expression !== undefined)
					const isUnclear = !nearbyImg && !isWrittenHere && (isInOwnFile || (nearby?.isOnLine && imageLocation))
					if (behindPage && isUnclear) return [id, withoutSource(entry)] as const
					if (cached && nearbyImg && !isWrittenHere) {
						const resolvedEntry = await resolveImageExpression(
							entry,
							nearbyImg,
							cached,
							filePath,
							collectionDefinitions,
							referenceIndex,
							readableCollections,
							behindPage?.templates,
						)
						if (resolvedEntry) return [id, resolvedEntry] as const
						// An equal image elsewhere is not what the expression shows.
						const { expression } = nearbyImg
						if (behindPage && held && expression !== undefined && !isImported(expression, cached)) return [id, withoutSource(entry)] as const
						throughExpression = {
							...entry,
							sourceLine: nearbyImg.line,
							sourceSnippet: nearbyImg.snippet,
							sourceHash: generateSourceHash(nearbyImg.snippet || src),
						}
					}
				} catch {
					// Without the file only the image's own places are left
				}
			}
			if (held && !imageLocation) return [id, withoutSource(entry)] as const

			if (imageLocation) {
				const sourceHash = generateSourceHash(imageLocation.snippet || src)
				const updated: ManifestEntry = {
					...entry,
					sourcePath: imageLocation.file,
					sourceLine: imageLocation.line,
					sourceSnippet: imageLocation.snippet,
					sourceHash,
				}

				// Also update attribute and colorClasses source info from the opening tag
				try {
					const filePath = resolveSourcePath(imageLocation.file)
					const { lines } = await readFileWithCache(filePath)
					const openingTagInfo = extractOpeningTagWithLine(lines, imageLocation.line - 1, entry.tag)

					if (openingTagInfo) {
						const startLine = openingTagInfo.startLine + 1
						if (updated.attributes) {
							updated.attributes = await updateAttributeSources(
								openingTagInfo.snippet,
								updated.attributes,
								imageLocation.file,
								startLine,
								lines,
								behindPage?.templates,
							)
						}
						if (updated.colorClasses) {
							updated.colorClasses = updateColorClassSources(
								openingTagInfo.snippet,
								updated.colorClasses,
								imageLocation.file,
								startLine,
								lines,
							)
						}
					}
				} catch {
					// Couldn't read file - return without source lines on attributes
				}

				return [id, updated] as const
			}

			if (throughExpression) return [id, throughExpression] as const

			// Final fallback: the one entry of a collection the page reads that holds the image URL
			const collectionResult = lookupCollectionImage(src, referenceIndex, await readableCollections())
			if (collectionResult) {
				return [id, applyCollectionSource(entry, collectionResult, referenceIndex)] as const
			}

			return [id, entry] as const
		}

		// Collection text: resolve directly from the data file
		if (entry.text?.trim() && entry.collectionName && entry.collectionSlug && collectionDefinitions) {
			const textLocation = await resolveCollectionTextField(
				entry,
				collectionDefinitions,
				referenceIndex,
			)
			if (textLocation) {
				return [id, textLocation] as const
			}
		}

		// Two cases want the index over the marking phase:
		// (1) text rendered via translation helpers / runtimes that don't inject
		//     `data-astro-source-*` (toast i18n the JSON; rendered template gets coords).
		// (2) `{fact.value}`-style expressions where Astro points sourceLine at the
		//     JSX template line — the real edit target is the variable definition.
		const trimmedEntryText = entry.text?.trim()
		const alreadyResolved = entry.sourceSnippet || entry.variableName
		if (!alreadyResolved && entry.textResolved !== false && trimmedEntryText && entry.tag) {
			// With a line, the element itself says where its text comes from.
			const sameFileHit = entry.sourcePath && !entry.sourceLine
				? findVariableHitInFile(trimmedEntryText, entry.tag, entry.sourcePath)
				: undefined
			const noCoords = !entry.sourcePath || !entry.sourceLine
			const readable = !sameFileHit && noCoords ? await readableCollections() : undefined
			if (readable && readableCollectionsHoldText(trimmedEntryText, readable)) {
				const collectionSource = lookupCollectionText(trimmedEntryText, referenceIndex, readable)
				const within = (await filesBehindThisPage())?.files
				const indexHit = findInTextIndex(trimmedEntryText, entry.tag, pageFiles, page?.renderedFiles, within)
				// Without coordinates, equal text in a template and in collection data cannot be told apart.
				const inTemplate = indexHit ? indexHit.file !== collectionSource?.file : within !== undefined && textIndexHolds(trimmedEntryText, within)
				if (!collectionSource || inTemplate) return [id, entry] as const
				return [id, applyCollectionSource(entry, collectionSource, referenceIndex, { allowStyling: false })] as const
			}
			let winner = sameFileHit
			if (!winner && noCoords) {
				const within = (await filesBehindThisPage())?.withEntries
				winner = findInTextIndex(trimmedEntryText, entry.tag, pageFiles, page?.renderedFiles, within)
			}

			if (winner) {
				if (isTranslationFilePath(winner.file)) {
					const resolved = await applyTranslationSource(
						entry,
						winner,
						entry.attributes,
						entry.colorClasses,
						(await filesBehindThisPage())?.templates,
					)
					return [id, resolved] as const
				}
				entry = {
					...entry,
					sourcePath: winner.file,
					sourceLine: winner.line,
					...(winner.variableName ? { variableName: winner.variableName } : {}),
				}
			}
		}

		// Skip if already has sourceSnippet or missing source info
		if (entry.sourceSnippet || !entry.sourcePath || !entry.sourceLine || !entry.tag) {
			return [id, entry] as const
		}

		// Read file once and extract both snippets
		try {
			const filePath = resolveSourcePath(entry.sourcePath)

			const { content, lines } = await readFileWithCache(filePath)

			// Extract the complete source element
			const sourceSnippet = extractCompleteTagSnippet(lines, entry.sourceLine - 1, entry.tag)

			// Extract opening tag with its start line for attribute line tracking
			const openingTagInfo = extractOpeningTagWithLine(lines, entry.sourceLine - 1, entry.tag)

			// Update attribute sources if we have an opening tag and attributes
			// - Static attributes get sourceLine/snippet from the template
			// - Dynamic attributes get traced to their actual value definition
			let attributes = entry.attributes
			if (openingTagInfo && attributes) {
				attributes = await updateAttributeSources(
					openingTagInfo.snippet,
					attributes,
					entry.sourcePath,
					openingTagInfo.startLine + 1, // Convert to 1-indexed
					lines,
					(await filesBehindThisPage())?.templates,
				)
			}

			// Update colorClasses with source info from the class attribute
			let colorClasses = entry.colorClasses
			if (openingTagInfo && colorClasses) {
				colorClasses = updateColorClassSources(
					openingTagInfo.snippet,
					colorClasses,
					entry.sourcePath,
					openingTagInfo.startLine + 1, // Convert to 1-indexed
					lines,
				)
			}

			if (sourceSnippet) {
				const trimmedText = entry.text?.trim()
				const textIsInSnippet = !trimmedText || snippetContainsText(sourceSnippet, trimmedText)

				// Check if text is directly in the snippet (static content)
				if (!textIsInSnippet) {
					// Text from a dynamic expression: follow it to where its value is written
					const cached = await getCachedParsedFile(filePath)
					const behindPage = await filesBehindThisPage()
					if (cached) {
						const search = await textSearch(trimmedText, behindPage?.templates)
						const places = await dynamicTextPlaces(entry, entry.tag, filePath, cached, sourceSnippet, search)
						const place = places.only
						if (place && isTranslationFilePath(place.file)) {
							const resolved = await applyTranslationSource(entry, place, attributes, colorClasses, behindPage?.templates)
							return [id, resolved] as const
						}
						if (place) {
							const placeSnippet = place.snippet ?? trimmedText
							return [id, {
								...entry,
								// Astro's own spelling of the path is kept for a value in the same file.
								sourcePath: place.file === toProjectRelativePath(entry.sourcePath) ? entry.sourcePath : place.file,
								sourceLine: place.line,
								sourceSnippet: placeSnippet,
								variableName: place.variableName,
								allowStyling: false,
								attributes,
								colorClasses,
								sourceHash: generateSourceHash(placeSnippet),
							}] as const
						}
						if (places.size > 0) {
							const sourceHash = generateSourceHash(sourceSnippet)
							return [id, { ...entry, sourceSnippet, attributes, colorClasses, sourceHash, textResolved: false }] as const
						}
					}

					// A file that could not be parsed is searched for the literal text.
					const foundLine = cached ? undefined : findTextDefinitionLine(content, lines, trimmedText)
					if (foundLine) {
						const defSnippet = lines[foundLine - 1] || ''
						const sourceHash = generateSourceHash(defSnippet)
						return [id, {
							...entry,
							sourceLine: foundLine,
							sourceSnippet: defSnippet,
							attributes,
							colorClasses,
							sourceHash,
						}] as const
					}

					// Search collection frontmatter — text rendered on listing pages
					// from collection entries (e.g. {post.data.title}) won't be found
					// through AST or prop lookups since the value lives in a .md file
					const readable = await readableCollections()
					if (collectionDefinitions && Object.keys(collectionDefinitions).length > 0) {
						const mdSource = lookupCollectionText(trimmedText, referenceIndex, readable)
						if (mdSource) {
							return [
								id,
								applyCollectionSource(entry, mdSource, referenceIndex, {
									allowStyling: false,
									attributes,
									colorClasses,
								}),
							] as const
						}
					}

					// Last resort — consult the text index (covers i18n JSON dictionaries
					// and any other indexed text that shares no tag with the rendered element).
					// Astro stamps `data-astro-source-file` with an absolute path while the
					// index stores relative ones, so both sides are normalized before the
					// comparison — otherwise a same-file hit always looks like a new location
					// and overwrites the coordinates Astro already gave us.
					// A value several entries of a read collection hold is still collection content: equal
					// text in another template is not where it was rendered from.
					const indexHit = readableCollectionsHoldText(trimmedText, readable)
						? undefined
						: findInTextIndex(trimmedText, entry.tag, pageFiles, page?.renderedFiles, behindPage?.withEntries)
					// Past an expression that was followed only a dictionary counts: another template's equal text is its own.
					const isPossible = indexHit && (!behindPage || isTranslationFilePath(indexHit.file) || expressionsIn(sourceSnippet).length === 0)
					if (indexHit && isPossible && indexHit.file !== toProjectRelativePath(entry.sourcePath)) {
						const resolved = await applyTranslationSource(entry, indexHit, attributes, colorClasses, behindPage?.templates)
						return [id, resolved] as const
					}
				}

				// Original static content path. Reaching here with text that isn't in the
				// snippet means every lookup above came up empty — the editor locks the
				// entry instead of letting the user type into an edit that can't be saved.
				const sourceHash = generateSourceHash(sourceSnippet)
				return [id, {
					...entry,
					sourceSnippet,
					attributes,
					colorClasses,
					sourceHash,
					...(textIsInSnippet ? {} : { textResolved: false }),
				}] as const
			}
		} catch {
			// Fall through to return entry as-is
		}

		return [id, entry] as const
	})

	const results = await Promise.all(entryPromises)
	for (const [id, entry] of results) {
		enhanced[id] = entry
	}
	// Tag entries whose text comes from collection data with that entry and any reference: on an
	// entry's page, from collections its collection references; elsewhere, only when the match is its own source.
	if (collectionDefinitions && Object.keys(collectionDefinitions).length > 0) {
		await buildCollectionTextIndex(collectionDefinitions)

		for (const [id, entry] of Object.entries(enhanced)) {
			const text = entry.text?.trim()
			if (!text || entry.referenceCollection || entry.fieldAddress || entry.propAddress) continue

			let source: SourceLocation | undefined
			if (entry.collectionName) {
				const owner = entry.collectionName
				const referenced = new Set([...referenceIndex].filter(([, owners]) => owners.some(o => o.collection === owner)).map(([name]) => name))
				source = referenced.size > 0 ? lookupCollectionText(text, referenceIndex, referenced) : undefined
			} else {
				source = lookupCollectionText(text, referenceIndex, await readableCollections())
				if (source && (!entry.sourcePath || source.file !== toProjectRelativePath(entry.sourcePath))) source = undefined
			}
			if (!source?.collectionName) continue

			const owners = referenceIndex.get(source.collectionName)
			// On an entry's page, the reference is a field of that entry's collection.
			const referencedBy = entry.collectionName ? owners?.filter(owner => owner.collection === entry.collectionName) : owners
			enhanced[id] = {
				...entry,
				collectionName: entry.collectionName ?? source.collectionName,
				collectionSlug: entry.collectionSlug ?? source.collectionSlug,
				...(referencedBy?.length ? { referenceCollection: source.collectionName, referencedBy } : {}),
			}
		}
	}

	return enhanced
}

// ============================================================================
// Collection Source Helpers
// ============================================================================

/** The one entry of a readable collection holding an image URL, or the original of an Astro image URL. */
function lookupCollectionImage(
	src: string,
	referenceIndex: CollectionReferenceIndex,
	readable: ReadonlySet<string>,
): SourceLocation | undefined {
	const decoded = extractAstroImageOriginalUrl(src)
	return lookupCollectionText(src, referenceIndex, readable) ?? (decoded ? lookupCollectionText(decoded, referenceIndex, readable) : undefined)
}

/** Build a ManifestEntry from a collection frontmatter match */
function applyCollectionSource(
	entry: ManifestEntry,
	mdSource: SourceLocation,
	referenceIndex?: Map<string, Array<{ collection: string; fieldName: string; isArray?: boolean }>>,
	extra?: Partial<ManifestEntry>,
): ManifestEntry {
	const sourceHash = generateSourceHash(mdSource.snippet ?? '')
	const referencedBy = mdSource.collectionName
		? referenceIndex?.get(mdSource.collectionName)
		: undefined
	return {
		...entry,
		sourcePath: mdSource.file,
		sourceLine: mdSource.line,
		sourceSnippet: mdSource.snippet,
		variableName: mdSource.variableName,
		collectionName: mdSource.collectionName,
		collectionSlug: mdSource.collectionSlug,
		sourceHash,
		...(referencedBy && referencedBy.length > 0 && {
			referenceCollection: mdSource.collectionName,
			referencedBy,
		}),
		...extra,
	}
}

// ============================================================================
// Collection Image Resolution
// ============================================================================

/**
 * Resolve a collection image entry directly from the data file.
 * Uses the collection definition's image fields to find the source location
 * without relying on URL matching (which fails when Astro hashes filenames).
 *
 * For entries with a single image field, the resolution is unambiguous.
 * For multiple image fields, tries to match by value (exact or suffix).
 */
async function resolveCollectionImageField(
	entry: ManifestEntry,
	collectionDefinitions: Record<string, CollectionDefinition>,
	referenceIndex?: Map<string, Array<{ collection: string; fieldName: string; isArray?: boolean }>>,
): Promise<ManifestEntry | undefined> {
	const colDef = collectionDefinitions[entry.collectionName!]
	if (!colDef) return undefined

	const imageFields = colDef.fields.filter((f) => f.type === 'image')
	if (imageFields.length === 0) return undefined

	// Single image field — unambiguous
	if (imageFields.length === 1) {
		const fieldName = imageFields[0]!.name
		const fieldResult = await findFieldInCollectionEntry(
			fieldName,
			entry.collectionName!,
			entry.collectionSlug!,
			collectionDefinitions,
		)
		if (fieldResult) {
			return applyCollectionSource(entry, fieldResult, referenceIndex, { collectionFieldName: fieldName })
		}
		return undefined
	}

	// Multiple image fields — fetch all in one YAML parse, then match by value
	const imgSrc = entry.imageMetadata!.src
	const allResults = await findFieldsInCollectionEntry(
		new Set(imageFields.map(f => f.name)),
		entry.collectionName!,
		entry.collectionSlug!,
		collectionDefinitions,
	)

	let firstField: { name: string; result: SourceLocation } | undefined
	for (const field of imageFields) {
		const fieldResult = allResults.get(field.name)
		if (!fieldResult?.snippet) continue

		firstField ??= { name: field.name, result: fieldResult }

		try {
			const cleaned = fieldResult.snippet.replace(/,\s*$/, '')
			const parsed = parseYaml(cleaned)
			if (parsed && typeof parsed === 'object') {
				const value = (parsed as Record<string, unknown>)[field.name]
				if (typeof value === 'string' && (value === imgSrc || imgSrc.includes(value) || value.includes(imgSrc))) {
					return applyCollectionSource(entry, fieldResult, referenceIndex, { collectionFieldName: field.name })
				}
			}
		} catch {
			// Not valid YAML/JSON
		}
	}

	// No value match — fall back to first resolved image field
	if (firstField) {
		return applyCollectionSource(entry, firstField.result, referenceIndex, { collectionFieldName: firstField.name })
	}

	return undefined
}

// ============================================================================
// Collection Text Resolution
// ============================================================================

/**
 * Resolve a collection text entry directly from the data file.
 * Two strategies, tried in order:
 *
 * 1. **Source-map** — read the template expression (e.g., {post.data.title}),
 *    extract the field name, look it up by name in the data file.
 * 2. **Value match** — iterate over collection fields and compare rendered
 *    text against field values. Handles static/hardcoded text that exists
 *    in both the template and a collection data file.
 */
async function resolveCollectionTextField(
	entry: ManifestEntry,
	collectionDefinitions: Record<string, CollectionDefinition>,
	referenceIndex?: Map<string, Array<{ collection: string; fieldName: string; isArray?: boolean }>>,
): Promise<ManifestEntry | undefined> {
	const colDef = collectionDefinitions[entry.collectionName!]
	if (!colDef) return undefined

	// Try template expression as source map (e.g., {post.data.title} → "title")
	const fieldNames = await extractDataFieldNames(entry)
	if (fieldNames.size === 1) {
		const fieldResult = await findFieldInCollectionEntry(
			fieldNames.values().next().value!,
			entry.collectionName!,
			entry.collectionSlug!,
			collectionDefinitions,
		)
		if (fieldResult) {
			return applyCollectionSource(entry, fieldResult, referenceIndex, { allowStyling: false })
		}
	} else if (fieldNames.size > 1) {
		const result = await matchFieldByValue(entry, fieldNames, collectionDefinitions, referenceIndex)
		if (result) return result
	}

	// Fallback: match rendered text against all non-image field values
	const allFieldNames = new Set(colDef.fields.filter(f => f.type !== 'image').map(f => f.name))
	if (allFieldNames.size > 0) {
		return matchFieldByValue(entry, allFieldNames, collectionDefinitions, referenceIndex)
	}

	return undefined
}

/**
 * Extract .data.fieldName references from the template expression at the entry's source location.
 * Returns an empty set if the entry lacks source info or the template has no data field expressions.
 */
async function extractDataFieldNames(entry: ManifestEntry): Promise<Set<string>> {
	const fieldNames = new Set<string>()
	if (!entry.sourcePath || !entry.sourceLine || !entry.tag) return fieldNames

	const cached = await getCachedParsedFile(resolveSourcePath(entry.sourcePath))
	if (!cached) return fieldNames

	const snippet = extractCompleteTagSnippet(cached.lines, entry.sourceLine - 1, entry.tag)
	if (!snippet) return fieldNames

	let match: RegExpExecArray | null
	const pattern = /\.data\.(\w+)/g
	while ((match = pattern.exec(snippet)) !== null) {
		fieldNames.add(match[1]!)
	}
	return fieldNames
}

/** Match entry text against collection field values to find the source field. */
async function matchFieldByValue(
	entry: ManifestEntry,
	fieldNames: Set<string>,
	collectionDefinitions: Record<string, CollectionDefinition>,
	referenceIndex?: Map<string, Array<{ collection: string; fieldName: string; isArray?: boolean }>>,
): Promise<ManifestEntry | undefined> {
	const normalizedText = normalizeText(entry.text!)
	const fieldResults = await findFieldsInCollectionEntry(
		fieldNames,
		entry.collectionName!,
		entry.collectionSlug!,
		collectionDefinitions,
	)

	for (const [fieldName, fieldResult] of fieldResults) {
		if (!fieldResult.snippet) continue

		try {
			const cleaned = fieldResult.snippet.replace(/,\s*$/, '')
			const parsed = parseYaml(cleaned)
			if (parsed && typeof parsed === 'object') {
				const value = (parsed as Record<string, unknown>)[fieldName]
				if (typeof value === 'string' && normalizeText(value) === normalizedText) {
					return applyCollectionSource(entry, fieldResult, referenceIndex, { allowStyling: false })
				}
			}
		} catch {
			// Not valid YAML/JSON
		}
	}
	return undefined
}

// ============================================================================
// Image Expression Resolution
// ============================================================================

/**
 * Resolve a dynamic image expression (e.g., src={article.image}) to its data source.
 * Mirrors the text expression resolution flow: tries variable definitions, cross-file
 * prop tracking, and collection frontmatter search.
 */
async function resolveImageExpression(
	entry: ManifestEntry,
	nearbyImg: ImageMatch,
	cached: CachedParsedFile,
	filePath: string,
	collectionDefinitions: Record<string, CollectionDefinition> | undefined,
	referenceIndex: CollectionReferenceIndex,
	readableCollections: () => Promise<ReadonlySet<string>>,
	templates: readonly string[] | undefined,
): Promise<ManifestEntry | undefined> {
	const imgSrc = entry.imageMetadata?.src
	if (!imgSrc) return undefined

	// Steps 1 and 2: follow the expressions to a variable, an import or the parent that passes the prop
	const search = await textSearch(imgSrc, templates)
	const imageSource = nearbyImg.expression ?? ''
	const expressions = expressionsIn(imageSource)
	const traced = await followExpressions(filePath, expressions, search)
	// An image without an expression has its address in the element.
	const places = traced.size > 0 || expressions.length === 0 ? traced : equalValues(filePath, cached, expressions, search.holds)
	const place = places.only
	if (place) {
		const snippet = place.snippet ?? imgSrc
		return {
			...entry,
			sourcePath: entry.sourcePath && place.file === toProjectRelativePath(entry.sourcePath) ? entry.sourcePath : place.file,
			sourceLine: place.line,
			sourceSnippet: snippet,
			variableName: place.variableName,
			sourceHash: generateSourceHash(snippet),
		}
	}
	if (places.size > 0) return withoutSource(entry)

	// Step 3: Collection data — handles {article.data.image} patterns, also over a sorted or filtered
	// list, where the image URL lives in the frontmatter of one entry of a collection the page reads
	const collectionResult = lookupCollectionImage(imgSrc, referenceIndex, await readableCollections())
	if (collectionResult) {
		return applyCollectionSource(entry, collectionResult, referenceIndex)
	}

	// Step 4: Field-name-based lookup — handles Astro-optimized images where the rendered URL
	// is a hashed filename (e.g., /assets/02ea4e4b132e.webp) that can't be matched by value.
	// Extract the field name from the expression (e.g., {article.data.image} → "image")
	// and look it up directly in the known collection entry's data file.
	if (entry.collectionName && entry.collectionSlug && collectionDefinitions) {
		const exprFieldPattern = /\{[\w]+(?:\.data)?\.(\w+)\}/
		const fieldMatch = imageSource.match(exprFieldPattern)
		if (fieldMatch?.[1]) {
			const fieldResult = await findFieldInCollectionEntry(
				fieldMatch[1],
				entry.collectionName,
				entry.collectionSlug,
				collectionDefinitions,
			)
			if (fieldResult) {
				return applyCollectionSource(entry, fieldResult, referenceIndex)
			}
		}
	}

	return undefined
}

/**
 * Per-call index over collection entries with at least one `astroImage` field.
 * Built once per `enhanceEntries` invocation so each manifest entry's lookup is O(1)
 * for flat entries and O(hugoEntries) for hugo-style.
 */
export interface AstroImageCollectionIndex {
	/** Flat-md entries grouped by their parent directory (lookup by `path.dirname(href)`). */
	flatByDir: Map<string, Array<{ slug: string; coll: string }>>
	/** Hugo-style entries — image lives under entry directory, identified by prefix match. */
	hugoEntries: Array<{ dir: string; slug: string; coll: string }>
}

export function buildAstroImageCollectionIndex(
	collectionDefinitions: Record<string, CollectionDefinition>,
): AstroImageCollectionIndex {
	const flatByDir = new Map<string, Array<{ slug: string; coll: string }>>()
	const hugoEntries: Array<{ dir: string; slug: string; coll: string }> = []
	for (const def of Object.values(collectionDefinitions)) {
		if (!def.entries || !def.fields.some(f => f.astroImage)) continue
		for (const entry of def.entries) {
			const entryAbs = resolveSourcePath(entry.sourcePath)
			const entryDir = path.dirname(entryAbs)
			if (isHugoStyleEntry(entryAbs)) {
				hugoEntries.push({ dir: entryDir, slug: entry.slug, coll: def.name })
			} else {
				let list = flatByDir.get(entryDir)
				if (!list) {
					list = []
					flatByDir.set(entryDir, list)
				}
				list.push({ slug: entry.slug, coll: def.name })
			}
		}
	}
	return { flatByDir, hugoEntries }
}

/**
 * Match an Astro dev image URL (`/_image?href=/@fs/...`) to a collection entry by
 * locating the `href` source path under that entry's directory. Used when an
 * `<Image>` is rendered outside `<Content />` and so doesn't inherit collection
 * info from the markdown wrapper.
 */
export function inferCollectionFromAstroImageUrl(
	src: string,
	index: AstroImageCollectionIndex,
): { collectionName: string; collectionSlug: string } | undefined {
	const href = extractAstroImageOriginalUrl(src)
	if (!href) return undefined

	// `/@fs/<absolute-path>` → strip the prefix to get the real filesystem path.
	let absHref = href
	if (absHref.startsWith('/@fs/')) absHref = absHref.slice('/@fs'.length)
	try {
		absHref = decodeURIComponent(absHref)
	} catch {
		// Already decoded
	}

	const flatList = index.flatByDir.get(path.dirname(absHref))
	if (flatList) {
		const hrefBase = path.basename(absHref)
		for (const { slug, coll } of flatList) {
			if (hrefBase.startsWith(`${slug}-`)) return { collectionName: coll, collectionSlug: slug }
		}
	}
	for (const { dir, slug, coll } of index.hugoEntries) {
		if (absHref.startsWith(dir + path.sep)) return { collectionName: coll, collectionSlug: slug }
	}
	return undefined
}

/**
 * Extract the original image path from a dev-mode optimized image URL.
 * Recognizes:
 * - Astro's `<Image>`: `/_image?href=%2Fpath.jpg&w=...` → `href` param
 * - astro-imagetools / vite-imagetools: `/@image/<hash>.<ext>?f=<abs-path>&...` → `f` param
 */
export function extractAstroImageOriginalUrl(src: string): string | undefined {
	try {
		const url = new URL(src, 'http://localhost')
		if (url.pathname === '/_image' || url.pathname.startsWith('/_image/')) {
			const href = url.searchParams.get('href')
			if (href) return href
		}
		if (url.pathname.startsWith('/@image/')) {
			const f = url.searchParams.get('f')
			if (f) return f
		}
	} catch {
		// Not a valid URL
	}
	return undefined
}
