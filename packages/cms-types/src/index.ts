/**
 * Shared structural contract types for the Nua CMS.
 *
 * These describe the *data/structure* half of the CMS — collections, fields,
 * entries, page/redirect operations and the media storage adapter. They are
 * framework-agnostic (no Astro, Vite, manifest or SEO coupling) and are reused
 * 1:1 as the wire model across cms-core, the sidecar and the hosted platform.
 *
 * Render/manifest/SEO types (ManifestEntry, CmsManifest, SeoOptions, color/text
 * style types, ComponentInstance) intentionally stay in `@nuasite/cms`.
 */

// ============================================================================
// Fields & Collections
// ============================================================================

/** Canonical list of field types for collection schema inference. Single source of truth for `FieldType`. */
export const FIELD_TYPES = [
	'text',
	'textarea',
	'markdown',
	'date',
	'datetime',
	'time',
	'year',
	'month',
	'boolean',
	'number',
	'image',
	'file',
	'video',
	'url',
	'email',
	'tel',
	'color',
	'select',
	'array',
	'object',
	'reference',
] as const

/** Field types for collection schema inference */
export type FieldType = (typeof FIELD_TYPES)[number]

/** Runtime guard: whether a string is a known `FieldType`. */
export function isFieldType(value: string): value is FieldType {
	return (FIELD_TYPES as readonly string[]).includes(value)
}

/** The file types a `video` field uploads by default — the two every browser plays in `<video>`. */
export const VIDEO_UPLOAD_ACCEPT = 'video/mp4,video/webm'

/**
 * Named transforms a derived field may apply to its source value. A fixed set, not
 * arbitrary functions: the content config is read *statically* through its AST, so a
 * function value could never be evaluated — only a name can cross that boundary.
 *
 * - `slugifyHref` — `slugifyHref()`, the default: `"Aktuálně z nezisku"` → `"/aktualne-z-nezisku"`.
 * - `slug` — `slugify()`, same fold without the leading slash: `"aktualne-z-nezisku"`.
 * - `copy` — identity, the source value 1:1.
 */
export const DERIVED_TRANSFORMS = ['slugifyHref', 'slug', 'copy'] as const

/** Named transform applied to a derived field's source value. */
export type DerivedTransform = (typeof DERIVED_TRANSFORMS)[number]

/** Runtime guard: whether a string names a known `DerivedTransform`. */
export function isDerivedTransform(value: string): value is DerivedTransform {
	return (DERIVED_TRANSFORMS as readonly string[]).includes(value)
}

/** Editor hints for enhanced field rendering (extracted from `n.*()` options in content config) */
export interface FieldHints {
	min?: number | string
	max?: number | string
	step?: number
	placeholder?: string
	maxLength?: number
	minLength?: number
	rows?: number
	accept?: string
}

/** Ready-made content for a new section, as the section picker offers it. */
export interface SectionPreset {
	/** Shown in the picker; the section type's own label when absent. */
	label?: string
	/** The section's fields, without `type`. */
	values: Record<string, unknown>
}

/** One type of section a page may be put together from, declared with `n.section(…)`. */
export interface SectionTypeDefinition {
	/** The `type` its sections carry in the content file. */
	type: string
	label?: string
	description?: string
	/** Address of a picture of the section, for the picker. */
	preview?: string
	fields: FieldDefinition[]
	presets?: SectionPreset[]
}

/** Definition of a single field in a collection's schema */
export interface FieldDefinition {
	/** Field name as it appears in frontmatter */
	name: string
	/** Inferred or specified field type */
	type: FieldType
	/** Whether the field is required (present in all entries) */
	required: boolean
	/**
	 * The `required` above was *declared*: the scan read in the content config that a missing key is refused. Absent on a
	 * required field means it was inferred from the entries ("present in every one scanned") or that its schema could not
	 * be read here, so a form must not refuse a save over it.
	 */
	requiredDeclared?: boolean
	/** Default value for the field */
	defaultValue?: unknown
	/** Options for 'select' type fields */
	options?: string[]
	/**
	 * The `options` are a *closed* set the field is declared with (`z.enum([…])` /
	 * `n.enum([…])`), not suggestions. Editors must refuse to write a value outside the
	 * list. Absent (the default) means the options were inferred from existing entries and
	 * are only a convenience — free text stays valid there, otherwise one typo in the data
	 * would become the schema.
	 *
	 * Closedness governs *new writes* only: a value already stored in an entry (older data,
	 * a renamed enum member) must still be offered and must never be rewritten just because
	 * the editor opened the entry.
	 */
	optionsClosed?: boolean
	/** Item type for 'array' fields */
	itemType?: FieldType
	/** Nested fields for 'object' type */
	fields?: FieldDefinition[]
	/**
	 * Set on an array declared with `n.sections({ … })`: the types its items may have. An item says
	 * which one it is in its `type` key, and its fields are that type's, so `fields` is not set.
	 */
	sections?: SectionTypeDefinition[]
	/** Sample values seen across entries */
	examples?: unknown[]
	/** Where the field renders in the editor UI */
	position?: 'sidebar' | 'header'
	/**
	 * The `position` above was *declared* — a `@position` directive, or `n.text({ position, sidebar })`
	 * in the content config. Absent (the default) means the scanner picked it: `'sidebar'` for an
	 * image, a boolean, or a name in its well-known list (`title`, `date`, `cover`, `author`, …).
	 *
	 * The two are the same value on the wire and mean opposite things to a layout. A scanner
	 * default is a guess a better rule may override — the entry's headline is hoisted out of the
	 * side column for exactly that reason. A declared one is the author's answer, and a layout
	 * that overrides it is a layout ignoring the only instruction it was given.
	 */
	positionDeclared?: boolean
	/** Group name for visual grouping with section headers */
	group?: string
	/** Human label shown instead of the raw field name. */
	label?: string
	/** Helper text shown under the field's label. */
	help?: string
	/** Column span in the editor's field grid. `half` lets two fields share a row. */
	width?: 'full' | 'half'
	/** Explicit ordering weight within a column/section (lower comes first). */
	order?: number
	/** Referenced collection name for 'reference' type fields */
	collection?: string
	/** Hide from the editor UI (e.g. derived/computed fields) */
	hidden?: boolean
	/**
	 * Source field name this field is derived from (e.g. categoryHref derived from category).
	 *
	 * Stays a plain string even though the authoring syntax also accepts
	 * `{ field, transform }` — the dash and other consumers already read this key, and the
	 * transform rides alongside in `derivedTransform` instead of reshaping the wire model.
	 */
	derivedFrom?: string
	/** Transform applied to the source value when recomputing. Absent means `slugifyHref`. */
	derivedTransform?: DerivedTransform
	/**
	 * The `derivedFrom` above was *declared* in the content config (`n.text({ derivedFrom: … })`),
	 * not guessed. Absent (the default) means the scanner inferred it: a name ending in
	 * href/url/link/slug/path next to a sibling whose slugified values matched, over at most
	 * three sampled entries.
	 *
	 * The difference decides who owns the value. Only a declared derivation is recomputed on
	 * write, so only there is the field genuinely computed rather than filled in — that is what
	 * lets a form stop demanding it. An inferred one is a coincidence until proven otherwise:
	 * nothing recomputes it, so a required one is still the user's to fill, and treating it as
	 * computed would silently drop the only validation standing between a typo and the data.
	 */
	derivedDeclared?: boolean
	/** Editor hints for enhanced field rendering */
	hints?: FieldHints
	/** True when the field uses Astro's `image()` schema (entry-relative paths through astro:assets). */
	astroImage?: boolean
	/** Semantic role used by the editor UI to position special fields without name matching.
	 *  - `publish-toggle`: boolean controlling whether the entry is published (e.g. `draft`, `isDraft`, `published`).
	 *  - `publish-date`: the publish/release date field (e.g. `date`, `publishDate`, `publishedAt`). */
	role?: 'publish-toggle' | 'publish-date'
	/**
	 * For an `image` field: the sibling text field that holds its alt text, `coverAlt` next to
	 * `cover`. An editor shows it together with the image instead of as a field of its own. The
	 * pairing only names a field the schema already has — the site's template still has to read it.
	 */
	altField?: string
}

/**
 * One segment of a declarative page-URL rule for a collection entry.
 *
 * - `{ field }` resolves to the value of `data[field]`; when `map` contains that
 *   value the mapped replacement is used, otherwise the value passes through.
 * - `{ literal }` is a fixed path segment.
 */
export type PathnameSegment =
	| { field: string; map?: Record<string, string> }
	| { literal: string }

/**
 * Declarative rule for composing an entry's page URL from its frontmatter,
 * authored via `defineCmsCollection({ cms: { pathname: [...] } })`. Segments are
 * joined with `/`, prefixed with a single leading `/`, and any trailing slash is
 * stripped. When any `{ field }` segment's value is missing or not a string the
 * whole rule yields `undefined`.
 */
export type PathnameSpec = PathnameSegment[]

/** One named section of an entry form, grouping a set of fields by name. */
export interface CollectionLayoutSection {
	/** Section heading (also the tab label when `display: 'tabs'`). */
	title: string
	/** Field names placed in this section, in order. */
	fields: string[]
	/** Render the section collapsed by default (ignored for tabs). */
	collapsed?: boolean
}

/**
 * Declarative form layout for a collection's entry editor, authored via
 * `defineCmsCollection({ cms: { … } })`. When absent the editor derives a layout
 * from per-field metadata + heuristics.
 */
export interface CollectionLayout {
	/** Stack the sections (`sections`, default) or show them as tabs (`tabs`). */
	display?: 'sections' | 'tabs'
	/** Field names pinned to the editor's side column. */
	sidebar?: string[]
	/** Ordered main-column sections. Fields not listed fall into a trailing default section. */
	sections?: CollectionLayoutSection[]
	/** Declarative rule for composing each entry's page URL from its frontmatter fields. */
	pathname?: PathnameSpec
	/**
	 * Field name an entry is listed under in the CMS browser and reference pickers.
	 * Overrides the `title` → `name` → `label` fallback chain.
	 */
	titleField?: string
	/**
	 * The collection has no page of its own — its entries are rendered as fragments of
	 * other pages (teasers, tags, testimonials). Suppresses every heuristic that would
	 * otherwise invent an entry URL, so entries keep `pathname: undefined` instead of
	 * pointing at a route that doesn't exist. Mutually exclusive with `pathname`.
	 */
	fragment?: true
	/**
	 * Pathname of a page a `fragment` collection is rendered into (e.g. `/aktualne`),
	 * used as the entries' preview target. Never a URL claim: the page keeps belonging
	 * to whatever really renders it. Ignored without `fragment`.
	 */
	previewOf?: string
	/** Display label of the collection. Overrides the name-derived default (`pripady-pripady` → "Pripady Pripady"). */
	label?: string
	/**
	 * Leave the collection out of collection browsers. It stays fully resolvable — reference
	 * pickers, entry routes and the scan still see it. Only the literal `true` hides it; `false`
	 * is accepted so a config can spell out the default, and the scan carries it as absent.
	 */
	hidden?: boolean
	/** Position in collection browsers — lower comes first. Collections without one follow all ordered ones. */
	order?: number
	/** Section heading the collection is listed under in collection browsers. */
	group?: string
	/**
	 * The collection is one file: site settings, a footer, the copy of one page. Its loader
	 * matches a single entry, so an editor can open it instead of listing the collection
	 * (the built-in collection browsers do not do that yet).
	 * `defineCmsSingleton` sets it; only the literal `true` counts.
	 */
	singleton?: boolean
}

/** Per-entry metadata for collection browsing */
export interface CollectionEntryInfo {
	slug: string
	title?: string
	sourcePath: string
	draft?: boolean
	/** URL pathname of the rendered page for this entry */
	pathname?: string
	/**
	 * Where to preview an entry that has no page of its own — the `previewOf` page of a
	 * `fragment` collection. Deliberately separate from `pathname`: the entry is shown
	 * on that page but does not own it.
	 */
	previewPathname?: string
	/** Full entry data for data collections (JSON/YAML) */
	data?: Record<string, unknown>
}

/** Definition of a content collection with inferred schema */
export interface CollectionDefinition {
	/** Collection identifier (directory name) */
	name: string
	/**
	 * Human-readable label for the collection. From a scan it is
	 * `defineCmsCollection({ cms: { label } })` when declared, otherwise derived from the name.
	 * The `@nuasite/cms` integration lays `nua.cms.collections[name].label` from the Astro
	 * config over that, so in what it serves (the in-page editor, the local `/_nua/admin`) the
	 * Astro-config label wins; a standalone sidecar never sees it.
	 */
	label: string
	/** Path to the collection directory */
	path: string
	/** Number of entries in the collection */
	entryCount: number
	/** Inferred field definitions */
	fields: FieldDefinition[]
	/** Whether the collection has draft support */
	supportsDraft?: boolean
	/** Collection type: 'content' for markdown, 'data' for JSON/YAML */
	type?: 'content' | 'data'
	/** File extension used by entries */
	fileExtension: 'md' | 'mdx' | 'json' | 'yaml' | 'yml'
	/** Per-entry metadata for browsing */
	entries?: CollectionEntryInfo[]
	/** Frontmatter field name to sort entries by (detected from `.orderBy()` in content config) */
	orderBy?: string
	/** Sort direction for orderBy field */
	orderDirection?: 'asc' | 'desc'
	/**
	 * Name of the collection this one is nested under in the CMS browser, when it shares a base
	 * directory with another collection (e.g. a nested `*​/otazky/*` collection grouped under the
	 * `*​/index.md` collection at the same base). Purely presentational grouping.
	 */
	parentCollection?: string
	/** Declarative entry-form layout (sections/tabs/sidebar), from `defineCmsCollection`. */
	layout?: CollectionLayout
	/**
	 * Declarative rule for composing each entry's page URL from its frontmatter,
	 * from `defineCmsCollection({ cms: { pathname } })`. When present, it is the
	 * highest-priority source for an entry's `pathname` in the manifest.
	 */
	pathname?: PathnameSpec
	/**
	 * Field an entry's browse title is read from, from
	 * `defineCmsCollection({ cms: { titleField } })`. When present it wins over the
	 * `title` → `name` → `label` fallback chain used otherwise.
	 */
	titleField?: string
	/**
	 * The collection has no page of its own, from `defineCmsCollection({ cms: { fragment } })`.
	 * Entries keep `pathname: undefined` — no route prefix, declared site path or rendered
	 * page may fabricate one.
	 */
	fragment?: true
	/**
	 * Page a `fragment` collection renders into, from
	 * `defineCmsCollection({ cms: { previewOf } })`. Surfaces on entries as
	 * `previewPathname`; never claims the page as the entry's own.
	 */
	previewOf?: string
	/**
	 * The collection is left out of collection browsers, from
	 * `defineCmsCollection({ cms: { hidden } })`. A presentation flag only: the definition is
	 * still served, so reference pickers and entry routes keep resolving it.
	 */
	hidden?: true
	/**
	 * Position in collection browsers, from `defineCmsCollection({ cms: { order } })` — lower
	 * comes first, and collections without one follow all ordered ones.
	 */
	order?: number
	/** Section heading the collection is listed under, from `defineCmsCollection({ cms: { group } })`. */
	group?: string
	/**
	 * The collection is one file with one entry, declared with `defineCmsSingleton` (or
	 * `defineCmsCollection({ cms: { singleton: true } })`). Its entry is `entries[0]`: read and
	 * write it through the ordinary entry routes with that slug.
	 */
	singleton?: true
}

/** Represents a content collection entry (markdown file) */
export interface CollectionEntry {
	/** Collection name (e.g., 'services', 'blog') */
	collectionName: string
	/** Entry slug (e.g., '3d-tisk') */
	collectionSlug: string
	/** Path to the markdown file relative to project root */
	sourcePath: string
	/** Frontmatter fields with their values and line numbers */
	frontmatter: Record<string, { value: string; line: number }>
	/** Full markdown body content */
	body: string
	/** Line number where body starts (1-indexed) */
	bodyStartLine: number
	/** ID of the wrapper element containing the rendered markdown */
	wrapperId?: string
	/**
	 * Hash of the file this entry was read from: send it as `baseHash` with the next write, which is
	 * refused with `409` when the file changed since. Absent from servers that predate it.
	 */
	sourceHash?: string
}

// ============================================================================
// Collection scan report
// ============================================================================

/**
 * Why a collection is listed in `CollectionScanReport.unresolved`. Later versions may add
 * reasons: a consumer that meets a value it does not know must treat the collection as not
 * vouched for, the same as any listed one, and never skip the item.
 *
 * The reason says what the scan knows, not whether the collection is among the scanned
 * ones: a content directory of the declared name is scanned whatever the loader says, so a
 * collection can be both. Look the name up to find out.
 *
 * - `unsupported-loader`: the scan cannot tell what the collection loads, so it cannot vouch
 *   for it. Its `loader` is not a `glob()` with a `base` it can look under and a `pattern`
 *   it can read (a `file()` loader, a custom loader, a helper call, a spread among the
 *   options, a base Astro resolves to another directory than the path spells, a name the
 *   config mentions in a way that may change what it holds), or the pattern is one the
 *   scan does not run the way Astro does while a file under the `base` is not an entry of
 *   the scan.
 * - `scan-failed`: reading the collection, or looking where its loader loads from, threw,
 *   or would have meant listing more directories behind symbolic links than the report
 *   reads for one collection, or following a symbolic link out of the project root.
 * - `unlisted-entries`: files the collection is known to load are not entries of the scan.
 *   They could not be read or parsed, or the scan does not take them for entries: a format
 *   other than md, mdx, json or yaml, a path with a segment starting with `_`, a file nested
 *   deeper than the scan reads a content directory, a file behind a symbolic link, or a
 *   declaration the scan does not follow.
 */
export type UnresolvedCollectionReason = 'unsupported-loader' | 'scan-failed' | 'unlisted-entries'

/** A collection the scan cannot vouch for, with what is statically known about where its files are. */
export interface UnresolvedCollection {
	/**
	 * Collection name: its key in the content config's `collections`, or the directory name
	 * for a content directory the config does not declare.
	 */
	name: string
	reason: UnresolvedCollectionReason
	/**
	 * Directory the collection's files are under, relative to the project root: the glob
	 * loader's `base` when it is a literal (`.` when it names none), otherwise the content
	 * directory the scan read.
	 */
	base?: string
	/** The glob loader's `pattern`, when it is a literal. */
	pattern?: string
	/** The file a `file()` loader reads, relative to the project root, when its path is a literal. */
	file?: string
}

/**
 * What a collection scan could not vouch for. It travels next to the scanned collections
 * (the sidecar's `GET /project` serves it as `collectionScan`) and describes that same scan.
 *
 * It compares the scan with what Astro 6 loads under nua's defaults, which set
 * `legacy.collectionsBackwardsCompat`: a declaration without a loader, and a content
 * directory nothing declares, are collections there.
 *
 * Absent and empty mean different things. A missing report says the server does not report
 * (it predates this type, or could not build one): nothing is known about what it left out.
 * A report with an empty `unresolved` and a `contentConfig` of `ok` or `missing` says that,
 * within the limits listed in the `@nuasite/cms-sidecar` README, every entry file Astro
 * loads into a collection is an entry of some scanned collection.
 * The files counted as entry files are those ending in md, mdx, json, yaml, yml or toml,
 * which Astro's glob loads, and in mdoc, markdown, mdown, mkdn, mkd or mdwn, in any case,
 * which it loads only with an integration: counting too many makes a report, never a miss.
 */
export interface CollectionScanReport {
	/**
	 * How much of the content config the scan could read. The reader looks at
	 * `src/content.config.ts` and `src/content/config.ts`.
	 *
	 * - `ok`: read, and every key of its `collections` export is known.
	 * - `missing`: no content config was found: none of Astro's names exists under `src`,
	 *   and none under the directory the Astro config's `srcDir` names, where it names one.
	 *   Astro loads no collections without one, so there is nothing the scan could have left
	 *   out, whatever content directories it lists.
	 * - `unreadable`: a content config exists, or may exist, and none of it was read: it does
	 *   not parse, it is a `.js`, `.mjs` or `.mts` file, or it is under a `srcDir` other than
	 *   `src`. Also when where Astro loads content from cannot be told from the code of the
	 *   Astro config: a `srcDir` that is not a plain string, two that disagree, one that leads
	 *   out of the project, or a `root` other than the project root. What is declared is
	 *   unknown.
	 * - `partial`: read, but not all of what it declares is known: the `collections` export
	 *   is not an object literal (built by a call, re-exported from another module), the
	 *   literal has a spread, a `__proto__` or a computed key that is not a string in it, the
	 *   file mentions `collections` in a way that may add to it or imports a content config
	 *   (which may be itself), or the project has two content
	 *   config files and the one that was read need not be the one Astro uses, or the reader
	 *   could not make out the declarations at all. `unresolved` covers the names that could
	 *   be read; others may exist.
	 *
	 * Later versions may add values. Only `ok` and `missing` are an all-clear: a consumer that
	 * meets a value it does not know must read it as "not vouched for", like `unreadable`.
	 */
	contentConfig: 'ok' | 'missing' | 'unreadable' | 'partial'
	/**
	 * Collections the scan cannot vouch for, sorted by name. A declared collection that loads
	 * no entry files is not listed: there is nothing of it to leave out.
	 */
	unresolved: UnresolvedCollection[]
}

// ============================================================================
// Mutation result
// ============================================================================

/** Result of a content/structure mutation. */
export interface MutationResult {
	success: boolean
	/** Touched file, for targeted HMR/invalidate. */
	sourcePath?: string
	/** Hash after write, for optimistic concurrency. */
	sourceHash?: string
	/** Page URL for the entry, when known. */
	pathname?: string
	error?: string
}

// ============================================================================
// Component definitions
// ============================================================================

export interface ComponentProp {
	name: string
	type: string
	required: boolean
	defaultValue?: string
	description?: string
}

export interface ComponentDefinition {
	name: string
	file: string
	props: ComponentProp[]
	description?: string
	slots?: string[]
	previewUrl?: string
	/** Viewport width (in px) used to render the preview iframe (default: 1280) */
	previewWidth?: number
}

// ============================================================================
// Project CMS config
// ============================================================================

/** One project-defined bullet-list style exposed to headless editors. */
export interface CmsListStyle {
	label: string
	class: string
}

/** Project-level CMS config safe to expose through the headless API. */
export interface CmsConfig {
	listStyles?: CmsListStyle[]
	/**
	 * The project's language: `cmsConfig.locale` where the Astro config passes the CMS its
	 * options (the `nua.cms` block, or `nuaCms({ … })` / `nua({ cms: { … } })` in
	 * `integrations`), otherwise Astro's `i18n.defaultLocale` — absent when the project
	 * declares neither as a string literal. It is what a collection browser passes to `resolveCollectionNav` so
	 * labels are compared in the project's language rather than the viewer's. Served as
	 * declared, so it is not guaranteed to be a BCP 47 tag (Astro accepts a path like `'spanish'`).
	 */
	locale?: string
	/**
	 * Which elements of a page the inline editor offers, from `cmsConfig.editing` read the same
	 * way as `locale`. Absent means `'auto'`.
	 */
	editing?: EditingMode
}

/**
 * Which elements of a page the inline editor offers.
 * - `'auto'`: every text and image it can trace back to a source, found by matching (the default).
 * - `'mixed'`: the same, and elements marked with `data-nua-field` are edited through their field address.
 * - `'explicit'`: only elements marked with `data-nua-field` or `data-nua-prop` (and components) are editable.
 *
 * An element marked with `data-nua-prop` is edited through its component's prop in each of them.
 */
export type EditingMode = 'auto' | 'mixed' | 'explicit'

/** The values {@link EditingMode} takes. */
export const EDITING_MODES: readonly EditingMode[] = ['auto', 'mixed', 'explicit']

// ============================================================================
// Page Operations (shared between server handlers and editor UI)
// ============================================================================

export interface CreatePageRequest {
	title: string
	slug: string
	/** A layout under `src/layouts`; `null` for a page with no layout; left out, the site's first layout. */
	layoutPath?: string | null
}

export interface DuplicatePageRequest {
	sourcePagePath: string
	slug: string
	title?: string
	createRedirect?: boolean
}

export interface DeletePageRequest {
	pagePath: string
	createRedirect?: boolean
	redirectTo?: string
}

export interface PageOperationResponse {
	success: boolean
	filePath?: string
	slug?: string
	url?: string
	error?: string
}

export interface LayoutInfo {
	name: string
	path: string
}

// ============================================================================
// Redirect Operations (shared between server handlers and editor UI)
// ============================================================================

export interface RedirectRule {
	source: string
	destination: string
	statusCode: number
	lineIndex: number
}

export interface AddRedirectRequest {
	source: string
	destination: string
	statusCode?: number
}

/** The rule a write was made for, as the list showed it. */
export type ExpectedRedirect = Omit<RedirectRule, 'lineIndex'>

export interface UpdateRedirectRequest {
	lineIndex: number
	/** Refuses the write when the line holds another rule by now. */
	expected?: ExpectedRedirect
	source: string
	destination: string
	statusCode?: number
}

export interface DeleteRedirectRequest {
	lineIndex: number
	/** Refuses the delete when the line holds another rule by now. */
	expected?: ExpectedRedirect
}

export interface RedirectOperationResponse {
	success: boolean
	error?: string
}

export interface GetRedirectsResponse {
	rules: RedirectRule[]
}

// ============================================================================
// Media storage adapter
// ============================================================================

export interface MediaItem {
	id: string
	url: string
	/**
	 * Where a gallery loads the item's preview from, when that differs from `url`: a pre-sized image
	 * variant, or an address the gallery's own origin can load (a host proxying repository files).
	 * Falls back to `url`. For a video it must point at the video itself.
	 */
	thumbnailUrl?: string
	filename: string
	/**
	 * Default alt text, prefilled when the item is inserted. Absent means none was ever set; `''`
	 * is a deliberately empty alt (a decorative image) and must not fall back to the filename.
	 */
	annotation?: string
	/**
	 * The source stores annotations for this item, so `updateAnnotation` can change it. Per item,
	 * because one listing merges sources that differ — and a client method alone proves nothing
	 * about the server behind it.
	 */
	annotationEditable?: boolean
	contentType: string
	width?: number
	height?: number
	uploadedAt?: string
	/** Folder path relative to media root (e.g. 'photos') */
	folder?: string
}

export interface MediaFolderItem {
	/** Folder name (last segment) */
	name: string
	/** Full relative path from media root (e.g. 'photos/vacation') */
	path: string
}

export type MediaTypeFilter = 'all' | 'photo' | 'graphic' | 'video' | 'document'

export interface MediaListOptions {
	limit?: number
	cursor?: string
	/** List contents of this subfolder (relative to media root) */
	folder?: string
}

export interface MediaListResult {
	items: MediaItem[]
	/** Subfolders in the current directory */
	folders: MediaFolderItem[]
	hasMore: boolean
	cursor?: string
	/**
	 * The type filter the server applied to this page, present only when it applied one.
	 *
	 * A gallery reads this instead of asking whether the endpoint supports `?type=`: absent means
	 * the page is unfiltered, so the gallery has to filter what it loaded and keep pulling pages to
	 * find matches further down the listing. Present means the page is already the answer. An
	 * endpoint that does not know the parameter therefore degrades to exactly the old behaviour
	 * rather than silently dropping the filter.
	 */
	appliedType?: MediaTypeFilter
}

export interface MediaUploadResult {
	success: boolean
	url?: string
	filename?: string
	annotation?: string
	/** See `MediaItem.annotationEditable`. */
	annotationEditable?: boolean
	id?: string
	error?: string
}

export interface MediaStorageAdapter {
	list(options?: MediaListOptions): Promise<MediaListResult>
	upload(file: Buffer, filename: string, contentType: string, options?: { folder?: string }): Promise<MediaUploadResult>
	delete(id: string): Promise<{ success: boolean; error?: string }>
	/** Create an empty folder. Folders are also created implicitly on upload. */
	createFolder?(folder: string): Promise<{ success: boolean; error?: string }>
	/**
	 * Replace an item's default alt text. Only for items listed with `annotationEditable`. Never
	 * touches content that already uses the item — each usage keeps the alt it was inserted with.
	 * Fails with `MEDIA_NOT_FOUND` / `MEDIA_INVALID_ID` like `delete` does.
	 */
	updateAnnotation?(id: string, annotation: string): Promise<{ success: boolean; error?: string }>
	/**
	 * Local filesystem info for direct file serving in dev (bypasses Vite's public dir cache),
	 * and the marker that tells consumers where inside the project this adapter's files live —
	 * a project-wide image scan uses it to avoid listing the uploads twice. Omit it when the
	 * adapter stores nothing on the project's filesystem (S3, Contember).
	 *
	 * `dir` may be spelled as an absolute filesystem path (`/srv/site/public/uploads`) or as a
	 * project-root-relative one, with or without a leading slash (`/public/uploads`,
	 * `public/uploads`, `./public/uploads`); a trailing slash is ignored. A leading slash counts
	 * as "absolute" only when the path actually starts with the project root — any other leading
	 * slash is read as root-relative, the same convention the `CmsFileSystem` port uses. Prefer a
	 * root-relative spelling whenever the directory is inside the project: an absolute path is
	 * only recognised as such against the root the consumer was configured with.
	 */
	staticFiles?: { urlPrefix: string; dir: string }
}

// === Render / manifest model ==========================================
// Moved here from @nuasite/cms so DOM-free consumers (e.g. Cloudflare
// Workers) can use the manifest types. @nuasite/cms re-exports them.

export interface BackgroundImageMetadata {
	/** Full Tailwind class, e.g. bg-[url('/path.png')] */
	bgImageClass: string
	/** Extracted image URL, e.g. /path.png */
	imageUrl: string
	/** Background size class: bg-auto | bg-cover | bg-contain */
	bgSize?: string
	/** Background position class: bg-center | bg-top | bg-bottom-left | ... */
	bgPosition?: string
	/** Background repeat class: bg-repeat | bg-no-repeat | bg-repeat-x | bg-repeat-y */
	bgRepeat?: string
}

/** Image metadata for better tracking and integrity */
export interface ImageMetadata {
	/** Image source URL */
	src: string
	/** Alt text */
	alt: string
	/** SHA256 hash of image content (for integrity checking) */
	hash?: string
	/** Image dimensions */
	dimensions?: { width: number; height: number }
	/** Responsive image srcset */
	srcSet?: string
	/** Image sizes attribute */
	sizes?: string
	/** 0-based DOM-order index of this `<img>` among same-(src, sourceFile)
	 *  occurrences on the page. Disambiguates source location when the same
	 *  image URL appears multiple times in the same source file. */
	srcOccurrence?: number
}

/** Content constraints for validation */
export interface ContentConstraints {
	/** Maximum content length */
	maxLength?: number
	/** Minimum content length */
	minLength?: number
	/** Regex pattern for validation */
	pattern?: string
	/** Allowed HTML tags for rich text content */
	allowedTags?: string[]
}

/** Represents a single Tailwind color with its shades and values */
export interface TailwindColor {
	/** Color name (e.g., 'red', 'blue', 'primary') */
	name: string
	/** Map of shade to CSS color value (e.g., { '500': '#ef4444', '600': '#dc2626' }) */
	values: Record<string, string>
	/** Whether this is a custom/theme color vs default Tailwind */
	isCustom?: boolean
}

/** Attribute with source information for git diff tracking */
export interface Attribute {
	/** The resolved attribute value (from rendered HTML) */
	value: string
	/** The expression text if dynamic (e.g., "component.githubUrl") */
	sourceExpression?: string
	/** Path to the source file where the value is defined */
	sourcePath?: string
	/** Line number where the value is defined in source (1-indexed) */
	sourceLine?: number
	/** The exact source snippet that can be replaced for git diff */
	sourceSnippet?: string
	/** SHA256 hash of the whole file `sourceLine` counts in */
	sourceFileHash?: string
}

/** Available colors palette from Tailwind config */
export interface AvailableColors {
	/** All available colors with their shades */
	colors: TailwindColor[]
	/** Default Tailwind color names */
	defaultColors: string[]
	/** Custom/theme color names */
	customColors: string[]
}

/** Text style value with class name and CSS properties */
export interface TextStyleValue {
	/** Tailwind class name (e.g., 'font-bold', 'text-xl') */
	class: string
	/** Display label for UI */
	label: string
	/** CSS properties to apply (e.g., { fontWeight: '700' }) */
	css: Record<string, string>
}

/** Available text styles from Tailwind config */
export interface AvailableTextStyles {
	/** Font weight options (font-normal, font-bold, etc.) */
	fontWeight: TextStyleValue[]
	/** Font size options (text-xs, text-sm, text-base, etc.) */
	fontSize: TextStyleValue[]
	/** Text decoration options (underline, line-through, etc.) */
	textDecoration: TextStyleValue[]
	/** Font style options (italic, not-italic) */
	fontStyle: TextStyleValue[]
}

/**
 * Why an element marked as showing a prop of its component cannot be edited in place:
 * - `expression`: the component is given a value the code works out, or one from the data of a loop
 * - `spread`: the prop can come in with a spread (`{...props}`)
 * - `default`: the prop is not given, so the component shows a default of its own
 * - `other-text`: the element shows something else than the value as it is given
 * - `place`: it is not certain which tag of the component rendered it
 */
export type PropLock = 'expression' | 'spread' | 'default' | 'other-text' | 'place'

export interface ManifestEntry {
	id: string
	tag: string
	/** Plain text content (for display/search) */
	text: string
	/** HTML content when element contains inline styling (strong, em, etc.) */
	html?: string
	sourcePath?: string
	sourceLine?: number
	/** Full element snippet from opening to closing tag (for text content updates) */
	sourceSnippet?: string
	variableName?: string
	childCmsIds?: string[]
	parentComponentId?: string
	/** Collection name for collection entries (e.g., 'services', 'blog') */
	collectionName?: string
	/** Entry slug for collection entries (e.g., '3d-tisk') */
	collectionSlug?: string
	/** Schema field name when this entry was resolved to a specific collection field (e.g., 'image', 'cover'). */
	collectionFieldName?: string
	/**
	 * For an element the page marks with `data-nua-field`: the dot path of the value inside the
	 * entry's data (`translations.en.title`, `links.0.label`), as the address names it. The
	 * entry is then edited through the field route by `fieldAddress`, never by a source snippet.
	 */
	fieldPath?: string
	/** The element's full field address, `<collection>/<id>#<path>`, as rendered in `data-nua-field`. */
	fieldAddress?: string
	/**
	 * For an element a component marks with `data-nua-prop`: that value, `<component file>#<prop>`. `text` is the
	 * element's own text without its child elements, `sourceSnippet` the opening tag that uses the component.
	 */
	propAddress?: string
	/** ID of the instance the marked element belongs to, when one on the page is known. */
	propOwnerId?: string
	/** Why the prop cannot be edited here; the entry then has no source. */
	propLock?: PropLock
	/** Path to the markdown content file (e.g., 'src/content/blog/my-post.md') */
	contentPath?: string

	// === Robustness fields ===

	/** Stable ID derived from content + context hash, survives rebuilds */
	stableId?: string
	/** SHA256 hash of sourceSnippet at generation time for conflict detection */
	sourceHash?: string
	/** SHA256 hash of the whole file `sourceLine` counts in. A save of a line that occurs more than once needs the same file. */
	sourceFileHash?: string
	/** Image metadata for img elements (replaces imageSrc/imageAlt) */
	imageMetadata?: ImageMetadata
	/** Background image metadata for elements using bg-[url()] */
	backgroundImage?: BackgroundImageMetadata
	/** Content validation constraints */
	constraints?: ContentConstraints
	/** Color classes applied to this element (for buttons, etc.) */
	colorClasses?: Record<string, Attribute>
	/** All HTML attributes with source information */
	attributes?: Record<string, Attribute>
	/** Whether inline text styling (bold, italic, etc.) can be applied.
	 *  False when text comes from a string variable/prop that cannot contain HTML markup. */
	allowStyling?: boolean
	/** False when the text could not be located in any source — the snippet is a bare
	 *  expression (`{VAR}`) or a key whose value lives elsewhere. Such an entry is locked
	 *  in the editor instead of failing on save. */
	textResolved?: boolean
	/** True for a `<ul>` or `<ol>` its template spells out with plain items: it is edited and saved
	 *  as a whole. `text` holds one item per line, `sourceSnippet` the list and nothing else. */
	isList?: boolean

	// === Reference field metadata ===

	/** Collection the text was found in when it came through a reference (e.g., 'authors') */
	referenceCollection?: string
	/** Collections that have reference fields pointing to referenceCollection */
	referencedBy?: Array<{ collection: string; fieldName: string; isArray?: boolean }>
}

export interface ComponentInstance {
	id: string
	componentName: string
	file: string
	sourcePath: string
	sourceLine: number
	props: Record<string, any>
	slots?: Record<string, string>
	/** The instance whose template renders this one, when that is certain */
	parentId?: string
	/** File where this component is invoked (parent page/layout) */
	invocationSourcePath?: string
	/** 0-based index among same-name component invocations in the parent file */
	invocationIndex?: number
	/** Whether this component represents an inline HTML element inside a .map() array */
	isInlineArray?: boolean
	/**
	 * How the source renders this instance: by a tag of its own, or as an item of an array it maps.
	 * Left out when the place is not certain, and then nothing can be removed or added there.
	 */
	placement?: 'tag' | 'array-item'
	/** Hash of the file `placement` was found in; a write is refused once the file differs. */
	placementHash?: string
	/** What tells the render its ID belongs to from others; its elements on the page carry it as `data-cms-render`. */
	renderHash?: string
}

/** Manifest metadata for versioning and conflict detection */
export interface ManifestMetadata {
	/** Manifest schema version */
	version: string
	/** ISO timestamp when manifest was generated */
	generatedAt: string
	/** Build system that generated the manifest (e.g., 'astro', 'vite') */
	generatedBy?: string
	/** Build ID for correlation */
	buildId?: string
	/** SHA256 hash of all entry content for quick drift detection */
	contentHash?: string
	/** Per-source-file hashes for granular conflict detection */
	sourceFileHashes?: Record<string, string>
}

/** Page entry for the global manifest */
export interface PageEntry {
	/** Page URL pathname (e.g., '/', '/about') */
	pathname: string
	/** Page title from SEO data */
	title?: string
}

export interface CmsManifest {
	/** Manifest metadata for versioning and conflict detection */
	metadata?: ManifestMetadata
	entries: Record<string, ManifestEntry>
	components: Record<string, ComponentInstance>
	componentDefinitions: Record<string, ComponentDefinition>
	/** Content collection entries indexed by "collectionName/slug" */
	collections?: Record<string, CollectionEntry>
	/** Collection definitions with inferred schemas */
	collectionDefinitions?: Record<string, CollectionDefinition>
	/** Available Tailwind colors from the project's config */
	availableColors?: AvailableColors
	/** Available text styles from the project's Tailwind config */
	availableTextStyles?: AvailableTextStyles
	/** All pages in the site with pathname and title */
	pages?: PageEntry[]
	/** Component names allowed in the MDX component picker (undefined = all) */
	mdxComponents?: string[]
}

// ============================================================================
// Field value rules — see `field-values.ts` for why they live in this package
// ============================================================================

export {
	blankFieldValue,
	blankRequiredFields,
	type DeclaredDerivationField,
	ENTRY_SLUG_FIELD,
	isBlankFieldValue,
	newRepeaterItem,
	type RepeaterItemField,
	type RequiredGuardField,
	seedValueForRequiredField,
	type SlugMirrorField,
	withEntrySlug,
	withoutBlankArrayItems,
	withRenamedEntrySlug,
	type WriteModelField,
} from './field-values.ts'

// ============================================================================
// Collection browser arrangement — see `collection-nav.ts` for the rule every browser applies
// ============================================================================

export { type CollectionNavItem, type CollectionNavOptions, type CollectionNavSection, resolveCollectionNav } from './collection-nav.ts'

// ============================================================================
// Labels derived from names: see `capitalize-words.ts` for why a plain regular expression is not enough
// ============================================================================

export { capitalizeWords } from './capitalize-words.ts'

// ============================================================================
// Slug derivation — see `slug.ts` for why the server and the clients share it
// ============================================================================

export { nextFreeSlug, slugify } from './slug.ts'

// ============================================================================
// Addresses of links: see `link-address.ts` for the one check of every write and every editor
// ============================================================================

export {
	ADDRESS_REFUSED,
	addressesInMarkup,
	type FieldAddress,
	isAddressAttribute,
	isAddressName,
	isAllowedAddress,
	refusalOfAddresses,
} from './link-address.ts'

// ============================================================================
// Media type tabs: see `media-type-filter.ts` for why the server and the galleries share them
// ============================================================================

export { filterMediaItems, matchesMediaType } from './media-type-filter.ts'

// ============================================================================
// Field references: see `field-refs.ts` for the address format the editor writes back through
// ============================================================================

export {
	editable,
	type FieldEntry,
	type FieldRef,
	fieldsOf,
	type FieldsOfOptions,
	type FieldTree,
	isListRef,
	itemAddress,
	type ListRef,
	type LocalizedData,
	parseFieldAddress,
	type SectionProps,
} from './field-refs.ts'
export { isPropRef, parsePropAddress, type PropRef, type PropRefs, propsOf } from './prop-refs.ts'
