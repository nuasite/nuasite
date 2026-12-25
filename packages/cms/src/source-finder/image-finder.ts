import type { ComponentNode, ElementNode, Node as AstroNode } from '@astrojs/compiler/types'
import path from 'node:path'

import { getProjectRoot } from '../config.ts'
import { projectFiles } from '../project/context.ts'
import { getCachedParsedFile } from './ast-parser.ts'
import { isSearchIndexInitialized } from './cache.ts'
import { findInImageIndex, findOnlyImage, type ImageAnnotation, type OnlyImage } from './search-index.ts'
import { extractImageSnippet } from './snippet-utils.ts'
import type { ImageMatch, ImagesNearLine, SourceLocation } from './types.ts'

// ============================================================================
// Image Element Finding
// ============================================================================

/**
 * Walk the Astro AST to find img elements or Image component usages with specific src
 */
export function findImageElement(
	ast: AstroNode,
	imageSrc: string,
	lines: string[],
): ImageMatch | null {
	function visit(node: AstroNode): ImageMatch | null {
		// Check <img> elements
		if (node.type === 'element') {
			const elemNode = node as ElementNode
			if (elemNode.name.toLowerCase() === 'img') {
				for (const attr of elemNode.attributes) {
					if (attr.type === 'attribute' && attr.name === 'src' && attr.value === imageSrc) {
						const srcLine = attr.position?.start.line ?? elemNode.position?.start.line ?? 0
						const snippet = extractImageSnippet(lines, srcLine - 1)
						return {
							line: srcLine,
							src: imageSrc,
							snippet,
						}
					}
				}
			}
		}

		// Check component nodes with src attributes (e.g., <Image src="..." />)
		if (node.type === 'component') {
			const compNode = node as ComponentNode
			for (const attr of compNode.attributes) {
				if (attr.type === 'attribute' && attr.name === 'src' && attr.value === imageSrc) {
					const srcLine = attr.position?.start.line ?? compNode.position?.start.line ?? 0
					const snippet = extractImageSnippet(lines, srcLine - 1)
					return {
						line: srcLine,
						src: imageSrc,
						snippet,
					}
				}
			}
		}

		// Recursively visit children
		if ('children' in node && Array.isArray(node.children)) {
			for (const child of node.children) {
				const result = visit(child)
				if (result) return result
			}
		}

		return null
	}

	return visit(ast)
}

/** The source of an element's image when it is not a plain string: that of its `src`, or of a spread that can hold or replace one. */
function imageExpression({ attributes }: ElementNode | ComponentNode): string | undefined {
	const src = attributes.find(({ name, kind }) => name === 'src' && kind !== 'spread')
	const spread = attributes.slice(src ? attributes.indexOf(src) + 1 : 0).filter(({ kind }) => kind === 'spread').at(-1)
	if (spread) return `{...${spread.name}}`
	if (!src) return undefined
	if (src.kind === 'quoted' || src.kind === 'empty') return undefined
	if (src.kind === 'shorthand') return '{src}'
	return src.kind === 'template-literal' ? `{\`${src.value}\`}` : `{${src.value}}`
}

/**
 * Walk the Astro AST to find the img elements an element annotated with a source line can be: those on
 * that line, or else all of the file. With several, which one it is cannot be told.
 */
export function findImagesNearLine(ast: AstroNode, expectedLine: number, lines: string[]): ImagesNearLine {
	const onLine: ImageMatch[] = []
	const all: ImageMatch[] = []
	let isPassedOn = false

	function visit(node: AstroNode): void {
		if (node.type === 'component') isPassedOn ||= imageExpression(node) !== undefined
		if (node.type === 'element' && node.name.toLowerCase() === 'img') {
			const expression = imageExpression(node)
			const srcAttr = node.attributes.find(({ name, kind }) => name === 'src' && kind !== 'spread')
			if (srcAttr || expression) {
				const imgLine = srcAttr?.position?.start.line ?? node.position?.start.line ?? 0
				const match = { line: imgLine, src: srcAttr?.value ?? '', snippet: extractImageSnippet(lines, imgLine - 1), expression }
				all.push(match)
				const from = node.position?.start.line ?? imgLine
				if (expectedLine >= from && expectedLine <= Math.max(imgLine, node.position?.end?.line ?? imgLine)) onLine.push(match)
			}
		}

		if ('children' in node && Array.isArray(node.children)) {
			for (const child of node.children) {
				visit(child)
			}
		}
	}

	visit(ast)

	const isOnLine = onLine.length > 0
	return { images: isOnLine ? onLine : all, isOnLine, isMaybePassed: !isOnLine && isPassedOn }
}

// ============================================================================
// Image Source Location Finding
// ============================================================================

/**
 * Parse URLs from a srcset attribute string.
 * srcset format: "url1 480w, url2 768w, ..."
 */
function parseSrcsetUrls(srcSet: string): string[] {
	return srcSet
		.split(',')
		.map(entry => entry.trim().split(/\s+/)[0])
		.filter((url): url is string => !!url && url.length > 0)
}

/** The certain place of a page's image by its src, or by a URL of its srcset when no file holds the src. See {@link findOnlyImage}. */
export function findOnlyImageSource(
	imageSrc: string,
	imageSrcSet: string | undefined,
	annotation: ImageAnnotation,
	readableEntryFiles: ReadonlySet<string>,
	within: ReadonlySet<string>,
): OnlyImage {
	for (const url of [imageSrc, ...parseSrcsetUrls(imageSrcSet ?? '')]) {
		const found = findOnlyImage(url, annotation, readableEntryFiles, within)
		if (found.held) return found
	}
	return { held: false }
}

/**
 * Find source file and line number for an image by its src attribute.
 * Also checks srcset URLs as fallback when src doesn't match (e.g., when src
 * is a local upload path but srcset contains CDN-transformed original URLs).
 * Uses pre-built search index for fast lookups.
 *
 * `pageFiles` disambiguates the same image URL across pages.
 * `preferredLocation` disambiguates the same image URL within one page —
 * pass the manifest entry's Astro attribution and the lookup will return the
 * matching per-occurrence index entry when one exists.
 * `readableEntryFiles` are the collection entries the page may show.
 */
export async function findImageSourceLocation(
	imageSrc: string,
	imageSrcSet: string | undefined,
	pageFiles: readonly string[] | undefined,
	preferredLocation: { file?: string; line?: number; srcOccurrence?: number } | undefined,
	readableEntryFiles: ReadonlySet<string>,
): Promise<SourceLocation | undefined> {
	// Use index if available (much faster)
	if (isSearchIndexInitialized()) {
		const result = findInImageIndex(imageSrc, pageFiles, preferredLocation, readableEntryFiles)
		if (result) return result

		// Fallback: try URLs extracted from srcset
		if (imageSrcSet) {
			const srcsetUrls = parseSrcsetUrls(imageSrcSet)
			for (const url of srcsetUrls) {
				const srcsetResult = findInImageIndex(url, pageFiles, preferredLocation, readableEntryFiles)
				if (srcsetResult) return srcsetResult
			}
		}

		return undefined
	}

	// Fallback to slow search if index not initialized
	const srcDir = path.join(getProjectRoot(), 'src')

	try {
		const searchDirs = [
			path.join(srcDir, 'pages'),
			path.join(srcDir, 'components'),
			path.join(srcDir, 'layouts'),
		]

		for (const dir of searchDirs) {
			try {
				const result = await searchDirectoryForImage(dir, imageSrc)
				if (result) {
					return result
				}
			} catch {
				// Directory doesn't exist, continue
			}
		}
	} catch {
		// Search failed
	}

	return undefined
}

// ============================================================================
// Directory Search for Images
// ============================================================================

/**
 * Recursively search directory for image with matching src
 */
export async function searchDirectoryForImage(
	dir: string,
	imageSrc: string,
): Promise<SourceLocation | undefined> {
	try {
		const entries = await projectFiles().readdir(dir)

		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name)

			if (entry.isDirectory()) {
				const result = await searchDirectoryForImage(fullPath, imageSrc)
				if (result) return result
			} else if (entry.isFile() && (entry.name.endsWith('.astro') || entry.name.endsWith('.tsx') || entry.name.endsWith('.jsx'))) {
				const result = await searchFileForImage(fullPath, imageSrc)
				if (result) return result
			}
		}
	} catch {
		// Error reading directory
	}

	return undefined
}

/**
 * Search a single file for an image with matching src.
 * Uses caching for better performance.
 */
async function searchFileForImage(
	filePath: string,
	imageSrc: string,
): Promise<SourceLocation | undefined> {
	try {
		// Use cached parsed file
		const cached = await getCachedParsedFile(filePath)
		if (!cached) return undefined

		const { lines, ast } = cached

		// Use AST parsing for Astro files
		if (filePath.endsWith('.astro')) {
			const imageMatch = findImageElement(ast, imageSrc, lines)

			if (imageMatch) {
				return {
					file: path.relative(getProjectRoot(), filePath),
					line: imageMatch.line,
					snippet: imageMatch.snippet,
					type: 'static',
				}
			}
		}

		// Regex fallback for TSX/JSX files or if AST parsing failed
		const srcPatterns = [
			`src="${imageSrc}"`,
			`src='${imageSrc}'`,
		]

		for (let i = 0; i < lines.length; i++) {
			const line = lines[i]
			if (!line) continue

			for (const pattern of srcPatterns) {
				if (line.includes(pattern)) {
					// Found the image, extract the full <img> tag as snippet
					const snippet = extractImageSnippet(lines, i)

					return {
						file: path.relative(getProjectRoot(), filePath),
						line: i + 1,
						snippet,
						type: 'static',
					}
				}
			}
		}
	} catch {
		// Error reading file
	}

	return undefined
}
