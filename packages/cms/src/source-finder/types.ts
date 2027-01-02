import type { Node as AstroNode } from '@astrojs/compiler/types'
import type { AstroSourceAnalysis } from '@nuasite/cms-core'
import type { ComponentInstance } from '@nuasite/cms-types'

/** What a page renders, to choose between source candidates that contain the same text. */
export interface PageSources {
	/** Root-relative files the page is rendered from: its own file, its layouts and components, and the files invoking them. */
	renderedFiles: readonly string[]
	/** The component instances on the page. */
	components: Record<string, ComponentInstance>
	/** The file under `src/pages` that renders the page's URL, a dynamic route included. */
	routeFile?: string
}

// ============================================================================
// Import and Variable Information
// ============================================================================

/** Import information from frontmatter */
export interface ImportInfo {
	/** Local name of the imported binding */
	localName: string
	/** Original exported name (or 'default' for default imports) */
	importedName: string
	/** The import source path (e.g., './config', '../data/nav') */
	source: string
}

export interface VariableDefinition {
	name: string
	value: string
	line: number
	/** Last line of the initializer, when it spans more than one (`'a'` + `'b'`) */
	endLine?: number
	/** For object properties, the parent variable name */
	parentName?: string
}

// ============================================================================
// Cached File Types
// ============================================================================

export interface CachedParsedFile {
	content: string
	lines: string[]
	ast: AstroNode
	frontmatterContent: string | null
	/** Imports and `astro:content` calls of the frontmatter, null when there is none or it does not parse. */
	frontmatterAnalysis: AstroSourceAnalysis | null
	frontmatterStartLine: number
	variableDefinitions: VariableDefinition[]
	/** Mapping of local variable names to prop names from Astro.props destructuring
	 *  e.g., { navItems: 'items' } for `const { items: navItems } = Astro.props` */
	propAliases: Map<string, string>
	/** Import information from frontmatter */
	imports: ImportInfo[]
}

// ============================================================================
// Search Index Types
// ============================================================================

/** Pre-built search index for fast lookups */
export interface SearchIndexEntry {
	file: string
	line: number
	snippet: string
	/** Just the opening tag with attributes (for attribute/class updates) */
	openingTagSnippet?: string
	type: 'static' | 'variable' | 'prop' | 'computed'
	variableName?: string
	definitionLine?: number
	normalizedText: string
	tag: string
	/** For i18n JSON entries: the dictionary key (e.g., `nav.prague4`). Enables
	 *  direct lookups when a template expression references the key by literal. */
	translationKey?: string
}

export interface ImageIndexEntry {
	file: string
	line: number
	snippet: string
	src: string
	/** An `<img>` of an Astro template shows it. Astro annotates such an element with its own source. */
	isTemplateImg?: boolean
	/**
	 * The component tags around it and their slots, empty without any. Each component decides where it shows a slot, and how
	 * many times, so only images with the same ones keep their order. Not set inside an expression, which can repeat or omit it.
	 */
	inComponents?: string
}

// ============================================================================
// Source Location Types (Public API)
// ============================================================================

export interface SourceLocation {
	file: string
	line: number
	snippet?: string
	/** Just the opening tag with attributes (for attribute/class updates) */
	openingTagSnippet?: string
	type?: 'static' | 'variable' | 'prop' | 'computed' | 'collection'
	variableName?: string
	definitionLine?: number
	/** Collection name for collection entries */
	collectionName?: string
	/** Entry slug for collection entries */
	collectionSlug?: string
}

export interface VariableReference {
	name: string
	pattern: string
	definitionLine: number
}

export interface CollectionInfo {
	name: string
	slug: string
	file: string
}

/** Collection name → the fields of other collections that reference it. */
export type CollectionReferenceIndex = Map<string, Array<{ collection: string; fieldName: string; isArray?: boolean }>>

export interface MarkdownContent {
	/** Frontmatter fields as key-value pairs with line numbers */
	frontmatter: Record<string, { value: string; line: number }>
	/** The full markdown body content */
	body: string
	/** Line number where body starts */
	bodyStartLine: number
	/** File path relative to cwd */
	file: string
	/** Collection name */
	collectionName: string
	/** Collection slug */
	collectionSlug: string
}

// ============================================================================
// AST Parsing Types
// ============================================================================

export interface ParsedAstroFile {
	ast: AstroNode
	frontmatterContent: string | null
	frontmatterStartLine: number
}

/** Minimal Babel AST node type for our usage */
export interface BabelNode {
	type: string
	[key: string]: unknown
}

/** Minimal Babel File type */
export interface BabelFile {
	type: 'File'
	program: BabelNode & { body: BabelNode[] }
}

// ============================================================================
// Match Result Types
// ============================================================================

export interface TemplateMatch {
	line: number
	type: 'static' | 'variable' | 'computed'
	variableName?: string
	/** For variables, the definition line in frontmatter */
	definitionLine?: number
	/** If true, the expression uses a variable from props that needs cross-file tracking */
	usesProp?: boolean
	/** The prop name if usesProp is true */
	propName?: string
	/** The full expression path if usesProp is true (e.g., 'items[0]') */
	expressionPath?: string
	/** If true, the expression uses a variable from an import */
	usesImport?: boolean
	/** The import info if usesImport is true */
	importInfo?: ImportInfo
}

/** Result type for findElementWithText - returns best match and all prop/import candidates */
export interface FindElementResult {
	/** The best match found (local variables or static content) */
	bestMatch: TemplateMatch | null
	/** All prop-based matches for the tag (need cross-file verification) */
	propCandidates: TemplateMatch[]
	/** All import-based matches for the tag (need cross-file verification) */
	importCandidates: TemplateMatch[]
}

export interface ComponentPropMatch {
	line: number
	propName: string
	propValue: string
}

export interface ExpressionPropMatch {
	componentName: string
	propName: string
	/** The expression text (e.g., 'navItems' from items={navItems}) */
	expressionText: string
	line: number
}

export interface SpreadPropMatch {
	componentName: string
	/** The variable name being spread (e.g., 'cardProps' from {...cardProps}) */
	spreadVarName: string
	line: number
	/** Source array name when spread is inside a .map() call
	 *  e.g., 'packages' from packages.map((pkg) => <Card {...pkg} />) */
	mapSourceArray?: string
}

export interface ImageMatch {
	line: number
	src: string
	snippet: string
	/** The source of a `src` that is not a plain string, like `{hero.src}` or `{...image}`. */
	expression?: string
}

/** The images of a file an element annotated with a line of it can be. */
export interface ImagesNearLine {
	images: ImageMatch[]
	/** Whether they are on that line; otherwise they are all the images of the file. */
	isOnLine: boolean
	/** Whether none is on that line and a component of the file gets an image from an expression: it can be what shows the element. */
	isMaybePassed: boolean
}

// ============================================================================
// Line Transformer for AST Extraction
// ============================================================================

/**
 * Transforms Babel line numbers to actual file line numbers.
 * Babel parses content starting at line 1, but frontmatter content
 * may start at a different line in the actual file.
 */
export type LineTransformer = (babelLine: number) => number

/** Identity transformer - use for standalone files where Babel line = file line */
export const identityLine: LineTransformer = (line) => line

/** Create a transformer for frontmatter content that starts at a specific line */
export const createFrontmatterLineTransformer = (startLine: number): LineTransformer => (babelLine) => (babelLine - 1) + startLine
