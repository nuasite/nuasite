import type { Attribute, CmsFeatures, CmsManifest, CollectionDefinition, ComponentInstance, MediaUploadContext, RedirectRule } from '../types.ts'

// Re-export shared types from @nuasite/cms-marker (source of truth)
export type {
	Attribute,
	AvailableColors,
	AvailableTextStyles,
	BackgroundImageMetadata,
	CanonicalUrl,
	CmsManifest,
	CollectionDefinition,
	CollectionEntry,
	CollectionEntryInfo,
	ComponentDefinition,
	ComponentInstance,
	FieldDefinition,
	FieldType,
	JsonLdEntry,
	ManifestEntry,
	MediaUploadContext,
	OpenGraphData,
	PageSeoData,
	SeoFavicon,
	SeoKeywords,
	SeoMetaTag,
	SeoOptions,
	SeoSourceInfo,
	SeoTitle,
	TailwindColor,
	TextStyleValue,
	TwitterCardData,
} from '../types.ts'

export interface CmsThemeConfig {
	// Colors
	primary?: string
	secondary?: string
	background?: string
	card?: string
	/** Text on cards and panels */
	text?: string
	textMuted?: string
	/** The dark surface of the floating controls (toolbars, item controls, tooltips) */
	dark?: string

	// Style presets
	borderRadius?: 'sharp' | 'soft' | 'rounded'
	shadowStyle?: 'none' | 'soft' | 'brutalist'
	/** The size of the buttons in the bar over a section of the page, and how thick their icons are (experimental) */
	controlSize?: 'compact' | 'regular' | 'large'
	iconWeight?: 'light' | 'regular' | 'bold'
	/** A CSS font list; a font the site does not load falls back to the next one */
	fontFamily?: string
}

export type CmsThemePreset = 'soft' | 'brutalist' | 'minimal' | 'neutral'

export interface CmsConfig {
	apiBase: string
	highlightColor: string
	debug: boolean
	theme?: CmsThemeConfig
	themePreset?: CmsThemePreset
	features?: CmsFeatures
	/** The origins a host may embed the editor from; without it the editor talks to no host (see `hasHost`). */
	hostOrigins?: string[]
	listStyles?: Array<{ label: string; class: string }>
	/** Open the entry editor's metadata (frontmatter) panel by default instead of collapsed. */
	openMetadataByDefault?: boolean
	/** Maximum upload size in bytes for media uploads (injected by the integration). */
	maxUploadSize?: number
	/**
	 * The project's language: `cmsConfig.locale` where the Astro config passes the CMS its options,
	 * otherwise Astro's `i18n.defaultLocale` (injected by the integration, read from the config source). Collection labels are compared
	 * in it, so the list is ordered the same on every page and for every editor.
	 */
	locale?: string
	/**
	 * Describes the host site's color theme. The CMS draws editor chrome and outlines
	 * in a contrasting color so they read clearly against the page being edited.
	 *  - 'light' — host is light → CMS uses dark outlines
	 *  - 'dark'  — host is dark → CMS uses light outlines
	 *  - 'auto'  (default) — detect from `prefers-color-scheme` and the page background
	 */
	siteTheme?: 'auto' | 'light' | 'dark'
}

export interface ComponentProp {
	name: string
	type: string
	required: boolean
	defaultValue?: string
	description?: string
}

export interface ChildCmsElement {
	id: string
	placeholder: string
	currentHTML?: string
}

export interface PendingChange {
	element: HTMLElement
	originalHTML: string
	originalText: string
	newText: string
	currentHTML: string
	isDirty: boolean
	childCmsElements?: ChildCmsElement[]
	hasStyledContent?: boolean
}

export interface PendingImageChange {
	element: HTMLImageElement
	originalSrc: string
	newSrc: string
	originalAlt: string
	newAlt: string
	originalSrcSet: string
	isDirty: boolean
}

export interface PendingColorChange {
	element: HTMLElement
	cmsId: string
	originalClasses: Record<string, Attribute>
	newClasses: Record<string, Attribute>
	isDirty: boolean
}

export interface PendingBackgroundImageChange {
	element: HTMLElement
	cmsId: string
	/** Original bg-[url()] class */
	originalBgImageClass: string
	/** Current bg-[url()] class */
	newBgImageClass: string
	/** Original bg-size class (or empty) */
	originalBgSize: string
	/** Current bg-size class */
	newBgSize: string
	/** Original bg-position class (or empty) */
	originalBgPosition: string
	/** Current bg-position class */
	newBgPosition: string
	/** Original bg-repeat class (or empty) */
	originalBgRepeat: string
	/** Current bg-repeat class */
	newBgRepeat: string
	isDirty: boolean
}

/**
 * An element's box, as `getBoundingClientRect()` gives it. Spelled out rather than `DOMRect`, since
 * these types are also compiled by servers without the DOM library.
 */
export interface ElementRect {
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
	readonly top: number
	readonly right: number
	readonly bottom: number
	readonly left: number
}

export interface ColorEditorState {
	isOpen: boolean
	targetElementId: string | null
	targetRect: ElementRect | null
}

/** Where on a page an edit was made. */
export interface EditPlace {
	/** What the server rendered in the element: its tag, text, `src`, `href` and formatting. */
	key: string
	/** Which of the elements that render the same it is, and how many there are. */
	nth: number
	count: number
}

/** Every kind of stored edit names the file it was made for, when the manifest knew it, and its place. */
export interface StoredForSource {
	sourcePath?: string
	place?: EditPlace
}

export interface SavedEdit extends StoredForSource {
	originalText: string
	newText: string
	currentHTML: string
	hasStyledContent?: boolean
}

export interface SavedEdits {
	[cmsId: string]: SavedEdit
}

export interface SavedImageEdit extends StoredForSource {
	originalSrc: string
	newSrc: string
	originalAlt: string
	newAlt: string
	originalSrcSet: string
}

export interface SavedImageEdits {
	[cmsId: string]: SavedImageEdit
}

export interface SavedColorEdit extends StoredForSource {
	originalClasses: Record<string, Attribute>
	newClasses: Record<string, Attribute>
}

export interface SavedColorEdits {
	[cmsId: string]: SavedColorEdit
}

export interface SavedBackgroundImageEdit extends StoredForSource {
	originalBgImageClass: string
	newBgImageClass: string
	originalBgSize: string
	newBgSize: string
	originalBgPosition: string
	newBgPosition: string
	originalBgRepeat: string
	newBgRepeat: string
}

export interface SavedBackgroundImageEdits {
	[cmsId: string]: SavedBackgroundImageEdit
}

/** The stored unsaved edits of a page, of every kind. */
export interface StoredEdits {
	savedEdits: SavedEdits
	savedImageEdits: SavedImageEdits
	savedColorEdits: SavedColorEdits
	savedAttributeEdits: SavedAttributeEdits
	savedBgImageEdits: SavedBackgroundImageEdits
}

/** Style change details for updating element classes (colors, text styles, bg images) */
export interface StyleChangePayload {
	/** The class to replace (e.g., 'bg-blue-500') */
	oldClass: string
	/** The new class (e.g., 'bg-red-500') */
	newClass: string
	/** Type of style change */
	type:
		| 'bg'
		| 'text'
		| 'border'
		| 'hoverBg'
		| 'hoverText'
		| 'fontWeight'
		| 'fontStyle'
		| 'textDecoration'
		| 'fontSize'
		| 'bgImage'
		| 'bgSize'
		| 'bgPosition'
		| 'bgRepeat'
	/** Path to the source file where the color class is defined */
	sourcePath?: string
	/** Line number where the color class is defined */
	sourceLine?: number
	/** The source code snippet containing the color class */
	sourceSnippet?: string
}

/**
 * What the edited element was when its edit began. The ID in a change names an element of one render only,
 * so the server reads nothing about the element by it when this is sent.
 */
export interface ChangeOrigin {
	/** Path of the page the element is on. */
	page: string
	tag: string
	text?: string
	variableName?: string
	allowStyling?: boolean
}

export interface ChangePayload {
	cmsId: string
	/** Hash of the file `sourceLine` counts in, as it was when that line was read. */
	sourceFileHash?: string
	origin?: ChangeOrigin
	newValue: string
	/** Original value to find and replace within the source snippet */
	originalValue: string
	/** Path to the source file */
	sourcePath: string
	/** Line number in the source file (for disambiguation) */
	sourceLine: number
	/** The source code snippet containing the text to replace */
	sourceSnippet: string
	/** HTML content when the element contains styled text (spans with Tailwind classes) */
	htmlValue?: string
	childCmsIds?: string[]
	/** The prop the text is written in, for an element marked with one; `sourceSnippet` is then the tag that gives it */
	propName?: string
	/** The items of a list edited as a whole (the entry's `isList`), each as its inner HTML, in order */
	listItems?: string[]
	/** What the server marked each of `listItems` with (`LIST_ITEM_ATTRIBUTE`), empty where it did not */
	listItemMarks?: string[]
	/** The items the list had when the edit began: the server writes only over those */
	originalListItems?: string[]
	/** What those were marked with */
	originalListItemMarks?: string[]
	/** Whether this change contains styled inline text */
	hasStyledContent?: boolean
	/** Image change details when replacing an image */
	imageChange?: {
		newSrc: string
		newAlt?: string
	}
	/** Style class change (colors, text styles, bg images) */
	styleChange?: StyleChangePayload
	/** Attribute changes (for links, forms, etc.) */
	attributeChanges?: AttributeChangePayload[]
}

export interface SaveBatchRequest {
	changes: ChangePayload[]
	meta: {
		source: string
		url: string
	}
}

export interface SaveBatchResponse {
	updated: number
	errors?: Array<{ cmsId: string; error: string }>
}

export interface BlockEditorState {
	isOpen: boolean
	currentComponentId: string | null
	mode: 'edit' | 'add' | 'picker'
}

// Component insertion types
export type InsertPosition = 'before' | 'after'

export interface PendingComponentInsert {
	id: string // Temporary ID for preview
	position: InsertPosition
	referenceComponentId: string // The component we're inserting relative to
	componentName: string
	props: Record<string, any>
	previewElement?: HTMLElement // The DOM element created for preview
}

export interface ComponentInsertRequest {
	position: InsertPosition
	referenceComponentId: string
	componentName: string
	props: Record<string, any>
}

export interface ComponentInsertResponse {
	success: boolean
	insertedId?: string
	error?: string
	diff?: {
		file: string
		before: string
		after: string
	}
}

export interface ComponentInsertOperation {
	position: InsertPosition
	referenceComponentId: string
	componentName: string
	props: Record<string, any>
}

export interface EditorState {
	isEnabled: boolean
	isEditing: boolean
	showingOriginal: boolean
	currentEditingId: string | null
	currentComponentId: string | null
	pendingChanges: Map<string, PendingChange>
	pendingComponentChanges: Map<string, ComponentInstance>
	pendingInserts: Map<string, PendingComponentInsert>
	manifest: CmsManifest
	blockEditor: BlockEditorState
}

// Text styling types for inline Tailwind class application
export interface TextStyleDefinition {
	class: string
	label: string
}

export interface TextStyleCategory {
	[key: string]: TextStyleDefinition
}

// ============================================================================
// Markdown CMS Types
// ============================================================================

export interface BlogFrontmatter {
	title: string
	date: string
	author?: string
	categories?: string[]
	excerpt?: string
	featuredImage?: string
	draft?: boolean
	[key: string]: unknown
}

export interface MarkdownPageEntry {
	filePath: string
	slug: string
	frontmatter: Record<string, unknown>
	content: string
	isDirty: boolean
}

export interface MarkdownEditorState {
	isOpen: boolean
	currentPage: MarkdownPageEntry | null
	activeElementId: string | null
	mode: 'edit' | 'create'
	collectionDefinition?: CollectionDefinition
	createOptions?: {
		collectionName: string
		collectionDefinition: CollectionDefinition
	}
}

export interface MediaItem {
	id: string
	url: string
	/**
	 * A browser-loadable preview, when the source can offer one cheaper than the original —
	 * a CDN transform for a hosted asset. `url` stays the value that goes into the content.
	 */
	thumbnailUrl?: string
	filename: string
	annotation?: string
	contentType: string
	width?: number
	height?: number
	uploadedAt?: string
	folder?: string
}

export type { MediaFolderItem, MediaTypeFilter } from '../media/types.ts'

export interface MediaLibraryState {
	isOpen: boolean
	items: MediaItem[]
	isLoading: boolean
	selectedItem: MediaItem | null
	insertCallback: ((url: string, alt: string) => void) | null
	/** When set, uploads inside the media library route to an Astro `image()` field's entry directory. */
	uploadContext: MediaUploadContext | null
	/** File-input `accept` of the field that opened the library; `null` keeps the library default. */
	accept: string | null
}

export interface CreatePageState {
	isOpen: boolean
	isCreating: boolean
	selectedCollection: string | null
	mode: 'pick' | 'new' | 'duplicate' | 'collection'
}

export interface DeletePageState {
	isOpen: boolean
	isDeleting: boolean
	targetPage: { pathname: string; title?: string } | null
	redirectTo: string
	createRedirect: boolean
}

// Re-export shared page/redirect types from the canonical source
export type {
	AddRedirectRequest,
	CreatePageRequest,
	DeletePageRequest,
	DeleteRedirectRequest,
	DuplicatePageRequest,
	GetRedirectsResponse,
	LayoutInfo,
	PageOperationResponse,
	RedirectOperationResponse,
	RedirectRule,
	UpdateRedirectRequest,
} from '../types.ts'

export interface RedirectsManagerState {
	isOpen: boolean
	rules: RedirectRule[]
	isLoading: boolean
	editingIndex: number | null
}

export interface CollectionsBrowserState {
	isOpen: boolean
	selectedCollection: string | null
}

// API Request/Response types for markdown operations
export interface CreateMarkdownPageRequest {
	/** Collection name (e.g., 'blog', 'services') */
	collection: string
	/** URL-friendly slug for the page */
	slug: string
	/** Page title */
	title: string
	/** Optional frontmatter fields */
	frontmatter?: Partial<BlogFrontmatter>
	/** Optional markdown content */
	content?: string
	/** File extension override for data collections (e.g. 'json', 'yaml') */
	fileExtension?: string
}

export interface CreateMarkdownPageResponse {
	success: boolean
	filePath?: string
	slug?: string
	url?: string
	error?: string
}

export interface UpdateMarkdownPageRequest {
	filePath: string
	frontmatter?: Partial<BlogFrontmatter>
	content?: string
}

export interface UpdateMarkdownPageResponse {
	success: boolean
	commit?: string
	commitMessage?: string
	error?: string
}

export interface MediaUploadResponse {
	success: boolean
	url?: string
	filename?: string
	annotation?: string
	id?: string
	error?: string
}

// ============================================================================
// Confirm Dialog Types
// ============================================================================

export interface ConfirmDialogState {
	isOpen: boolean
	title: string
	message: string
	confirmLabel: string
	cancelLabel: string
	variant: 'danger' | 'warning' | 'info'
	onConfirm: (() => void) | null
	onCancel: (() => void) | null
}

// ============================================================================
// CMS Settings Types
// ============================================================================

export interface CmsSettings {
	showEditableHighlights: boolean
}

// ============================================================================
// SEO Editor Types
// ============================================================================

export interface SeoEditorState {
	isOpen: boolean
}

/** Where a SEO tag was written, and with what value, when its edit began. */
export interface SeoEditSource {
	sourcePath: string
	sourceLine: number
	sourceSnippet: string
	value: string
}

/** Represents a pending SEO field change */
export interface PendingSeoChange {
	source?: SeoEditSource
	/** The SEO element's id */
	id: string
	/** Original value */
	originalValue: string
	/** The value the last save replaced with `originalValue`. The manifest can still have it. */
	savedOver?: string
	/** New value */
	newValue: string
	/** Whether this change is dirty (modified) */
	isDirty: boolean
}

// ============================================================================
// Attribute Editor Types
// ============================================================================

/** Represents a pending attribute change */
export interface PendingAttributeChange {
	element: HTMLElement
	cmsId: string
	/** Original attribute values from manifest */
	originalAttributes: Record<string, Attribute>
	/** Current (possibly modified) attribute values */
	newAttributes: Record<string, Attribute>
	/** Whether this change is dirty */
	isDirty: boolean
}

/** Attribute change payload for API */
export interface AttributeChangePayload {
	/** The attribute name being changed */
	attributeName: string
	/** Old value */
	oldValue: string | undefined
	/** New value */
	newValue: string | undefined
	/** Path to the source file where the attribute is defined */
	sourcePath?: string
	/** Line number where the attribute is defined */
	sourceLine?: number
	/** The source code snippet containing the attribute */
	sourceSnippet?: string
}

/** Editor state for attribute editor */
export interface AttributeEditorState {
	isOpen: boolean
	targetElementId: string | null
	targetRect: ElementRect | null
}

/** Saved attribute edit for storage persistence */
export interface SavedAttributeEdit extends StoredForSource {
	originalAttributes: Record<string, Attribute>
	newAttributes: Record<string, Attribute>
}

/** Saved attribute edits indexed by CMS ID */
export interface SavedAttributeEdits {
	[cmsId: string]: SavedAttributeEdit
}

// ============================================================================
// Undo/Redo Types
// ============================================================================

export interface UndoTextAction {
	type: 'text'
	cmsId: string
	element: HTMLElement
	previousHTML: string
	previousText: string
	currentHTML: string
	currentText: string
	wasDirty: boolean
}

export interface UndoImageAction {
	type: 'image'
	cmsId: string
	element: HTMLImageElement
	previousSrc: string
	previousAlt: string
	currentSrc: string
	currentAlt: string
	wasDirty: boolean
}

export interface UndoColorAction {
	type: 'color'
	cmsId: string
	element: HTMLElement
	previousClassName: string
	currentClassName: string
	previousStyleCssText: string
	currentStyleCssText: string
	previousClasses: Record<string, Attribute>
	currentClasses: Record<string, Attribute>
	wasDirty: boolean
}

export interface UndoAttributeAction {
	type: 'attribute'
	cmsId: string
	element: HTMLElement
	previousAttributes: Record<string, Attribute>
	currentAttributes: Record<string, Attribute>
	wasDirty: boolean
}

export interface UndoSeoAction {
	type: 'seo'
	cmsId: string
	previousValue: string
	currentValue: string
	originalValue: string
	wasDirty: boolean
}

export interface UndoBgImageAction {
	type: 'bgImage'
	cmsId: string
	element: HTMLElement
	previousClassName: string
	currentClassName: string
	previousStyleCssText: string
	currentStyleCssText: string
	previousBgImageClass: string
	currentBgImageClass: string
	previousBgSize: string
	currentBgSize: string
	previousBgPosition: string
	currentBgPosition: string
	previousBgRepeat: string
	currentBgRepeat: string
	wasDirty: boolean
}

export type UndoAction =
	| UndoTextAction
	| UndoImageAction
	| UndoColorAction
	| UndoAttributeAction
	| UndoSeoAction
	| UndoBgImageAction

// ============================================================================
// MDX Component Block Types
// ============================================================================

declare global {
	interface Window {
		NuaCmsConfig?: Partial<CmsConfig>
	}
}
