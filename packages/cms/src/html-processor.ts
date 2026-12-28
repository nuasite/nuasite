import { type EditingMode, parseFieldAddress, parsePropAddress } from '@nuasite/cms-types'
import { type HTMLElement as ParsedHTMLElement, parse } from 'node-html-parser'
import path from 'node:path'
import { getProjectRoot } from './config.ts'
import { decodeEntities } from './handlers/element-span.ts'
import { scannedCollection } from './handlers/field-ops.ts'
import { markedTagPlace } from './handlers/marked-tag.ts'
import {
	findTemplateLists,
	type LocatedTemplateList,
	locateTemplateList,
	splitReasonOf,
	templateListKey,
	templateListText,
} from './handlers/template-list.ts'
import { LIST_ITEM_ATTRIBUTE, LIST_LINK_ATTRIBUTE, SPLIT_LIST_ATTRIBUTE, type SplitListReason } from './list-item.ts'
import { OWN_TEXT_ATTRIBUTE } from './own-text.ts'
import { RENDER_HASH_ATTRIBUTE } from './page-revision.ts'
import { projectFiles } from './project/context.ts'
import { processSeoFromHtml } from './seo-processor.ts'
import { getCachedParsedFile } from './source-finder/ast-parser.ts'
import type { MarkdownRegionLookup } from './source-finder/markdown-region.ts'
import { projectRelativeSource } from './source-finder/source-files.ts'
import { pageTemplates } from './source-finder/source-lookup.ts'
import type { CollectionInfo } from './source-finder/types.ts'

import { extractBackgroundImageClasses, extractColorClasses, extractTextStyleClasses } from './tailwind-colors.ts'
import type {
	Attribute,
	BackgroundImageMetadata,
	CollectionDefinition,
	ComponentInstance,
	ImageMetadata,
	ManifestEntry,
	PageSeoData,
	SeoOptions,
} from './types.ts'
import { generateSourceHash, generateStableId, resolveSourcePath } from './utils.ts'

/** Type for parsed HTML element nodes from node-html-parser */
type HTMLNode = ParsedHTMLElement

/** The text an element shows. The parser leaves the inside of `<pre>` as one piece of text, its tags included. */
function shownText(node: HTMLNode): string {
	if (node.tagName === 'PRE') return decodeEntities(node.innerHTML.replace(/<[^>]*>/g, ''))
	return node.childNodes.map(child => child.nodeType === 1 ? shownText(child as HTMLNode) : child.nodeType === 3 ? child.text : '').join('')
}

/** Check whether any ancestor of `node` (inclusive) has `data-astro-source-file`. */
function hasAncestorSourceFile(node: HTMLNode): boolean {
	let current: HTMLNode | null = node
	while (current) {
		if (current.getAttribute?.('data-astro-source-file')) return true
		current = current.parentNode as HTMLNode | null
	}
	return false
}

/**
 * The source file and line `node` is annotated with. A node without an annotation of its own (from a framework
 * component or `set:html`) gets the file of the nearest annotated element around it, and no line: that
 * element's template is not known to write it. The same goes for a package's component, like `<Image>`: what
 * it shows is written where the project uses it.
 */
function imageAnnotation(node: HTMLNode): { sourceFile?: string; sourceLine?: number } {
	let current: HTMLNode | null = node
	while (current) {
		const sourceFile = current.getAttribute?.('data-astro-source-file')
		if (sourceFile) {
			const isOwn = current === node && !sourceFile.includes('/node_modules/')
			const line = isOwn && (node.getAttribute('data-astro-source-loc') || node.getAttribute('data-astro-source-line'))
			const sourceLine = line ? parseInt(line, 10) : Number.NaN
			return { sourceFile, sourceLine: Number.isNaN(sourceLine) ? undefined : sourceLine }
		}
		current = current.parentNode as HTMLNode | null
	}
	return {}
}

/**
 * Inline text styling elements that should NOT be marked with CMS IDs.
 * These elements are text formatting and should be part of their parent's content.
 * They will be preserved as HTML when editing the parent element.
 */
export const INLINE_STYLE_TAGS = [
	'strong',
	'b',
	'em',
	'i',
	'u',
	's',
	'strike',
	'del',
	'ins',
	'mark',
	'small',
	'sub',
	'sup',
	'abbr',
	'cite',
	'code',
	'kbd',
	'samp',
	'var',
	'time',
	'dfn',
	'q',
] as const

export interface ProcessHtmlOptions {
	attributeName: string
	includeTags: string[] | null
	excludeTags: string[]
	includeEmptyText: boolean
	generateManifest: boolean
	markComponents?: boolean
	componentDirs?: string[]
	excludeComponentDirs?: string[]
	markStyledSpans?: boolean
	/** When true, only mark elements that have source file attributes (from Astro templates) */
	skipMarkdownContent?: boolean
	/**
	 * When true, skip marking inline text styling elements (strong, b, em, i, etc.).
	 * These elements will be preserved as part of their parent's HTML content.
	 * Defaults to true.
	 */
	skipInlineStyleTags?: boolean
	/** Collection info for marking the wrapper element containing markdown content */
	collectionInfo?: {
		name: string
		slug: string
		/** First line of the markdown body (used to find wrapper element in build mode) */
		bodyFirstLine?: string
		/** Full markdown body text (used for robust wrapper detection in build mode) */
		bodyText?: string
		/** Path to the markdown file (e.g., 'src/content/blog/my-post.md') */
		contentPath?: string
	}
	/** Finds the entry whose body an element shows, for a page that is not the entry's own (no `collectionInfo`). */
	findMarkdownRegion?: MarkdownRegionLookup
	/** SEO tracking options */
	seo?: SeoOptions
	/** The page's own source file candidates, root-relative: the head's values are looked up in them first. */
	pageFiles?: readonly string[]
	/** Collection definitions for resolving frontmatter text on listing pages */
	collectionDefinitions?: Record<string, CollectionDefinition>
	/** Which elements are offered for editing (see {@link EditingMode}); defaults to `'auto'`. */
	editing?: EditingMode
	/**
	 * Offer a list its `.astro` template spells out (text, inline formatting and links) as one element
	 * instead of one per item. Reads the template, so it is for the dev server; defaults to false.
	 */
	plainLists?: boolean
	/**
	 * Put what tells this render from others on the components' elements and instances. IDs start over
	 * with each render, so a write needs it to know that a page still open means this one.
	 */
	markRender?: boolean
}

export interface ProcessHtmlResult {
	html: string
	entries: Record<string, ManifestEntry>
	components: Record<string, ComponentInstance>
	/** ID of the element wrapping collection markdown content */
	collectionWrapperId?: string
	/** Extracted SEO data from the page */
	seo?: PageSeoData
	/** Collection definitions passed through for deferred enhancement */
	collectionDefinitions?: Record<string, CollectionDefinition>
}

/**
 * Tailwind text styling class patterns that indicate a styled span.
 * These are classes that only affect text appearance, not layout.
 */

// Known layout-affecting classes that should NOT be considered text styling
const LAYOUT_CLASS_PATTERNS = [
	// Text alignment
	/^text-(left|center|right|justify|start|end)$/,
	// Text wrapping and overflow
	/^text-(wrap|nowrap|balance|pretty|ellipsis|clip)$/,
	// Vertical alignment
	/^align-/,
	// Background attachment, size, repeat, position
	/^bg-(fixed|local|scroll)$/,
	/^bg-(auto|cover|contain)$/,
	/^bg-(repeat|no-repeat|repeat-x|repeat-y|repeat-round|repeat-space)$/,
	/^bg-clip-/,
	/^bg-origin-/,
	/^bg-(top|bottom|left|right|center)$/,
	/^bg-(top|bottom)-(left|right)$/,
]

const TEXT_STYLE_PATTERNS = [
	// Font weight
	/^font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\d+)$/,
	// Font style
	/^(italic|not-italic)$/,
	// Text decoration
	/^(underline|overline|line-through|no-underline)$/,
	// Text decoration style
	/^decoration-(solid|double|dotted|dashed|wavy)$/,
	// Text decoration color (any color, including custom ones)
	/^decoration-[\w-]+$/,
	// Text decoration thickness
	/^decoration-(auto|from-font|0|1|2|4|8)$/,
	// Text underline offset
	/^underline-offset-/,
	// Text transform
	/^(uppercase|lowercase|capitalize|normal-case)$/,
	// Text color with shade (e.g., text-red-500, text-brand-primary-600, text-custom-purple-500)
	/^text-(?:[a-z]+-)+\d+$/,
	// Text color without shade (e.g., text-white, text-black, text-inherit, text-current, text-transparent)
	/^text-(white|black|inherit|current|transparent)$/,
	// Text custom color without shade (e.g., text-brand-primary, text-sky-blue)
	/^text-[a-z]+-[a-z]+(-[a-z]+)*$/,
	// Text color with arbitrary value (e.g., text-[#ff0000])
	/^text-\[.+\]$/,
	// Background color with shade (e.g., bg-red-500, bg-custom-purple-500)
	/^bg-(?:[a-z]+-)+\d+$/,
	// Background color without shade (e.g., bg-white, bg-black, bg-inherit, bg-current, bg-transparent)
	/^bg-(white|black|inherit|current|transparent)$/,
	// Background custom color without shade (e.g., bg-brand-primary)
	/^bg-[a-z]+-[a-z]+(-[a-z]+)*$/,
	// Background color with arbitrary value (e.g., bg-[#ff0000])
	/^bg-\[.+\]$/,
	// Font size
	/^text-(xs|sm|base|lg|xl|2xl|3xl|4xl|5xl|6xl|7xl|8xl|9xl)$/,
	// Letter spacing
	/^tracking-/,
	// Line height
	/^leading-/,
]

/**
 * Get text content from an HTML node, treating <br> elements as whitespace.
 * This matches the rendered HTML behavior where <br> creates line breaks.
 */
function getTextContent(node: HTMLNode): string {
	const result: string[] = []

	for (const child of node.childNodes) {
		if (child.nodeType === 3) {
			// Text node
			result.push(child.text || '')
		} else if (child.nodeType === 1) {
			// Element node
			const tagName = (child as HTMLNode).tagName?.toLowerCase?.()
			if (tagName === 'br') {
				// Treat <br> as whitespace
				result.push(' ')
			} else if (tagName === 'wbr') {
				// Word break opportunity - no visible content
			} else {
				// Recursively get text from child elements
				result.push(getTextContent(child as HTMLNode))
			}
		}
	}

	return result.join('')
}

/**
 * Check if a class is a text styling class
 */
function isTextStyleClass(className: string): boolean {
	// First check if it's a known layout class
	if (LAYOUT_CLASS_PATTERNS.some(pattern => pattern.test(className))) {
		return false
	}
	// Then check if it matches any text style pattern
	return TEXT_STYLE_PATTERNS.some(pattern => pattern.test(className))
}

/**
 * Check if all classes on an element are text styling classes
 */
function hasOnlyTextStyleClasses(classAttr: string): boolean {
	if (!classAttr || !classAttr.trim()) return false

	const classes = classAttr.split(/\s+/).filter(Boolean)
	if (classes.length === 0) return false

	// All classes must be text styling classes
	return classes.every(isTextStyleClass)
}

/**
 * Whether an element is formatting of the text around it, and so part of that text: a line break, a
 * formatting tag, or a span that is bare or has only text styling classes.
 */
export function isInlineFormatting(tag: string, className: string): boolean {
	if (tag === 'br' || tag === 'wbr') return true
	if (tag === 'span') return !className.trim() || hasOnlyTextStyleClasses(className)
	return INLINE_STYLE_TAGS.some(inline => inline === tag)
}

/** Whether an element has text directly in it or in formatting: it is then edited as one text. */
function hasOwnText(node: HTMLNode): boolean {
	return node.childNodes.some(child => {
		if (child.nodeType === 3) return child.text.trim() !== ''
		if (child.nodeType !== 1) return false
		const el = child as HTMLNode
		return isInlineFormatting(el.tagName.toLowerCase(), el.getAttribute('class') ?? '') && hasOwnText(el)
	})
}

/**
 * A list the page shows, when its template spells it out as a plain one (see `handlers/template-list.ts`).
 * `templates` are the files to look for it in when the server does not annotate where elements come from,
 * `null` when it does. There the list is taken only if the page shows it once and one template has it once.
 * A list that is not taken comes back as the reason for it, `null` when it is not one to tell.
 */
async function findTemplateList(
	node: HTMLNode,
	attributeName: string,
	readSource: (file: string) => Promise<string | null>,
	templates: (() => Promise<string[]>) | null,
): Promise<LocatedTemplateList & { file: string; text: string } | SplitListReason | null> {
	const { 'data-astro-source-file': annotatedFile, 'data-astro-source-loc': loc, 'data-astro-source-line': sourceLine } = node.attributes
	const line = parseInt((loc || sourceLine || '').split(':')[0]!, 10)
	if (!templates && (!annotatedFile?.endsWith('.astro') || Number.isNaN(line))) return null

	const items = node.childNodes.filter((child): child is HTMLNode => child.nodeType === 1)
	if (items.length === 0 || items.some(item => item.tagName.toLowerCase() !== 'li')) return null
	// A nested list stays with the item it is in: an editable list inside an editable item would share its typing.
	// The same holds for any element around it with text of its own, however deep in formatting.
	for (let around = node.parentNode as HTMLNode | null; around?.tagName; around = around.parentNode as HTMLNode | null) {
		if (around.tagName.toLowerCase() === 'li') return 'nested'
		if (around.tagName.toLowerCase() === 'a' || hasOwnText(around)) return 'around'
	}

	const inside = node.querySelectorAll('*')
	const tagsInside = inside.filter(el => !items.includes(el)).map(el => ({ tag: el.tagName.toLowerCase(), className: el.getAttribute('class') ?? '' }))
	// Something else already claims it or a part of it (an image, a component, a field address). A component may consist of the list.
	const isClaimed = node.hasAttribute(attributeName) || inside.some(el => el.hasAttribute(attributeName) || el.hasAttribute('data-cms-component-id'))

	const tag = node.tagName.toLowerCase()
	const itemHtml = items.map(item => item.innerHTML)
	const text = templateListText(itemHtml)
	if (!templates) {
		const content = await readSource(annotatedFile!)
		const located = content === null ? 'uncertain' : locateTemplateList(content, line, tag, items, isInlineFormatting)
		if (typeof located === 'string') return located
		return isClaimed ? 'content' : { ...located, file: annotatedFile!, text }
	}
	const seen = splitReasonOf(tagsInside, isInlineFormatting)
	if (seen !== 'uncertain') return seen
	if (isClaimed) return 'content'

	let page: HTMLNode = node
	while (page.parentNode) page = page.parentNode as HTMLNode
	const key = templateListKey(itemHtml)
	const alike = page.querySelectorAll(tag).filter(list =>
		templateListKey(list.childNodes.flatMap(child => child.nodeType === 1 ? [(child as HTMLNode).innerHTML] : [])) === key
	)
	if (alike.length !== 1) return 'uncertain'
	const found = await Promise.all((await templates()).map(async (file) => {
		const content = await readSource(file)
		return content === null ? [] : findTemplateLists(content, tag, items, isInlineFormatting).map(list => ({ ...list, file, text }))
	}))
	const [list, ...others] = found.flat()
	return list && others.length === 0 ? list : 'uncertain'
}

/**
 * Process HTML to inject CMS markers and extract manifest entries
 */
export async function processHtml(
	html: string,
	fileId: string,
	options: ProcessHtmlOptions,
	getNextId: () => string,
	sourcePath?: string,
): Promise<ProcessHtmlResult> {
	const {
		attributeName,
		includeTags,
		excludeTags,
		includeEmptyText,
		generateManifest,
		markComponents = true,
		componentDirs = ['src/components'],
		excludeComponentDirs = ['src/pages', 'src/layouts', 'src/layout'],
		markStyledSpans = true,
		skipMarkdownContent = false,
		skipInlineStyleTags = true,
		collectionInfo,
		findMarkdownRegion,
		seo: seoOptions,
		pageFiles,
		collectionDefinitions,
		editing = 'auto',
		plainLists = false,
		markRender = false,
	} = options

	const root = parse(html, {
		lowerCaseTagName: false,
		comment: true,
		blockTextElements: {
			script: true,
			noscript: true,
			style: true,
			pre: true,
		},
	})

	// Marking strips the annotations, and the head's values are looked up in the files they name.
	const renderedFiles = new Set<string>()
	for (const node of root.querySelectorAll('[data-astro-source-file]')) {
		const file = node.getAttribute('data-astro-source-file')
		if (file) renderedFiles.add(file)
	}

	const entries: Record<string, ManifestEntry> = {}
	const components: Record<string, ComponentInstance> = {}
	const sourceLocationMap = new Map<string, { file: string; line: number }>()
	const markedComponentRoots = new Set<HTMLNode>()
	const markdownRegionPaths = new Map<string, string>()
	let collectionWrapperId: string | undefined
	const componentCountPerParent = new Map<string, Map<string, number>>()

	// Field pass: an element the page marks with a field address is edited through that address,
	// so it is marked before anything else and the passes that find values by matching leave it
	// and everything inside it alone. `'auto'` ignores the attribute, as before it existed.
	const fieldTargets = new Map<string, { address: string; collection: string; entryId: string; path: string }>()
	if (editing !== 'auto') {
		for (const node of root.querySelectorAll('[data-nua-field]')) {
			if (node.getAttribute(attributeName)) continue
			const address = node.getAttribute('data-nua-field') ?? ''
			const parsed = parseFieldAddress(address)
			if (!parsed) continue
			const id = getNextId()
			node.setAttribute(attributeName, id)
			if (node.tagName?.toLowerCase() === 'img') node.setAttribute('data-cms-img', 'true')
			fieldTargets.set(id, { address, collection: parsed.collection, entryId: parsed.id, path: parsed.path })
		}
	}
	// Prop pass: an element that says which prop of its component it shows is edited where the component is given it.
	const propTargets = new Map<string, string>()
	for (const node of root.querySelectorAll('[data-nua-prop]')) {
		const address = node.getAttribute('data-nua-prop') ?? ''
		if (!parsePropAddress(address)) continue
		if (renderedFiles.size > 0) await annotateMarkedTag(node, address, renderedFiles)
		const place = ownTextPlace(node)
		if (place !== undefined) node.setAttribute(OWN_TEXT_ATTRIBUTE, String(place))
		// A prop that was given a field reference is that field or its list, and an image is not a text.
		if (node.getAttribute(attributeName) || node.hasAttribute('data-nua-field') || node.hasAttribute('data-nua-list')) continue
		if (node.tagName.toLowerCase() === 'img') continue
		if (!getTextContent(node).trim()) continue
		const id = getNextId()
		node.setAttribute(attributeName, id)
		propTargets.set(id, address)
	}
	/**
	 * Whether matching should skip a node: `'explicit'` matches nothing, the others nothing inside an
	 * element the passes above marked. An element with a malformed address is matched as usual.
	 */
	const leftToFields = (node: HTMLNode): boolean => {
		if (editing === 'explicit') return true
		if (fieldTargets.size === 0 && propTargets.size === 0) return false
		for (let current: HTMLNode | null = node; current; current = current.parentNode as HTMLNode | null) {
			const id = current.getAttribute?.(attributeName)
			if (id && (fieldTargets.has(id) || propTargets.has(id))) return true
		}
		return false
	}

	// First pass: detect and mark component root elements
	// A component root is detected by data-astro-source-file pointing to a component directory
	if (markComponents) {
		const openInstances = new Map<string, { id: string; parent: unknown; line: number; column: number }>()
		root.querySelectorAll('*').forEach((node) => {
			const sourceFile = node.getAttribute('data-astro-source-file')
			if (!sourceFile) return

			// Check if this element's source is from a component file
			// Exclude pages and layouts first
			const isExcludedFile = excludeComponentDirs.some(dir => {
				const normalizedDir = dir.replace(/^\/+|\/+$/g, '')
				return sourceFile.startsWith(normalizedDir + '/')
					|| sourceFile.startsWith(normalizedDir + '\\')
					|| sourceFile.includes('/' + normalizedDir + '/')
					|| sourceFile.includes('\\' + normalizedDir + '\\')
			})
			if (isExcludedFile) return

			// If componentDirs is specified, also check whitelist
			if (componentDirs.length > 0) {
				const isComponentFile = componentDirs.some(dir => {
					const normalizedDir = dir.replace(/^\/+|\/+$/g, '')
					return sourceFile.startsWith(normalizedDir + '/')
						|| sourceFile.startsWith(normalizedDir + '\\')
						|| sourceFile.includes('/' + normalizedDir + '/')
						|| sourceFile.includes('\\' + normalizedDir + '\\')
				})
				if (!isComponentFile) return
			}

			// Check if any ancestor is already marked as a component root from the same file
			// (we only want to mark the outermost element from each component)
			let parent = node.parentNode as HTMLNode | null
			let ancestorFromSameComponent = false
			while (parent) {
				const parentSource = parent.getAttribute?.('data-astro-source-file')
				if (parentSource === sourceFile) {
					ancestorFromSameComponent = true
					break
				}
				parent = parent.parentNode as HTMLNode | null
			}

			if (ancestorFromSameComponent) return

			// Find the nearest ancestor with a different source file (the parent that invokes this component)
			let invocationSourcePath: string | undefined
			let ancestor = node.parentNode as HTMLNode | null
			while (ancestor) {
				const ancestorSource = ancestor.getAttribute?.('data-astro-source-file')
				if (ancestorSource && ancestorSource !== sourceFile) {
					invocationSourcePath = ancestorSource
					break
				}
				ancestor = ancestor.parentNode as HTMLNode | null
			}

			// Parse source loc - format is "line:col" e.g. "20:21"
			// Support both our custom attribute and Astro's native attribute
			const sourceLocAttr = node.getAttribute('data-astro-source-loc')
				|| node.getAttribute('data-astro-source-line')
				|| '1:0'
			const [sourceLine = 1, sourceColumn = 0] = sourceLocAttr.split(':').map(part => parseInt(part, 10))

			markedComponentRoots.add(node)

			// A template without an element around it renders several roots. They are one instance as long as
			// they stand side by side and go on down the template; one from higher up starts the next instance.
			const open = openInstances.get(sourceFile)
			if (
				open?.parent === node.parentNode
				&& (sourceLine > open.line || (sourceLine === open.line && sourceColumn > open.column))
			) {
				node.setAttribute('data-cms-component-id', open.id)
				open.line = sourceLine
				open.column = sourceColumn
				return
			}

			// This is the first root of a component - mark it
			const id = getNextId()
			node.setAttribute('data-cms-component-id', id)
			openInstances.set(sourceFile, { id, parent: node.parentNode, line: sourceLine, column: sourceColumn })

			// Extract component name from file path (e.g., "src/components/Welcome.astro" -> "Welcome")
			const componentName = extractComponentName(sourceFile)

			// Track invocation index (0-based count of same component name per parent file)
			let invocationIndex: number | undefined
			if (invocationSourcePath) {
				if (!componentCountPerParent.has(invocationSourcePath)) {
					componentCountPerParent.set(invocationSourcePath, new Map())
				}
				const counters = componentCountPerParent.get(invocationSourcePath)!
				const current = counters.get(componentName) ?? 0
				counters.set(componentName, current + 1)
				invocationIndex = current
			}

			components[id] = {
				id,
				componentName,
				file: fileId,
				sourcePath: sourceFile,
				sourceLine,
				props: {}, // Props will be filled from component definitions
				invocationSourcePath,
				invocationIndex,
			}
		})
	}

	// Inline array detection pass: detect elements with data-cms-array-source
	// (injected by vite-plugin-array-transform) and create virtual ComponentInstance entries
	if (markComponents) {
		root.querySelectorAll('[data-cms-array-source]').forEach((node) => {
			const arrayVarName = node.getAttribute('data-cms-array-source')
			if (!arrayVarName) return

			// The file of the loop is the element's own; without that annotation, the nearest one around it
			let invocationSourcePath: string | undefined
			let sourceLine = 0
			let ancestor: HTMLNode | null = node
			while (ancestor) {
				const ancestorSource = ancestor.getAttribute?.('data-astro-source-file')
				if (ancestorSource) {
					invocationSourcePath = ancestorSource
					// Try to get source line from ancestor
					const locAttr = ancestor.getAttribute?.('data-astro-source-loc')
						|| ancestor.getAttribute?.('data-astro-source-line')
					if (locAttr) {
						sourceLine = parseInt(locAttr.split(':')[0] ?? '0', 10)
					}
					break
				}
				ancestor = ancestor.parentNode as HTMLNode | null
			}

			const componentName = `__array:${arrayVarName}`

			// Track invocation index using existing componentCountPerParent map
			let invocationIndex: number | undefined
			if (invocationSourcePath) {
				if (!componentCountPerParent.has(invocationSourcePath)) {
					componentCountPerParent.set(invocationSourcePath, new Map())
				}
				const counters = componentCountPerParent.get(invocationSourcePath)!
				const current = counters.get(componentName) ?? 0
				counters.set(componentName, current + 1)
				invocationIndex = current
			}

			const id = getNextId()
			const replacedId = node.getAttribute('data-cms-component-id')
			node.setAttribute('data-cms-component-id', id)
			// An outermost element of a component that is an item of its loop is the item; an instance with no element left is none.
			if (replacedId && !root.querySelector(`[data-cms-component-id="${replacedId}"]`)) delete components[replacedId]

			components[id] = {
				id,
				componentName,
				file: fileId,
				sourcePath: invocationSourcePath ?? '',
				sourceLine,
				props: {},
				invocationSourcePath,
				invocationIndex,
				isInlineArray: true,
			}

			// Remove the marker attribute from output HTML
			node.removeAttribute('data-cms-array-source')
		})
	}

	// Second pass: mark span elements with text-only styling classes as styled spans
	// This allows the CMS editor to recognize pre-existing styled text
	if (markStyledSpans) {
		root.querySelectorAll('span').forEach((node) => {
			// Skip if already marked
			if (node.getAttribute('data-cms-styled')) return

			const classAttr = node.getAttribute('class')
			if (!classAttr) return

			// Check if the span has only text styling classes
			if (hasOnlyTextStyleClasses(classAttr)) {
				node.setAttribute('data-cms-styled', 'true')
			}
		})
	}

	// Collection wrapper detection pass: find the element that wraps markdown content
	// This needs to run BEFORE image marking so we can skip images inside markdown
	let markdownWrapperNode: HTMLNode | null = null
	const markdownWrapperNodes = new Set<HTMLNode>()

	// Three strategies in priority order:
	// 0. Rehype marker: the rehypeCmsMarker plugin marks the first rendered element
	//    with data-cms-markdown-content — its parent is the wrapper
	// 1. Dev mode heuristic: elements with data-astro-source-file whose children lack it
	// 2. Build mode: find element whose content matches the markdown body text
	if (collectionInfo) {
		const allElements = root.querySelectorAll('*')
		let foundWrapper = false

		// Strategy 0: Rehype marker — most reliable
		const markerEls = root.querySelectorAll('[data-cms-markdown-content]')
		for (const markerEl of markerEls) {
			const markerPath = markerEl.getAttribute('data-cms-markdown-content') ?? ''
			markerEl.removeAttribute('data-cms-markdown-content')
			const parent = markerEl.parentNode as HTMLNode | null
			if (parent && parent.tagName) {
				const id = getNextId()
				parent.setAttribute(attributeName, id)
				parent.setAttribute('data-cms-markdown', 'true')
				if (markerPath) {
					const relPath = path.relative(getProjectRoot(), markerPath).split(path.sep).join('/').replace(/\\/g, '/')
					markdownRegionPaths.set(id, relPath)
				}
				if (!collectionWrapperId) {
					collectionWrapperId = id
					markdownWrapperNode = parent
				}
				markdownWrapperNodes.add(parent)
				foundWrapper = true
			}
		}

		// Strategy 1: Dev mode - look for source file attributes
		if (!foundWrapper) {
			const SKIP_WRAPPER_TAGS = new Set(['html', 'head', 'body', 'script', 'style', 'meta', 'link'])
			for (const node of allElements) {
				const tag = node.tagName?.toLowerCase?.() ?? ''
				if (SKIP_WRAPPER_TAGS.has(tag)) continue
				const sourceFile = node.getAttribute('data-astro-source-file')
				if (!sourceFile) continue

				// Check if this element has any direct child elements without source file attribute
				// These would be markdown-rendered elements
				const childElements = node.childNodes.filter(
					(child): child is HTMLNode => child.nodeType === 1 && 'tagName' in child,
				)
				const hasMarkdownChildren = childElements.some(
					(child) => !child.getAttribute?.('data-astro-source-file'),
				)

				if (hasMarkdownChildren) {
					// Remove data-cms-markdown from previous (shallower) wrapper —
					// we want only the deepest wrapper to have it
					if (markdownWrapperNode) {
						markdownWrapperNode.removeAttribute('data-cms-markdown')
					}

					const id = getNextId()
					node.setAttribute(attributeName, id)
					node.setAttribute('data-cms-markdown', 'true')
					collectionWrapperId = id
					markdownWrapperNode = node
					markdownWrapperNodes.add(node)
					foundWrapper = true
				}
			}
		}

		// Strategy 2: Build mode - find the deepest element containing all markdown body text
		if (!foundWrapper && collectionInfo.bodyText) {
			// Strip markdown syntax to get plain text for comparison
			const bodyPlain = collectionInfo.bodyText
				.replace(/^---[\s\S]*?---\n*/m, '') // Remove frontmatter
				.replace(/!\[[^\]]*\]\([^)]+\)/g, '') // Remove images
				.replace(/\[([^\]]*)\]\([^)]+\)/g, '$1') // Extract link text
				.replace(/^#+\s+/gm, '') // Remove heading markers
				.replace(/^\s*[-*+]\s+/gm, '') // Remove list markers
				.replace(/^\s*\d+\.\s+/gm, '') // Remove ordered list markers
				.replace(/^\s*>\s+/gm, '') // Remove blockquote markers
				.replace(/`{1,3}[^`]*`{1,3}/g, (m) => m.replace(/`/g, '')) // Remove code backticks
				.replace(/\*{1,2}([^*]+)\*{1,2}/g, '$1') // Remove bold/italic markers
				.replace(/~{2}([^~]+)~{2}/g, '$1') // Remove strikethrough markers
				.replace(/\n{2,}/g, '\n') // Collapse multiple newlines
				.trim()

			// Extract a few unique text snippets from different parts of the body
			const lines = bodyPlain.split('\n').map(l => l.trim()).filter(l => l.length > 3)
			const snippets: string[] = []
			if (lines.length > 0) snippets.push(lines[0]!.substring(0, 60))
			if (lines.length > 1) snippets.push(lines[lines.length - 1]!.substring(0, 60))
			if (lines.length > 2) snippets.push(lines[Math.floor(lines.length / 2)]!.substring(0, 60))

			if (snippets.length > 0) {
				// Find the deepest element that contains all snippets
				let bestWrapper: HTMLNode | null = null
				let bestDepth = -1

				const measureDepth = (node: HTMLNode): number => {
					let depth = 0
					let current = node.parentNode as HTMLNode | null
					while (current) {
						depth++
						current = current.parentNode as HTMLNode | null
					}
					return depth
				}

				for (const node of allElements) {
					const tag = node.tagName?.toLowerCase?.() ?? ''
					if (['script', 'style', 'head', 'meta', 'link', 'html'].includes(tag)) continue
					// Skip already-marked elements
					if (node.getAttribute(attributeName)) continue

					const nodeText = getTextContent(node).trim()
					const containsAll = snippets.every(s => nodeText.includes(s))
					if (containsAll) {
						const depth = measureDepth(node)
						if (depth > bestDepth) {
							bestDepth = depth
							bestWrapper = node
						}
					}
				}

				if (bestWrapper) {
					const id = getNextId()
					bestWrapper.setAttribute(attributeName, id)
					bestWrapper.setAttribute('data-cms-markdown', 'true')
					collectionWrapperId = id
					markdownWrapperNode = bestWrapper
					markdownWrapperNodes.add(bestWrapper)
					foundWrapper = true
				}
			}
		}

		// Strategy 3: Legacy fallback - match first line only (for when bodyText is not available)
		if (!foundWrapper && collectionInfo.bodyFirstLine) {
			const bodyStart = collectionInfo.bodyFirstLine
				.replace(/^\*\*|\*\*$/g, '')
				.replace(/\*\*/g, '')
				.replace(/\*/g, '')
				.replace(/^#+ /, '')
				.replace(/^\s*[-*+]\s+/, '')
				.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
				.trim()
				.substring(0, 50)

			if (bodyStart.length > 3) {
				const candidates: Array<{ node: HTMLNode; blockChildCount: number }> = []

				for (const node of allElements) {
					const tag = node.tagName?.toLowerCase?.() ?? ''
					if (['script', 'style', 'head', 'meta', 'link'].includes(tag)) continue

					const firstChild = node.childNodes.find(
						(child): child is HTMLNode => child.nodeType === 1 && 'tagName' in child,
					)

					if (firstChild) {
						const firstChildText = getTextContent(firstChild).trim().substring(0, 80)
						if (firstChildText.includes(bodyStart)) {
							const blockTags = ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'blockquote', 'pre', 'table', 'hr']
							const blockChildCount = node.childNodes.filter(
								(child): child is HTMLNode =>
									child.nodeType === 1 && 'tagName' in child && blockTags.includes((child as HTMLNode).tagName?.toLowerCase?.() ?? ''),
							).length

							candidates.push({ node, blockChildCount })
						}
					}
				}

				const unmarkedCandidates = candidates.filter(c => !c.node.getAttribute(attributeName))
				if (unmarkedCandidates.length > 0) {
					const best = unmarkedCandidates.reduce((a, b) => (b.blockChildCount > a.blockChildCount ? b : a))
					if (best.blockChildCount >= 1) {
						const id = getNextId()
						best.node.setAttribute(attributeName, id)
						best.node.setAttribute('data-cms-markdown', 'true')
						collectionWrapperId = id
						markdownWrapperNode = best.node
						markdownWrapperNodes.add(best.node)
						foundWrapper = true
					}
				}
			}
		}
	}

	// A page that is not an entry's own (a homepage) can show entries' bodies too. The plugin marked where
	// each starts; the element around it is one only when it holds nothing else.
	const regionEntries = new Map<string, CollectionInfo>()
	// Where that is not certain, the marker still says what is rendered markdown: the element it is on and
	// what follows. No template is the source of that text, however equal one reads.
	const unplacedMarkdown = new Set<HTMLNode>()
	const markRegion = async (markerEl: HTMLNode, file: string | undefined): Promise<boolean> => {
		const parent = markerEl.parentNode as HTMLNode | null
		const ownId = parent?.getAttribute?.(attributeName)
		if (!findMarkdownRegion || !parent?.tagName || (ownId && fieldTargets.has(ownId))) return false
		const children = parent.childNodes.filter((child): child is HTMLNode => child.nodeType === 1)
		if (children[0] !== markerEl || children.some(child => child.hasAttribute('data-astro-source-file'))) return false
		// Text of the template next to the body, or another body: the later markers are still in place here.
		if (parent.childNodes.some(child => child.nodeType === 3 && child.text.trim())) return false
		if (parent.querySelector('[data-cms-markdown-content]')) return false
		const entry = await findMarkdownRegion({ file, text: shownText(parent) })
		if (!entry) return false
		const id = ownId ?? getNextId()
		parent.setAttribute(attributeName, id)
		parent.setAttribute('data-cms-markdown', 'true')
		markdownRegionPaths.set(id, entry.file)
		regionEntries.set(id, entry)
		markdownWrapperNodes.add(parent)
		return true
	}
	if (!collectionInfo) {
		for (const markerEl of root.querySelectorAll('[data-cms-markdown-content]')) {
			const file = markerEl.getAttribute('data-cms-markdown-content') || undefined
			markerEl.removeAttribute('data-cms-markdown-content')
			if (await markRegion(markerEl, file)) continue
			const siblings = markerEl.parentNode?.childNodes ?? []
			for (const node of siblings.slice(siblings.indexOf(markerEl))) unplacedMarkdown.add(node as HTMLNode)
		}
	}
	const isUnplacedMarkdown = (node: HTMLNode): boolean => {
		if (unplacedMarkdown.size === 0) return false
		for (let current: HTMLNode | null = node; current; current = current.parentNode as HTMLNode | null) {
			if (unplacedMarkdown.has(current)) return true
		}
		return false
	}

	// Helper function to check if a node is inside the markdown wrapper
	const isInsideMarkdownWrapper = (node: HTMLNode): boolean => {
		if (!markdownWrapperNode && markdownWrapperNodes.size === 0) return false
		let current = node.parentNode as HTMLNode | null
		while (current) {
			if (current === markdownWrapperNode || markdownWrapperNodes.has(current)) return true
			current = current.parentNode as HTMLNode | null
		}
		return false
	}

	// Image detection pass: mark img elements for CMS image replacement
	// Store image entries separately to add to manifest later
	// NOTE: Skip images inside markdown wrapper - they are edited via the markdown editor
	interface ImageEntry {
		metadata: ImageMetadata
		sourceFile?: string
		sourceLine?: number
	}
	const imageEntries = new Map<string, ImageEntry>()
	// Per (sourceFile, src) DOM-order occurrence counter. When the same image
	// URL appears N times rendered from the same source file, this lets us
	// map each rendered `<img>` to the Nth index entry for that (file, src)
	// — disambiguating cases where data-astro-source-loc alone doesn't (e.g.
	// when only a wrapper element carries the source attribution).
	const srcOccurrenceCounts = new Map<string, number>()
	root.querySelectorAll('img').forEach((node) => {
		// Skip if already marked
		if (node.getAttribute(attributeName)) return
		if (leftToFields(node)) return

		// Skip images inside markdown wrapper - they are edited via the markdown editor
		if (isInsideMarkdownWrapper(node)) return

		const src = node.getAttribute('src')
		if (!src) return // Skip images without src

		// When skipMarkdownContent is true (collection pages), only mark images
		// that have source file attributes (from Astro templates, not markdown)
		if (skipMarkdownContent && !hasAncestorSourceFile(node)) return

		const id = getNextId()
		node.setAttribute(attributeName, id)
		node.setAttribute('data-cms-img', 'true')

		const { sourceFile, sourceLine } = imageAnnotation(node)

		const occurrenceKey = `${sourceFile ?? ''}\0${src}`
		const srcOccurrence = srcOccurrenceCounts.get(occurrenceKey) ?? 0
		srcOccurrenceCounts.set(occurrenceKey, srcOccurrence + 1)

		// Build image metadata
		const metadata: ImageMetadata = {
			src,
			alt: node.getAttribute('alt') || '',
			srcSet: node.getAttribute('srcset') || undefined,
			sizes: node.getAttribute('sizes') || undefined,
			srcOccurrence,
		}

		// Store image info for manifest
		imageEntries.set(id, {
			metadata,
			sourceFile,
			sourceLine,
		})
	})

	// Background image detection pass: mark elements with bg-[url()] classes
	interface BgImageEntry {
		metadata: BackgroundImageMetadata
		sourceFile?: string
		sourceLine?: number
	}
	const bgImageEntries = new Map<string, BgImageEntry>()
	root.querySelectorAll('*').forEach((node) => {
		// Skip already-marked elements
		if (node.getAttribute(attributeName)) return
		if (leftToFields(node)) return

		// Skip elements inside markdown wrapper
		if (isInsideMarkdownWrapper(node)) return

		const classAttr = node.getAttribute('class')
		const bgMeta = extractBackgroundImageClasses(classAttr)
		if (!bgMeta) return

		// When skipMarkdownContent is true, only mark elements with source file attributes
		if (skipMarkdownContent && !hasAncestorSourceFile(node)) return

		const id = getNextId()
		node.setAttribute(attributeName, id)
		node.setAttribute('data-cms-bg-img', 'true')

		const { sourceFile, sourceLine } = imageAnnotation(node)

		bgImageEntries.set(id, { metadata: bgMeta, ...(sourceLine !== undefined && { sourceFile, sourceLine }) })
	})

	// List pass: a list its template spells out is one element, so its items can be added, removed and moved.
	const templateLists = new Map<string, { line: number; source: string; text: string }>()
	const templateListNodes = new Set<HTMLNode>()
	const marksLists = plainLists && includeTags === null && !excludeTags.includes('li')
	if (marksLists) {
		const sources = new Map<string, Promise<string | null>>()
		const readSource = (file: string) => {
			let source = sources.get(file)
			if (!source) sources.set(file, source = projectFiles().readFile(resolveSourcePath(file)).catch(() => null))
			return source
		}
		let reachable: Promise<string[]> | undefined
		const templates = () => {
			reachable ??= pageTemplates(pageFiles ?? []).then(files => files.map(projectRelativeSource))
			return reachable
		}
		for (const node of root.querySelectorAll('ul, ol')) {
			if (excludeTags.includes(node.tagName.toLowerCase()) || leftToFields(node)) continue
			if (isInsideMarkdownWrapper(node) || isUnplacedMarkdown(node)) continue
			const list = await findTemplateList(node, attributeName, readSource, renderedFiles.size === 0 ? templates : null)
			if (!list) continue
			if (typeof list === 'string') {
				node.setAttribute(SPLIT_LIST_ATTRIBUTE, list)
				continue
			}
			const id = getNextId()
			node.setAttribute(attributeName, id)
			templateLists.set(id, list)
			templateListNodes.add(node)
			const items = node.childNodes.filter((child): child is HTMLNode => child.nodeType === 1)
			list.itemMarks.forEach((mark, i) => items[i]?.setAttribute(LIST_ITEM_ATTRIBUTE, mark))
			const links = items.flatMap(item => item.querySelectorAll('a'))
			list.linkMarks.forEach((mark, i) => links[i]?.setAttribute(LIST_LINK_ATTRIBUTE, mark))
			sourceLocationMap.set(id, { file: list.file, line: list.line })
			// A new item is a copy of its neighbour, which must not claim the neighbour's place in the source.
			for (const el of [node, ...node.querySelectorAll('*')]) {
				el.removeAttribute('data-astro-source-file')
				el.removeAttribute('data-astro-source-loc')
				el.removeAttribute('data-astro-source-line')
			}
		}
	}
	const isInsideTemplateList = (node: HTMLNode): boolean => {
		for (let current = node.parentNode as HTMLNode | null; current; current = current.parentNode as HTMLNode | null) {
			if (templateListNodes.has(current)) return true
		}
		return false
	}

	// Third pass: collect candidate text elements (don't mark yet)
	// We collect candidates first to filter out pure containers before marking
	interface TextCandidate {
		node: HTMLNode
		tag: string
		sourceFile: string | undefined
		sourceLine: string | undefined
	}
	const textCandidates: TextCandidate[] = []
	const candidateNodes = new Set<HTMLNode>()

	root.querySelectorAll('*').forEach((node) => {
		const tag = node.tagName?.toLowerCase?.() ?? ''

		if (excludeTags.includes(tag)) return
		if (includeTags && !includeTags.includes(tag)) return
		if (node.getAttribute(attributeName)) return // Already marked (images, collection wrapper)
		if (leftToFields(node)) return

		// Skip elements inside markdown wrapper - they are edited via the markdown editor
		if (isInsideMarkdownWrapper(node)) return
		if (isInsideTemplateList(node)) return

		// Skip inline text styling elements (strong, b, em, i, etc.)
		// These should be part of their parent's text content, not separately editable
		// Only apply when includeTags is null (all tags) - if specific tags are listed, respect them
		if (skipInlineStyleTags && includeTags === null && INLINE_STYLE_TAGS.includes(tag as typeof INLINE_STYLE_TAGS[number])) {
			return
		}

		// Skip styled spans (spans with only text styling Tailwind classes)
		// These are also inline text formatting and should be part of parent content
		// Only apply when includeTags is null or doesn't include 'span'
		if (skipInlineStyleTags && (includeTags === null || !includeTags.includes('span')) && tag === 'span') {
			const classAttr = node.getAttribute('class')
			// Skip bare spans (no classes) - they're just text wrappers
			if (!classAttr || !classAttr.trim()) {
				return
			}
			// Skip styled spans (only text styling classes)
			if (hasOnlyTextStyleClasses(classAttr)) {
				return
			}
		}

		const textContent = getTextContent(node).trim()
		if (!includeEmptyText && !textContent) return

		// Extract source location from Astro compiler attributes
		const sourceFile = node.getAttribute('data-astro-source-file')
		const sourceLine = node.getAttribute('data-astro-source-loc')
			|| node.getAttribute('data-astro-source-line')

		// When skipMarkdownContent is true, only mark elements that have source file attributes
		// (meaning they come from Astro templates, not rendered markdown content)
		if (skipMarkdownContent && !sourceFile) {
			return
		}

		textCandidates.push({ node, tag, sourceFile: sourceFile || undefined, sourceLine: sourceLine || undefined })
		candidateNodes.add(node)
	})

	// Helper to check if a node has direct text (text not inside candidate descendants)
	const hasDirectText = (node: HTMLNode): boolean => {
		// Check for text nodes directly under this element (not inside candidate children)
		for (const child of node.childNodes) {
			if (child.nodeType === 3) {
				// Text node
				const text = (child.text || '').trim()
				if (text) return true
			} else if (child.nodeType === 1) {
				// Element node - only recurse if it's not a candidate
				const childEl = child as HTMLNode
				if (!candidateNodes.has(childEl) && !childEl.getAttribute?.(attributeName)) {
					if (hasDirectText(childEl)) return true
				}
			}
		}
		return false
	}

	// Helper to check if a node has any candidate or already-marked descendants
	const hasCandidateDescendants = (node: HTMLNode): boolean => {
		for (const child of node.childNodes) {
			if (child.nodeType === 1) {
				const childEl = child as HTMLNode
				if (candidateNodes.has(childEl) || childEl.getAttribute?.(attributeName)) {
					return true
				}
				if (hasCandidateDescendants(childEl)) return true
			}
		}
		return false
	}

	// Filter out pure containers (no direct text, only candidate/marked children)
	// and mark remaining candidates
	for (const candidate of textCandidates) {
		const { node, sourceFile, sourceLine } = candidate

		// Check if this is a pure container (no direct text, only has candidate descendants)
		const directText = hasDirectText(node)
		const hasDescendants = hasCandidateDescendants(node)

		// Skip pure containers - they have no direct text and all content comes from children
		// Exempt <a> elements - they have editable attributes (href)
		if (!directText && hasDescendants && candidate.tag !== 'a') {
			candidateNodes.delete(node) // Remove from candidates so nested checks stay accurate
			continue
		}

		// Mark this element
		const id = getNextId()
		node.setAttribute(attributeName, id)

		if (sourceFile && sourceLine) {
			const lineNum = parseInt(sourceLine.split(':')[0] ?? '1', 10)
			if (!Number.isNaN(lineNum)) {
				sourceLocationMap.set(id, { file: sourceFile, line: lineNum })
			}
			// Only remove source attributes if this is NOT a component root
			// Component roots need these for identification
			if (!markedComponentRoots.has(node)) {
				node.removeAttribute('data-astro-source-file')
				node.removeAttribute('data-astro-source-loc')
				node.removeAttribute('data-astro-source-line')
			}
		}
	}

	// Fourth pass: build manifest entries for all marked elements
	if (generateManifest) {
		root.querySelectorAll(`[${attributeName}]`).forEach((node) => {
			const id = node.getAttribute(attributeName)
			if (!id) return

			const tag = node.tagName?.toLowerCase?.() ?? ''

			// Get direct child CMS elements (not deeply nested descendants)
			const childCmsIds: string[] = []
			for (const child of node.childNodes) {
				if (child.nodeType === 1) {
					const childEl = child as HTMLNode
					const childId = childEl.getAttribute?.(attributeName)
					if (childId) {
						childCmsIds.push(childId)
					}
				}
			}

			// Build text with placeholders for child CMS elements
			// Recursively process child nodes to handle nested CMS elements correctly
			type ChildNode = { nodeType: number; text?: string; tagName?: string; childNodes?: ChildNode[]; getAttribute?: (name: string) => string | null }
			const buildTextWithPlaceholders = (nodes: ChildNode[]): string => {
				let text = ''
				for (const child of nodes) {
					if (child.nodeType === 3) {
						// Text node
						text += child.text || ''
					} else if (child.nodeType === 1) {
						// Element node
						const tagName = child.tagName?.toLowerCase?.()

						// Preserve <br> and <wbr> literally so text matches source snippets
						if (tagName === 'br') {
							text += '<br>'
							continue
						}
						if (tagName === 'wbr') {
							text += '<wbr>'
							continue
						}

						const directCmsId = child.getAttribute?.(attributeName)

						if (directCmsId) {
							// Child has a direct CMS ID - use placeholder
							text += `{{cms:${directCmsId}}}`
						} else {
							// Child doesn't have a CMS ID - recursively process its children
							text += buildTextWithPlaceholders((child.childNodes || []) as ChildNode[])
						}
					}
				}
				return text
			}

			const textWithPlaceholders = buildTextWithPlaceholders((node.childNodes || []) as ChildNode[])

			// Get source location from map (injected by Astro compiler)
			const sourceLocation = sourceLocationMap.get(id)

			// Find parent component if any
			let parentComponentId: string | undefined
			let parent = node.parentNode as HTMLNode | null
			while (parent) {
				const parentCompId = parent.getAttribute?.('data-cms-component-id')
				if (parentCompId) {
					parentComponentId = parentCompId
					break
				}
				parent = parent.parentNode as HTMLNode | null
			}

			// Check if element contains inline style elements (strong, b, em, etc.) or styled spans
			// If so, store the HTML content for source file updates
			const inlineStyleSelector = INLINE_STYLE_TAGS.join(', ')
			const hasInlineStyleElements = node.querySelector(inlineStyleSelector) !== null
			const hasStyledSpans = node.querySelector('[data-cms-styled]') !== null
			const htmlContent = (hasInlineStyleElements || hasStyledSpans) ? node.innerHTML : undefined

			// Check if this is an image entry
			const imageInfo = imageEntries.get(id)
			const isImage = !!imageInfo

			// Check if this is a background image entry
			const bgImageInfo = bgImageEntries.get(id)
			// Also extract bg image classes fresh for elements marked for other reasons
			const bgImageClassAttr = node.getAttribute('class')
			const bgImageMetadata = bgImageInfo?.metadata ?? extractBackgroundImageClasses(bgImageClassAttr)

			// Check if this is the collection wrapper
			const isCollectionWrapper = id === collectionWrapperId

			const templateList = templateLists.get(id)
			const entryText = templateList?.text
				?? (isImage ? (imageInfo.metadata.alt || imageInfo.metadata.src) : textWithPlaceholders.trim())
			// For images/bg-images, use the source file we captured from ancestors if not in sourceLocationMap
			const entrySourcePath = sourceLocation?.file || imageInfo?.sourceFile || bgImageInfo?.sourceFile || sourcePath

			// Generate stable ID based on content and context
			const stableId = generateStableId(tag, entryText, entrySourcePath)

			// Extract color classes and text style classes for buttons and other elements
			const classAttr = node.getAttribute('class')
			const colorClasses = extractColorClasses(classAttr)
			const textStyleClasses = extractTextStyleClasses(classAttr)
			const allTrackedClasses = colorClasses || textStyleClasses
				? { ...colorClasses, ...textStyleClasses }
				: undefined

			// Extract all relevant attributes for git diff tracking
			const attributes = extractAllAttributes(node)

			entries[id] = {
				id,
				tag,
				text: entryText,
				html: htmlContent,
				sourcePath: entrySourcePath,
				childCmsIds: childCmsIds.length > 0 ? childCmsIds : undefined,
				sourceLine: sourceLocation?.line ?? imageInfo?.sourceLine ?? bgImageInfo?.sourceLine,
				sourceSnippet: templateList?.source,
				...(templateList && { isList: true }),
				variableName: undefined,
				parentComponentId,
				// Add collection info for the wrapper entry
				collectionName: isCollectionWrapper ? collectionInfo?.name : regionEntries.get(id)?.name,
				collectionSlug: isCollectionWrapper ? collectionInfo?.slug : regionEntries.get(id)?.slug,
				contentPath: markdownRegionPaths.get(id) ?? (isCollectionWrapper ? collectionInfo?.contentPath : undefined),
				// Robustness fields
				stableId,
				// Image metadata for image entries
				imageMetadata: imageInfo?.metadata,
				// Background image metadata for bg-[url()] elements
				backgroundImage: bgImageMetadata,
				// Color and text style classes for buttons/styled elements
				colorClasses: allTrackedClasses,
				// All attributes with resolved values (isStatic will be updated later from source)
				attributes,
			}

			const field = fieldTargets.get(id)
			if (!field && !entrySourcePath && isUnplacedMarkdown(node)) entries[id]!.textResolved = false
			if (field) entries[id] = fieldEntry(entries[id]!, field, node, collectionDefinitions)
			const propAddress = propTargets.get(id)
			if (propAddress !== undefined) entries[id] = propEntry(entries[id]!, propAddress, node, components)
		})
	}

	// Clean up any remaining source attributes from component-marked elements
	markedComponentRoots.forEach((node) => {
		node.removeAttribute('data-astro-source-file')
		node.removeAttribute('data-astro-source-loc')
		node.removeAttribute('data-astro-source-line')
	})

	if (markRender) {
		const elements = root.querySelectorAll('[data-cms-component-id]')
		// Nothing outside of the components counts, so a page that shows the time there is not another one with each render.
		const outermost = elements.filter(el => !(el.parentNode as HTMLNode | null)?.closest?.('[data-cms-component-id]'))
		const renderHash = generateSourceHash(JSON.stringify([Object.values(components), outermost.map(el => el.toString())]))
		for (const el of elements) el.setAttribute(RENDER_HASH_ATTRIBUTE, renderHash)
		for (const component of Object.values(components)) component.renderHash = renderHash
	}

	// Get the current HTML for SEO processing
	let finalHtml = root.toString()

	// Process SEO elements from the page
	let seo: PageSeoData | undefined
	if (seoOptions?.trackSeo !== false) {
		const seoResult = await processSeoFromHtml(
			finalHtml,
			{
				markTitle: seoOptions?.markTitle ?? true,
				parseJsonLd: seoOptions?.parseJsonLd ?? true,
				sourcePath,
				pageFiles,
				renderedFiles: [...renderedFiles],
			},
			getNextId,
		)

		seo = seoResult.seo
		finalHtml = seoResult.html

		// If title was marked with CMS ID, add it to entries
		if (seoResult.titleId && seo.title) {
			entries[seoResult.titleId] = {
				id: seoResult.titleId,
				tag: 'title',
				text: seo.title.content,
				sourcePath: seo.title.sourcePath || sourcePath,
				sourceLine: seo.title.sourceLine,
				sourceSnippet: seo.title.sourceSnippet,
			}
		}
	}

	return {
		html: finalHtml,
		entries,
		components,
		collectionWrapperId,
		seo,
		collectionDefinitions,
	}
}

/**
 * The manifest entry of an element marked with a field address: the file is the entry's own,
 * from the collection scan (the address names it, so nothing is looked up by matching text),
 * and the value is edited through the address. A collection or entry the scan does not know
 * keeps the address with no file, and the field route refuses it.
 */
function fieldEntry(
	base: ManifestEntry,
	field: { address: string; collection: string; entryId: string; path: string },
	node: HTMLNode,
	collectionDefinitions: Record<string, CollectionDefinition> | undefined,
): ManifestEntry {
	const entryFile = scannedCollection(collectionDefinitions, field.collection)?.entries?.find(entry => entry.slug === field.entryId)?.sourcePath
	const isImage = base.tag === 'img'
	const src = node.getAttribute('src') ?? ''
	return {
		id: base.id,
		tag: base.tag,
		text: isImage ? (node.getAttribute('alt') || src) : getTextContent(node).trim(),
		sourcePath: entryFile,
		parentComponentId: base.parentComponentId,
		collectionName: field.collection,
		collectionSlug: field.entryId,
		fieldPath: field.path,
		fieldAddress: field.address,
		// The field route writes the plain text: formatting offered here would be dropped on save.
		allowStyling: false,
		stableId: generateStableId(base.tag, field.address, entryFile ?? ''),
		imageMetadata: isImage
			? { src, alt: node.getAttribute('alt') || '', srcSet: node.getAttribute('srcset') || undefined, sizes: node.getAttribute('sizes') || undefined }
			: undefined,
		// No `attributes`: they live in the template, which the entry does not name, so the editor offers none to edit.
	}
}

/**
 * Astro does not note where an element comes from when its tag is held in a variable (`<Tag>`). The marker names
 * the component, whose template has the tag in one place: the element then says it like any other, and a component
 * with nothing else around counts as one on the page.
 */
async function annotateMarkedTag(node: HTMLNode, address: string, renderedFiles: ReadonlySet<string>): Promise<void> {
	const { file, prop } = parsePropAddress(address) ?? {}
	if (!file?.endsWith('.astro') || !prop) return
	for (let current: HTMLNode | null = node; current; current = current.parentNode as HTMLNode | null) {
		const annotated = current.getAttribute?.('data-astro-source-file')
		if (annotated && (current === node || projectRelativeSource(annotated) === file)) return
	}
	const template = await getCachedParsedFile(path.join(getProjectRoot(), file))
	const place = template && markedTagPlace(template, prop)
	if (!place) return
	const isAbsolute = [...renderedFiles].some(rendered => rendered.startsWith(`${getProjectRoot()}/`))
	node.setAttribute('data-astro-source-file', isAbsolute ? path.join(getProjectRoot(), file) : file)
	node.setAttribute('data-astro-source-loc', place)
}

/** The direct texts of an element. */
function textPieces(node: HTMLNode): HTMLNode['childNodes'] {
	return node.childNodes.filter(child => child.nodeType === 3 && child.text.trim() !== '')
}

/** How many elements stand before the text of an element that holds one text beside elements (`OWN_TEXT_ATTRIBUTE`). */
function ownTextPlace(node: HTMLNode): number | undefined {
	const [piece, ...others] = textPieces(node)
	const elements = node.childNodes.filter((child): child is HTMLNode => child.nodeType === 1)
	if (!piece || others.length > 0 || elements.length === 0) return undefined
	if (elements.some(child => child.tagName.toLowerCase() === 'br')) return undefined
	return node.childNodes.slice(0, node.childNodes.indexOf(piece)).filter(child => child.nodeType === 1).length
}

/**
 * The manifest entry of an element marked with a prop: its own text, and the instance of the component it belongs
 * to. Where the text is written is known once the page's components have a place (`handlers/prop-source.ts`).
 */
function propEntry(base: ManifestEntry, propAddress: string, node: HTMLNode, components: Record<string, ComponentInstance>): ManifestEntry {
	const file = parsePropAddress(propAddress)?.file ?? projectRelativeSource(node.getAttribute('data-astro-source-file') ?? '')
	const isOwner = (id: string | undefined) => {
		const component = id ? components[id] : undefined
		return component !== undefined && !component.isInlineArray && projectRelativeSource(component.sourcePath) === file
	}
	let propOwnerId: string | undefined
	for (let current: HTMLNode | null = node; current && !propOwnerId; current = current.parentNode as HTMLNode | null) {
		const id = current.getAttribute?.('data-cms-component-id')
		if (isOwner(id)) propOwnerId = id
	}
	// Elements beside the text (an icon, a link to the heading) are the component's. Text in several pieces is not one prop.
	const [piece, ...others] = textPieces(node)
	return {
		id: base.id,
		tag: base.tag,
		text: (piece && others.length === 0 ? piece.text : getTextContent(node)).trim(),
		parentComponentId: base.parentComponentId,
		propAddress,
		propOwnerId,
		...((!piece || others.length > 0) && { propLock: 'other-text' as const }),
		// The value is a plain string.
		allowStyling: false,
		stableId: generateStableId(base.tag, propAddress, ''),
	}
}

/**
 * Extract component name from source file path
 * e.g., "src/components/Welcome.astro" -> "Welcome"
 * e.g., "src/components/ui/Button.astro" -> "Button"
 */
export function extractComponentName(sourceFile: string): string {
	const parts = sourceFile.split('/')
	const fileName = parts[parts.length - 1] || ''
	// Strip any known component extension (.astro, .tsx, .jsx, .svelte)
	return fileName.replace(/\.(astro|tsx|jsx|svelte)$/, '')
}

/**
 * Clean text for comparison (normalize whitespace)
 */
export function cleanText(text: string): string {
	return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Extract all relevant attributes from an element for git diff tracking.
 * Returns a Record mapping attribute names to Attribute objects.
 * Initially all attributes are marked as isStatic: true - this will be
 * updated later when we analyze the source code.
 */
function extractAllAttributes(node: HTMLNode): Record<string, Attribute> | undefined {
	const tag = node.tagName?.toLowerCase?.()
	const result: Record<string, Attribute> = {}

	// Helper to add an attribute if it has a value
	const addAttr = (name: string, value: string | boolean | null | undefined) => {
		if (value !== null && value !== undefined && value !== '') {
			result[name] = {
				value: typeof value === 'boolean' ? String(value) : value,
			}
		}
	}

	// Common attributes for all elements
	addAttr('id', node.getAttribute('id'))
	addAttr('title', node.getAttribute('title'))
	addAttr('lang', node.getAttribute('lang'))
	addAttr('tabindex', node.getAttribute('tabindex'))

	// Link attributes (a tags)
	if (tag === 'a') {
		addAttr('href', node.getAttribute('href'))
		addAttr('target', node.getAttribute('target'))
		addAttr('rel', node.getAttribute('rel'))
		if (node.hasAttribute('download')) {
			addAttr('download', node.getAttribute('download') || 'true')
		}
	}

	// Button attributes
	if (tag === 'button') {
		addAttr('type', node.getAttribute('type'))
		addAttr('form', node.getAttribute('form'))
		addAttr('formaction', node.getAttribute('formaction'))
		addAttr('formmethod', node.getAttribute('formmethod'))
		if (node.hasAttribute('disabled')) addAttr('disabled', 'true')
	}

	// Input attributes
	if (tag === 'input') {
		addAttr('type', node.getAttribute('type'))
		addAttr('name', node.getAttribute('name'))
		addAttr('placeholder', node.getAttribute('placeholder'))
		addAttr('value', node.getAttribute('value'))
		addAttr('pattern', node.getAttribute('pattern'))
		addAttr('inputmode', node.getAttribute('inputmode'))
		addAttr('autocomplete', node.getAttribute('autocomplete'))
		addAttr('min', node.getAttribute('min'))
		addAttr('max', node.getAttribute('max'))
		addAttr('step', node.getAttribute('step'))
		addAttr('minlength', node.getAttribute('minlength'))
		addAttr('maxlength', node.getAttribute('maxlength'))
		if (node.hasAttribute('required')) addAttr('required', 'true')
		if (node.hasAttribute('disabled')) addAttr('disabled', 'true')
		if (node.hasAttribute('readonly')) addAttr('readonly', 'true')
	}

	// Form attributes
	if (tag === 'form') {
		addAttr('action', node.getAttribute('action'))
		addAttr('method', node.getAttribute('method'))
		addAttr('enctype', node.getAttribute('enctype'))
		addAttr('target', node.getAttribute('target'))
		addAttr('name', node.getAttribute('name'))
		if (node.hasAttribute('novalidate')) addAttr('novalidate', 'true')
	}

	// Media attributes (video, audio)
	if (tag === 'video' || tag === 'audio') {
		addAttr('src', node.getAttribute('src'))
		addAttr('poster', node.getAttribute('poster'))
		addAttr('preload', node.getAttribute('preload'))
		if (node.hasAttribute('controls')) addAttr('controls', 'true')
		if (node.hasAttribute('autoplay')) addAttr('autoplay', 'true')
		if (node.hasAttribute('muted')) addAttr('muted', 'true')
		if (node.hasAttribute('loop')) addAttr('loop', 'true')
		if (node.hasAttribute('playsinline')) addAttr('playsinline', 'true')
	}

	// Iframe attributes
	if (tag === 'iframe') {
		addAttr('src', node.getAttribute('src'))
		addAttr('allow', node.getAttribute('allow'))
		addAttr('sandbox', node.getAttribute('sandbox'))
		addAttr('loading', node.getAttribute('loading'))
		addAttr('width', node.getAttribute('width'))
		addAttr('height', node.getAttribute('height'))
		addAttr('name', node.getAttribute('name'))
	}

	// Select attributes
	if (tag === 'select') {
		addAttr('name', node.getAttribute('name'))
		addAttr('size', node.getAttribute('size'))
		if (node.hasAttribute('multiple')) addAttr('multiple', 'true')
		if (node.hasAttribute('required')) addAttr('required', 'true')
		if (node.hasAttribute('disabled')) addAttr('disabled', 'true')
	}

	// Textarea attributes
	if (tag === 'textarea') {
		addAttr('name', node.getAttribute('name'))
		addAttr('placeholder', node.getAttribute('placeholder'))
		addAttr('rows', node.getAttribute('rows'))
		addAttr('cols', node.getAttribute('cols'))
		addAttr('minlength', node.getAttribute('minlength'))
		addAttr('maxlength', node.getAttribute('maxlength'))
		addAttr('wrap', node.getAttribute('wrap'))
		if (node.hasAttribute('required')) addAttr('required', 'true')
		if (node.hasAttribute('disabled')) addAttr('disabled', 'true')
		if (node.hasAttribute('readonly')) addAttr('readonly', 'true')
	}

	// Image attributes
	if (tag === 'img') {
		addAttr('src', node.getAttribute('src'))
		addAttr('alt', node.getAttribute('alt'))
		addAttr('width', node.getAttribute('width'))
		addAttr('height', node.getAttribute('height'))
		addAttr('loading', node.getAttribute('loading'))
		addAttr('decoding', node.getAttribute('decoding'))
	}

	// ARIA attributes (for any element)
	addAttr('role', node.getAttribute('role'))
	addAttr('aria-label', node.getAttribute('aria-label'))
	addAttr('aria-labelledby', node.getAttribute('aria-labelledby'))
	addAttr('aria-describedby', node.getAttribute('aria-describedby'))
	addAttr('aria-controls', node.getAttribute('aria-controls'))
	addAttr('aria-owns', node.getAttribute('aria-owns'))
	addAttr('aria-current', node.getAttribute('aria-current'))
	addAttr('aria-live', node.getAttribute('aria-live'))
	// For boolean-like ARIA attributes, preserve the actual value (including "false")
	// Only default to "true" when the attribute is present with no value (e.g., `aria-hidden` without `="..."`)
	const getAriaValue = (name: string) => {
		const val = node.getAttribute(name)
		// getAttribute returns '' for valueless attributes; null/undefined means not present
		return val === '' || val === null ? 'true' : val
	}
	if (node.hasAttribute('aria-hidden')) addAttr('aria-hidden', getAriaValue('aria-hidden'))
	if (node.hasAttribute('aria-expanded')) addAttr('aria-expanded', getAriaValue('aria-expanded'))
	if (node.hasAttribute('aria-pressed')) addAttr('aria-pressed', getAriaValue('aria-pressed'))
	if (node.hasAttribute('aria-selected')) addAttr('aria-selected', getAriaValue('aria-selected'))
	if (node.hasAttribute('aria-disabled')) addAttr('aria-disabled', getAriaValue('aria-disabled'))
	if (node.hasAttribute('aria-required')) addAttr('aria-required', getAriaValue('aria-required'))
	if (node.hasAttribute('aria-invalid')) addAttr('aria-invalid', getAriaValue('aria-invalid'))
	if (node.hasAttribute('aria-atomic')) addAttr('aria-atomic', getAriaValue('aria-atomic'))
	if (node.hasAttribute('aria-busy')) addAttr('aria-busy', getAriaValue('aria-busy'))
	if (node.hasAttribute('aria-haspopup')) addAttr('aria-haspopup', getAriaValue('aria-haspopup'))

	// Custom data-* attributes (selective - common patterns)
	// Match double-quoted, single-quoted, and unquoted attribute values
	const rawAttributes = node.rawAttrs || ''
	const dataAttrMatches = rawAttributes.matchAll(/data-([\w-]+)=(?:"([^"]*)"|'([^']*)'|(\S+))/g)
	for (const match of dataAttrMatches) {
		const attrName = `data-${match[1]}`
		const attrValue = match[2] ?? match[3] ?? match[4]
		// Skip internal CMS attributes
		if (!attrName.startsWith('data-cms') && !attrName.startsWith('data-astro')) {
			addAttr(attrName, attrValue)
		}
	}

	return Object.keys(result).length > 0 ? result : undefined
}
