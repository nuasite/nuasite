import type {
	Attribute,
	AvailableColors,
	AvailableTextStyles,
	BackgroundImageMetadata,
	CollectionDefinition,
	CollectionEntry,
	ComponentDefinition,
	ContentConstraints,
	ImageMetadata,
	LayoutInfo,
	ManifestMetadata,
	PageEntry,
} from '@nuasite/cms-types'

// Structural contract types live in @nuasite/cms-types (the shared wire model).
// Re-exported here so existing `@nuasite/cms` imports keep working unchanged.
export type {
	CollectionDefinition,
	CollectionEntry,
	CollectionEntryInfo,
	ComponentDefinition,
	ComponentProp,
	FieldDefinition,
	FieldHints,
	FieldType,
	MutationResult,
	PathnameSegment,
	PathnameSpec,
} from '@nuasite/cms-types'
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
} from '@nuasite/cms-types'
// Render/manifest model types now live in @nuasite/cms-types (the shared, DOM-free
// wire model). Re-exported here so existing `@nuasite/cms` imports keep working.
export type {
	Attribute,
	AvailableColors,
	AvailableTextStyles,
	BackgroundImageMetadata,
	CmsManifest,
	ComponentInstance,
	ContentConstraints,
	ImageMetadata,
	ManifestEntry,
	ManifestMetadata,
	PageEntry,
	PropLock,
	TailwindColor,
	TextStyleValue,
} from '@nuasite/cms-types'

/** SEO tracking options */
export interface SeoOptions {
	/** Whether to track SEO elements (default: true) */
	trackSeo?: boolean
	/** Whether to mark the page title with a CMS ID (default: true) */
	markTitle?: boolean
	/** Whether to parse JSON-LD structured data (default: true) */
	parseJsonLd?: boolean
}

export interface CmsMarkerOptions {
	attributeName?: string
	includeTags?: string[] | null
	excludeTags?: string[]
	includeEmptyText?: boolean
	generateManifest?: boolean
	manifestFile?: string
	markComponents?: boolean
	componentDirs?: string[]
	/** Directory containing content collections (default: 'src/content') */
	contentDir?: string
	/** SEO tracking options */
	seo?: SeoOptions
}

/** Identifies the (collection, entry, field) destination for an editor upload. */
export interface MediaUploadContext {
	collection: string
	entry: string
	field: string
}

// === SEO Types ===

/** Source tracking information for SEO elements */
export interface SeoSourceInfo {
	/** CMS ID if element was marked for editing */
	id?: string
	/** Path to source file */
	sourcePath: string
	/** Line number in source file (1-indexed) */
	sourceLine: number
	/** Exact source code snippet for matching/replacement */
	sourceSnippet: string
}

/** SEO meta tag with source tracking */
export interface SeoMetaTag extends SeoSourceInfo {
	/** Meta tag name attribute (for name-based meta tags) */
	name?: string
	/** Meta tag property attribute (for Open Graph/Twitter tags) */
	property?: string
	/** Meta tag content value */
	content: string
}

/** Open Graph metadata */
export interface OpenGraphData {
	title?: SeoMetaTag
	description?: SeoMetaTag
	image?: SeoMetaTag
	url?: SeoMetaTag
	type?: SeoMetaTag
	siteName?: SeoMetaTag
}

/** Twitter Card metadata */
export interface TwitterCardData {
	card?: SeoMetaTag
	title?: SeoMetaTag
	description?: SeoMetaTag
	image?: SeoMetaTag
	site?: SeoMetaTag
}

/** JSON-LD structured data entry */
export interface JsonLdEntry extends SeoSourceInfo {
	/** Schema.org @type value */
	type: string
	/** Parsed JSON-LD data */
	data: Record<string, unknown>
}

/** Canonical URL link element */
export interface CanonicalUrl extends SeoSourceInfo {
	/** The canonical URL href value */
	href: string
}

/** Favicon link element */
export interface SeoFavicon extends SeoSourceInfo {
	/** The favicon href value */
	href: string
	/** The type attribute (e.g. "image/png", "image/svg+xml") */
	type?: string
	/** The sizes attribute (e.g. "32x32", "16x16") */
	sizes?: string
	/** The rel value (e.g. "icon", "apple-touch-icon") */
	rel: string
}

/** Page title element with optional CMS ID */
export interface SeoTitle extends SeoSourceInfo {
	/** Title text content */
	content: string
}

/** Meta keywords with parsed array */
export interface SeoKeywords extends SeoSourceInfo {
	/** Raw keywords string */
	content: string
	/** Parsed array of individual keywords */
	keywords: string[]
}

/** Complete SEO data for a page */
export interface PageSeoData {
	/** Page title */
	title?: SeoTitle
	/** Meta description */
	description?: SeoMetaTag
	/** Meta keywords */
	keywords?: SeoKeywords
	/** Canonical URL */
	canonical?: CanonicalUrl
	/** Favicons */
	favicons?: SeoFavicon[]
	/** Open Graph metadata */
	openGraph?: OpenGraphData
	/** Twitter Card metadata */
	twitterCard?: TwitterCardData
	/** Browser theme color (meta name="theme-color") */
	themeColor?: SeoMetaTag
	/** Robots directives (meta name="robots") */
	robots?: SeoMetaTag
	/** JSON-LD structured data blocks */
	jsonLd?: JsonLdEntry[]
}

// ============================================================================
// PostMessage Types (iframe communication)
// ============================================================================

/** Element data sent to parent when a CMS element is hovered/selected */
export interface CmsSelectedElement {
	/** CMS element ID (null for component-only selections) */
	cmsId: string | null
	/** Whether the selected element is a component root */
	isComponent: boolean
	/** Component name if applicable */
	componentName?: string
	/** Component instance ID */
	componentId?: string
	/** HTML tag name */
	tagName?: string
	/** Bounding rect relative to the iframe viewport */
	rect: { x: number; y: number; width: number; height: number } | null

	// --- Manifest entry data (text/image elements) ---

	/** Plain text content */
	text?: string
	/** HTML content with inline styling */
	html?: string
	/** Source file path */
	sourcePath?: string
	/** Line number in source file */
	sourceLine?: number
	/** Parent component ID */
	parentComponentId?: string
	/** Nested CMS element IDs */
	childCmsIds?: string[]
	/** Image metadata for img elements */
	imageMetadata?: ImageMetadata
	/** Background image metadata */
	backgroundImage?: BackgroundImageMetadata
	/** Color classes (bg, text, border, etc.) */
	colorClasses?: Record<string, Attribute>
	/** HTML attributes with source info */
	attributes?: Record<string, Attribute>
	/** Content validation constraints */
	constraints?: ContentConstraints
	/** Whether inline text styling is allowed */
	allowStyling?: boolean
	/** False when the text was never located in source — attributes stay editable, the text doesn't */
	textResolved?: boolean
	/** Collection name if from a content collection */
	collectionName?: string
	/** Collection entry slug */
	collectionSlug?: string
	/** Full element snippet from source */
	sourceSnippet?: string
	/** SHA256 hash of sourceSnippet for conflict detection */
	sourceHash?: string
	/** Stable ID derived from content + context hash */
	stableId?: string
	/** Path to the markdown content file */
	contentPath?: string

	// --- Component instance data ---

	/** Full component instance info (when isComponent is true) */
	component?: {
		name: string
		file: string
		sourcePath: string
		sourceLine: number
		props: Record<string, unknown>
		slots?: Record<string, string>
	}
}

/** Message sent when a CMS element is hovered/selected */
export interface CmsElementSelectedMessage {
	type: 'cms-element-selected'
	element: CmsSelectedElement
}

/** Message sent when no element is hovered */
export interface CmsElementDeselectedMessage {
	type: 'cms-element-deselected'
}

/** Data sent with the cms-ready message when the manifest first loads */
export interface CmsReadyData {
	pathname: string
	pageTitle?: string
	seo?: PageSeoData
	pages?: PageEntry[]
	collectionDefinitions?: Record<string, CollectionDefinition>
	componentDefinitions?: Record<string, ComponentDefinition>
	availableColors?: AvailableColors
	availableTextStyles?: AvailableTextStyles
	metadata?: ManifestMetadata
	/**
	 * What this editor takes from a host, so a host can tell it from an older one that ignores the
	 * messages. `host-controls`: `features.toolbar`, `cms-set-editing`, `cms-save` (answered by
	 * `cms-save-result`), `cms-discard`, `cms-undo`, `cms-redo`, `cms-set-select-mode`, and
	 * `cms-hello` on start. `theme`: `cms-set-theme`. `host-actions`: `cms-open-create-page`,
	 * `cms-open-delete-page`, `cms-open-seo`, `cms-set-highlights` and `cms-next-change`, with the
	 * flags they need in `cms-state-changed`. `host-pages`: `cms-get-layouts`, `cms-check-slug`,
	 * `cms-create-page`, `cms-duplicate-page`, `cms-delete-page` for the host's own page forms.
	 * `host-seo`: `cms-set-seo` for the host's own SEO form. A host shows its own controls only when
	 * the list has `host-controls`, and each of the others only when it has its capability.
	 */
	capabilities?: CmsCapability[]
}

/** A part of the host API an editor understands, listed in `CmsReadyData.capabilities`. */
export type CmsCapability = 'host-controls' | 'theme' | 'host-actions' | 'host-pages' | 'host-seo'

/** Message sent when the CMS manifest has loaded and the editor is ready */
export interface CmsReadyMessage {
	type: 'cms-ready'
	data: CmsReadyData
}

/** Snapshot of editor state sent on every meaningful change */
export interface CmsEditorState {
	isEditing: boolean
	hasChanges: boolean
	dirtyCount: {
		text: number
		image: number
		color: number
		bgImage: number
		attribute: number
		seo: number
		total: number
	}
	canUndo: boolean
	canRedo: boolean
	/** Whether Select Element is on (the toolbar's menu item, or `cms-set-select-mode`) */
	isSelecting: boolean
	/** The editable-highlights setting (`cms-set-highlights`). Outlines are drawn only in edit mode. */
	highlightsVisible: boolean
	/** Whether `cms-open-create-page` opens New Page: the page offers inline editing. */
	canCreatePage: boolean
	/**
	 * Whether `cms-open-delete-page` opens Delete Page for this page. Not on an entry's page when the
	 * host edits entries (`openEntriesInParent`): the host deletes entries itself.
	 */
	canDeletePage: boolean
	/** Whether `cms-open-seo` opens the SEO editor: inline editing, and the page has SEO data. */
	hasSeo: boolean
	/**
	 * Whether a dialog, editor or side panel of the editor is open in the page. The `cms-open-*`
	 * messages are ignored until it closes, so a host disables its menu meanwhile.
	 */
	isDialogOpen: boolean
}

/** Message sent when editor state changes (dirty counts, deployment, editing mode, undo/redo) */
export interface CmsStateChangedMessage {
	type: 'cms-state-changed'
	state: CmsEditorState
}

/** Message sent when the user navigates to a different page (manifest reload) */
export interface CmsPageNavigatedMessage {
	type: 'cms-page-navigated'
	page: {
		pathname: string
		title?: string
	}
}

/**
 * Asks the parent to open a collection entry in its own entry editor. Sent instead of opening the
 * in-page markdown editor when the parent set `openEntriesInParent` (see {@link CmsFeatures}).
 */
export interface CmsOpenEntryMessage {
	type: 'cms-open-entry'
	entry: {
		/** Collection name, as the collection scan (and the sidecar) names it */
		collection: string
		/** Entry slug, as the collection scan (and the sidecar) knows it */
		slug: string
		/** Path to the entry's file relative to the project root */
		sourcePath: string
		/** The page the entry was opened from */
		pathname: string
	}
}

/** All possible CMS postMessage types sent from the editor iframe to the parent */
export type CmsPostMessage =
	| CmsElementSelectedMessage
	| CmsElementDeselectedMessage
	| CmsReadyMessage
	| CmsStateChangedMessage
	| CmsPageNavigatedMessage
	| CmsOpenEntryMessage
	| CmsSaveResultMessage
	| CmsHelloMessage
	| CmsLayoutsMessage
	| CmsSlugCheckedMessage
	| CmsPageResultMessage
	| CmsSeoResultMessage

// ============================================================================
// Host forms: page operations and SEO from the host's own UI
// ============================================================================

/**
 * Why a host's page or SEO request did not go through. `busy`: a save or another request runs, a
 * dialog or panel of the editor is open (`isDialogOpen`), or, for `cms-set-seo`, the page has
 * unsaved SEO changes from the editor. `unavailable`: the page does not offer it (see
 * `cms-state-changed`). `invalid`: a field is missing or malformed. `exists`: a page already has
 * that address. `not-found`: the source page or an SEO field is not there. `page-changed`: the
 * frame is on another page than the `pathname` the request was meant for. `failed`: the server
 * refused it or could not be reached (`error` says why, in English).
 */
export type CmsHostFormErrorCode = 'busy' | 'unavailable' | 'invalid' | 'exists' | 'not-found' | 'page-changed' | 'failed'

/** Message sent from parent for the site's layouts, which a new page can use. Answered by `cms-layouts`. */
export interface CmsGetLayoutsMessage {
	type: 'cms-get-layouts'
	requestId?: string
}

/** The answer to `cms-get-layouts`. With `code: 'failed'` the server could not list them and `layouts` is empty. */
export interface CmsLayoutsMessage {
	type: 'cms-layouts'
	requestId?: string
	layouts: LayoutInfo[]
	code?: 'failed'
	error?: string
}

/** Message sent from parent to check whether a page address is taken. Answered by `cms-slug-checked`. */
export interface CmsCheckSlugMessage {
	type: 'cms-check-slug'
	slug: string
	requestId?: string
}

/**
 * The answer to `cms-check-slug`: the address the page would get (`slug` as the server normalizes it)
 * and whether it is taken. With `code: 'failed'` the server could not say: the address is unknown,
 * not free, whatever `exists` holds.
 */
export interface CmsSlugCheckedMessage {
	type: 'cms-slug-checked'
	requestId?: string
	slug: string
	normalized: string
	exists: boolean
	code?: 'failed'
	error?: string
}

/**
 * Message sent from parent to create a page under `src/pages`. `slug` may be nested (`blog/news`);
 * the server normalizes it (lower case, no diacritics, no leading slash) and derives it from `title`
 * when left out. `layoutPath` is one of `cms-layouts`, or `null` for a page with no layout; left
 * out, the page gets the site's first layout (none when the site has none). Answered by
 * `cms-page-result` once the new page responds.
 */
export interface CmsCreatePageMessage {
	type: 'cms-create-page'
	title: string
	slug?: string
	layoutPath?: string | null
	requestId?: string
}

/**
 * Message sent from parent to copy a page to a new address. `source` is the pathname of one of the
 * site's pages (`cms-ready`'s `pages`), the page in the frame when left out. Send it: without it the
 * copy is of whatever page the frame shows when the message arrives. `createRedirect` adds a
 * redirect from the source to the copy. Answered by `cms-page-result`.
 */
export interface CmsDuplicatePageMessage {
	type: 'cms-duplicate-page'
	slug: string
	title?: string
	source?: string
	createRedirect?: boolean
	requestId?: string
}

/**
 * Message sent from parent to delete the page in the frame (never another one). `pathname` is the
 * page the user confirmed, as `cms-ready` or `cms-page-navigated` reported it: when the frame has
 * moved on since, the answer is `page-changed` and nothing is deleted. With `redirectTo`, a path on
 * the site, a redirect from the deleted page to it is added. Answered by `cms-page-result`.
 */
export interface CmsDeletePageMessage {
	type: 'cms-delete-page'
	pathname: string
	redirectTo?: string
	requestId?: string
}

/**
 * The answer to `cms-create-page`, `cms-duplicate-page` and `cms-delete-page`. On success `url` is
 * where the host takes the frame: the new page, or after a delete the redirect target or `/`. The
 * editor does not navigate itself.
 */
export interface CmsPageResultMessage {
	type: 'cms-page-result'
	action: 'create' | 'duplicate' | 'delete'
	requestId?: string
	success: boolean
	url?: string
	code?: CmsHostFormErrorCode
	error?: string
}

/**
 * Message sent from parent to change the page's SEO tags. Each change names a field by the `id` it
 * has in `cms-ready`'s `seo` (`seo.title.id`, `seo.openGraph.image.id`, …); only tags the page
 * already has can change, none is added, and only those written out in a source file (with a
 * `sourcePath`), not computed ones such as `<title>{title}</title>`. `pathname` is the page the form
 * was opened for, as for `cms-delete-page`: ids repeat from page to page, so a request for another
 * page answers `page-changed`. The change is written at once: it is no pending edit, so `cms-save`,
 * `cms-undo` and `cms-discard` do not touch it. Answered by `cms-seo-result`.
 */
export interface CmsSetSeoMessage {
	type: 'cms-set-seo'
	pathname: string
	changes: Array<{ id: string; value: string }>
	requestId?: string
}

/**
 * The answer to `cms-set-seo`. On success `seo` is the page's SEO data with the new values; the page
 * also reloads after the source changes and sends a fresh `cms-ready`.
 */
export interface CmsSeoResultMessage {
	type: 'cms-seo-result'
	requestId?: string
	success: boolean
	updated: number
	seo?: PageSeoData
	code?: CmsHostFormErrorCode
	errors?: string[]
}

// ============================================================================
// Feature Flags
// ============================================================================

export interface CmsFeatures {
	selectElement?: boolean
	/**
	 * The floating toolbar in the page (Edit Page, Save, Discard, the menu). Defaults to shown. When
	 * `false`, the page shows no CMS controls of its own until edit mode is on, and then only what
	 * edits in place (outlines, the text toolbar, item controls, editors it opens); the host drives
	 * the rest with `cms-set-editing`, `cms-save`, `cms-discard`, `cms-undo` and `cms-redo`, and
	 * follows `cms-state-changed`.
	 */
	toolbar?: boolean
	/**
	 * Controls the in-preview collection browser/management UI (browse collections,
	 * list/open entries). Defaults to enabled. When `false`, the widget hides this
	 * UI because collection editing is owned elsewhere (e.g. the hosted platform's
	 * Collections tab); inline text/image/color editing stays unaffected.
	 */
	collectionManagement?: boolean
	/**
	 * In-page editing. Defaults to enabled. When `false`, the widget offers nothing that edits:
	 * no Edit Page (inline text, image, color, attribute and component editing), no markdown
	 * entry editor, no New/Delete Page, SEO, redirects or media library. An edit mode already
	 * running (e.g. restored after a reload) is stopped and its editors closed.
	 *
	 * The widget keeps doing what a host's preview relies on: it still posts `cms-ready`,
	 * `cms-page-navigated` and `cms-state-changed`, and with `selectElement` the user can still
	 * pick an element for the host. With `openEntriesInParent`, an entry's page still offers
	 * Edit Content, which hands the entry to the host.
	 */
	inlineEditing?: boolean
	/**
	 * Entry editing is owned by the host. Defaults to `false`. When `true`, whatever would edit an
	 * entry of a content collection in the page posts `cms-open-entry` to the parent window
	 * instead, so there is one editor for those entries, the host's:
	 *
	 * - Edit Content, a markdown editor open when the flag arrives, and a markdown draft or entry
	 *   navigation of the page's entry restored after a reload;
	 * - in edit mode, the markdown body, every field read from an entry's file (frontmatter texts,
	 *   images) and references (handing over the entry whose field holds the reference), which are
	 *   not editable in the page then. Unsaved page edits of those fields are dropped.
	 *
	 * Entries of data (JSON/YAML) and hidden collections stay editable in the page. Edit Page on an
	 * entry's page starts edit mode as on any other page, so layout texts (header, footer, anything
	 * from .astro components or files outside the collections) stay editable in the page. New Page
	 * and the collection browser offer no new entry of a content collection, and an entry's page no
	 * Delete Page.
	 */
	openEntriesInParent?: boolean
}

// ============================================================================
// Inbound messages (parent → editor iframe)
// ============================================================================

/** Message sent from parent to deselect the currently selected element/component */
export interface CmsDeselectElementMessage {
	type: 'cms-deselect-element'
}

export interface CmsSetFeaturesMessage {
	type: 'cms-set-features'
	features: CmsFeatures
}

/** Message sent from parent to open the redirects manager, e.g. from the host's own navigation */
export interface CmsOpenRedirectsMessage {
	type: 'cms-open-redirects'
}

/**
 * Message sent from parent to start or stop edit mode, as the toolbar's Edit Page and Done do.
 * Starting does nothing where the page offers no inline editing; stopping keeps unsaved edits
 * (they are restored when edit mode starts again), as Done does.
 */
export interface CmsSetEditingMessage {
	type: 'cms-set-editing'
	editing: boolean
}

/** Message sent from parent to save every pending edit; the editor answers with `cms-save-result`. */
export interface CmsSaveMessage {
	type: 'cms-save'
}

/** Message sent from parent to discard every pending edit, as the toolbar's Discard does. */
export interface CmsDiscardMessage {
	type: 'cms-discard'
}

/** Message sent from parent to undo or redo the last edit, as Cmd+Z and Cmd+Shift+Z do. */
export interface CmsHistoryMessage {
	type: 'cms-undo' | 'cms-redo'
}

/**
 * Message sent from parent to enter or leave Select Element, as the toolbar menu's item does.
 * Ignored unless the `selectElement` feature is on. `cms-state-changed` reports it as `isSelecting`.
 */
export interface CmsSetSelectModeMessage {
	type: 'cms-set-select-mode'
	selecting: boolean
}

/**
 * Message sent from parent to restyle the editor's own controls, so they match the host. `preset`
 * names a built-in theme (`soft`, `brutalist`, `minimal`, `neutral`); `theme` overrides its values:
 * colors as hex (`primary`, `secondary`, `background`, `card`, `text`, `textMuted`, `dark`),
 * `borderRadius` (`sharp`, `soft`, `rounded`), `shadowStyle` (`none`, `soft`, `brutalist`) and
 * `fontFamily`. Values of any other form are ignored. The site's own styles are not touched.
 */
export interface CmsSetThemeMessage {
	type: 'cms-set-theme'
	preset?: string
	theme?: Record<string, unknown>
}

/**
 * Message sent from parent to open one of the editor's dialogs, as the toolbar's menu does: New Page,
 * Delete Page (for the page in the frame) or the SEO editor. Ignored where `cms-state-changed` says
 * the action is not available (`canCreatePage`, `canDeletePage`, `hasSeo`), while a save runs, and
 * while a dialog, editor or panel is open (`isDialogOpen`).
 */
export interface CmsOpenDialogMessage {
	type: 'cms-open-create-page' | 'cms-open-delete-page' | 'cms-open-seo'
}

/**
 * Message sent from parent to show or hide the outlines of editable elements, as the toolbar's Show
 * Outlines does. Kept in the editor's settings; outlines are drawn only in edit mode.
 */
export interface CmsSetHighlightsMessage {
	type: 'cms-set-highlights'
	visible: boolean
}

/** Message sent from parent to scroll to the next unsaved change, as the toolbar's arrow does. */
export interface CmsNextChangeMessage {
	type: 'cms-next-change'
}

/** All possible CMS postMessage types sent from the parent to the editor iframe */
export type CmsInboundMessage =
	| CmsDeselectElementMessage
	| CmsSetFeaturesMessage
	| CmsOpenRedirectsMessage
	| CmsOpenDialogMessage
	| CmsSetHighlightsMessage
	| CmsNextChangeMessage
	| CmsGetLayoutsMessage
	| CmsCheckSlugMessage
	| CmsCreatePageMessage
	| CmsDuplicatePageMessage
	| CmsDeletePageMessage
	| CmsSetSeoMessage
	| CmsSetEditingMessage
	| CmsSaveMessage
	| CmsDiscardMessage
	| CmsHistoryMessage
	| CmsSetSelectModeMessage
	| CmsSetThemeMessage

/**
 * Sent to the host as soon as the editor starts in a document, before the manifest loads (and on a
 * page whose manifest has no entries, which sends no `cms-ready`). A host resets what it knows of the
 * previous document and sends its features and theme right away, so the toolbar it hides never shows.
 * A document that sent no `cms-hello` by the frame's `load` event has no editor.
 */
export interface CmsHelloMessage {
	type: 'cms-hello'
	capabilities: CmsCapability[]
}

/** Message sent to the parent when a save it asked for with `cms-save` ends */
export interface CmsSaveResultMessage {
	type: 'cms-save-result'
	success: boolean
	/** How many edits were written */
	updated: number
	/** The edits the server refused, and why */
	errors?: string[]
}

// Page & Redirect operation request/response types now live in @nuasite/cms-types
// and are re-exported at the top of this file.
