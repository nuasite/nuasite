import path from 'node:path'

import { getProjectRoot } from '../config.ts'
import { projectFiles } from '../project/context.ts'
import { getCachedParsedFile } from './ast-parser.ts'
import { isSearchIndexInitialized } from './cache.ts'
import { filesBehind } from './collection-reach.ts'
import { elementPlaces, expressionPlaces, passedLiteralPlaces, propPlaces, textSearch } from './cross-file-tracker.ts'
import { findElementWithText } from './element-finder.ts'
import { findInTextIndex, textIndexHolds } from './search-index.ts'
import { definitionSnippet, extractCompleteTagSnippet, extractOpeningTagSnippet } from './snippet-utils.ts'
import { astroFilesUnder, preferringFiles, projectRelativeSource, projectTemplatesAmong } from './source-files.ts'
import type { SourceLocation } from './types.ts'

// ============================================================================
// Main Source Location Finding
// ============================================================================

/**
 * Find source file and line number for text content.
 * Uses pre-built search index for fast lookups.
 *
 * `pageFiles` disambiguates when the same text appears on multiple pages —
 * the lookup prefers index entries whose file is one of the candidates.
 *
 * With `within` (the files the page is built from, root-relative) only those are searched, and text
 * more than one place in them holds has no location: see `findInTextIndex`.
 */
export async function findSourceLocation(
	textContent: string,
	tag: string,
	pageFiles?: readonly string[],
	renderedFiles?: readonly string[],
	within?: ReadonlySet<string>,
): Promise<SourceLocation | undefined> {
	// Use index if available (much faster)
	if (isSearchIndexInitialized()) {
		const indexHit = findInTextIndex(textContent, tag, pageFiles, renderedFiles, within)
		if (indexHit) return indexHit
		// Several places hold it: the search below would take the first one of a file.
		if (within && textIndexHolds(textContent, within)) return undefined
		// Fall through to slow search on miss — covers cases the per-file
		// indexer can't pre-emit, like a child component's `.map()` over a
		// prop array whose source values live in the parent file.
	}

	if (within) return onlySourceIn(projectTemplatesAmong([...within]), textContent, tag)

	// Files the page is rendered from are searched first, then components, pages and layouts.
	const srcDir = path.join(getProjectRoot(), 'src')
	const searchDirs = [path.join(srcDir, 'components'), path.join(srcDir, 'pages'), path.join(srcDir, 'layouts')]
	const preferred = [...(pageFiles ?? []), ...(renderedFiles ?? [])]
	for (const filePath of preferringFiles(await astroFilesUnder(searchDirs), preferred)) {
		const result = await searchAstroFile(filePath, textContent, tag)
		if (result) return result
	}

	// If not found directly, try searching for prop values in parent components
	return (await passedLiteralPlaces(await textSearch(textContent))).only
}

/** The one place the `templates` (absolute) hold the text in, as an element or as a prop passed to a component. */
async function onlySourceIn(templates: readonly string[], textContent: string, tag: string): Promise<SourceLocation | undefined> {
	const search = await textSearch(textContent, templates)
	const found = await passedLiteralPlaces(search)
	for (const file of templates) found.addAll(await elementPlaces(file, tag, search))
	return found.only
}

/** Finds the source of a value a page renders, by its text and tag. */
export type PageSourceLookup = (textContent: string, tag: string) => Promise<SourceLocation | undefined>

/**
 * {@link findSourceLocation} for the values one page renders: `pageFiles`, `renderedFiles` and what they
 * import, directly or not. A file outside them is not the source of the page's value, and a value more
 * than one place in them holds has none. Until the search index is built, only the templates among them
 * are read. Whether the index is used is decided once for the page.
 */
export function pageSourceLookup(pageFiles: readonly string[], renderedFiles: readonly string[]): PageSourceLookup {
	const indexed = isSearchIndexInitialized()
	const sources = [...pageFiles, ...renderedFiles].map(projectRelativeSource)
	// A caller that names no file of the page asks about the whole project.
	if (sources.length === 0) return async (textContent, tag) => indexed ? findSourceLocation(textContent, tag) : undefined
	let within: Promise<Set<string>> | undefined
	return async (textContent, tag) => {
		within ??= filesBehind(sources)
		if (indexed) return findSourceLocation(textContent, tag, pageFiles, renderedFiles, await within)
		return onlySourceIn(projectTemplatesAmong([...await within]), textContent, tag)
	}
}

/** The project's templates a page can be rendered from (absolute): those among `pageFiles` and every one they import, directly or not. */
export async function pageTemplates(pageFiles: readonly string[]): Promise<string[]> {
	return projectTemplatesAmong([...await filesBehind(pageFiles.map(projectRelativeSource))])
}

// ============================================================================
// Astro File Search
// ============================================================================

/**
 * Search a single Astro file for matching content using AST parsing.
 * Uses caching for better performance. A prop is followed to its value `within` these files (absolute), or the whole project.
 */
export async function searchAstroFile(
	filePath: string,
	textContent: string,
	tag: string,
	within?: readonly string[],
): Promise<SourceLocation | undefined> {
	try {
		// Use cached parsed file
		const cached = await getCachedParsedFile(filePath)
		if (!cached) return undefined

		const { lines, ast, variableDefinitions, propAliases, imports } = cached

		// Find matching element in template AST
		const { bestMatch, propCandidates, importCandidates } = findElementWithText(
			ast,
			tag,
			textContent,
			variableDefinitions,
			propAliases,
			imports,
		)

		// First, check if we have a direct match (local variable or static content)
		if (bestMatch && !bestMatch.usesProp && !bestMatch.usesImport) {
			// Determine the editable line (definition for variables, usage for static)
			const editableLine = bestMatch.type === 'variable' && bestMatch.definitionLine
				? bestMatch.definitionLine
				: bestMatch.line

			// Get the source snippet - complete element for static content, definition line for variables
			let snippet: string
			let openingTagSnippet: string | undefined
			if (bestMatch.type === 'static') {
				// For static content, extract the complete element (including wrapper tags)
				snippet = extractCompleteTagSnippet(lines, editableLine - 1, tag)
				// Also extract just the opening tag for attribute updates
				openingTagSnippet = extractOpeningTagSnippet(lines, editableLine - 1, tag)
			} else {
				// For variables/props, the definition with its indentation — which can
				// run past one line when the value is a `+` chain of literals.
				const definition = variableDefinitions.find(def => def.line === editableLine)
				snippet = definition ? definitionSnippet(lines, definition) : lines[editableLine - 1] || ''
			}

			return {
				file: path.relative(getProjectRoot(), filePath),
				line: editableLine,
				snippet,
				openingTagSnippet,
				type: bestMatch.type,
				variableName: bestMatch.variableName,
				definitionLine: bestMatch.type === 'variable' ? bestMatch.definitionLine : undefined,
			}
		}

		// Try all prop candidates - verify each one to find the correct match
		// (handles multiple same-tag elements with different prop values)
		for (const propCandidate of propCandidates) {
			if (propCandidate.propName && propCandidate.expressionPath) {
				const inner = propCandidate.expressionPath.replace(/^\w+/, '')
				const passed = (await propPlaces(filePath, propCandidate.propName, inner, await textSearch(textContent, within))).only
				if (passed) return passed
			}
		}

		// Try all import candidates - verify each one to find the correct match
		// (handles multiple same-tag elements with different imported values)
		for (const importCandidate of importCandidates) {
			if (importCandidate.importInfo && importCandidate.expressionPath) {
				const imported = (await expressionPlaces(filePath, importCandidate.expressionPath, await textSearch(textContent, within))).only
				if (imported) return imported
			}
		}
	} catch {
		// Error reading/parsing file
	}

	return undefined
}
