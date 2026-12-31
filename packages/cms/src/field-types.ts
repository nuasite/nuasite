import type { CollectionLayout, DerivedTransform } from '@nuasite/cms-types'
import { z } from 'astro/zod'

/**
 * Schema helpers for content collections.
 *
 * Combines Zod passthrough methods with CMS-aware semantic types,
 * so a content config can import only `n` instead of both `n` and `z`.
 *
 * Pass an options object to configure editor hints and Zod validation
 * in one place. Chain `.orderBy('asc' | 'desc')` to mark the ordering field.
 *
 * @example
 * ```ts
 * import { n } from '@nuasite/cms'
 *
 * const schema = n.object({
 *   title: n.text({ placeholder: "Enter title", maxLength: 120 }),
 *   photo: n.image(),
 *   bio: n.textarea({ rows: 4, maxLength: 500 }),
 *   order: n.number({ min: 1, max: 100, step: 1 }).orderBy('asc'),
 *   date: n.date().orderBy('desc'),
 *   tags: n.array(n.string()),
 *   featured: n.boolean().default(false),
 * })
 * ```
 */

// --- Per-type hint interfaces ---

/**
 * Editor layout hints carried by every `n.*` field. They configure where and how
 * the field renders in the entry form; they apply no Zod validation and are read
 * by the CMS scanner from the config source.
 */
export interface LayoutHints {
	/** Human label shown instead of the field name. */
	label?: string
	/** Helper text shown under the label. */
	help?: string
	/** Section name; fields sharing a `group` render under one heading. */
	group?: string
	/** Pin the field to the editor's side column. Shorthand for `position: 'sidebar'`. */
	sidebar?: boolean
	/**
	 * Which column the field renders in: the side column, or the strip above the form.
	 *
	 * Both values are an instruction, not a preference — the scanner also *guesses* `'sidebar'`
	 * for images, booleans and well-known names (`title`, `date`, `cover`, …), and only a
	 * placement declared here or with a `@position` comment is one the editor will not override.
	 * Left unset, the editor picks.
	 */
	position?: 'sidebar' | 'header'
	/** Column span — `half` lets two fields share a row. */
	width?: 'full' | 'half'
	/** Ordering weight within its column/section (lower comes first). */
	order?: number
	/** Hide the field from the editor. */
	hidden?: boolean
	/**
	 * Compute this field's value from another field on every write, instead of editing it
	 * by hand. The CMS recomputes it in `createEntry`/`updateEntry` — for markdown and data
	 * entries alike — so the value is refreshed no matter which client wrote it.
	 *
	 * The shorthand names the source field and applies `slugifyHref`; the object form picks
	 * a different transform:
	 *
	 * ```ts
	 * n.text({ derivedFrom: 'category' })                                // 'Lidé' → '/lide'
	 * n.text({ derivedFrom: { field: 'category', transform: 'slug' } })  // 'Lidé' → 'lide'
	 * n.text({ derivedFrom: { field: 'title', transform: 'copy' } })     // 'Lidé' → 'Lidé'
	 * ```
	 *
	 * Declaring this implies `hidden: true` — an explicit `hidden: false` still wins and the
	 * field stays visible (and still computed). A source field that is missing, or holds a
	 * non-string, leaves the derived value alone rather than blanking it.
	 */
	derivedFrom?: string | { field: string; transform?: DerivedTransform }
}

/** Layout hints of `n.object` and `n.array`. A derived value is always a string, so neither can be derived. */
export type GroupHints = Omit<LayoutHints, 'derivedFrom'>

export interface NumberHints extends LayoutHints {
	min?: number
	max?: number
	step?: number
	placeholder?: string
}

export interface TextHints extends LayoutHints {
	placeholder?: string
	maxLength?: number
	minLength?: number
}

export interface TextareaHints extends LayoutHints {
	placeholder?: string
	maxLength?: number
	rows?: number
}

export interface DateHints extends LayoutHints {
	min?: string
	max?: string
}

export interface ImageHints extends LayoutHints {
	accept?: string
}

export interface FileHints extends LayoutHints {
	accept?: string
}

export interface VideoHints extends LayoutHints {
	accept?: string
}

// --- Internals ---

type OrderByDirection = 'asc' | 'desc'
type WithOrderBy<T> = T & { orderBy(direction?: OrderByDirection): T }

/** Normalize YAML Date objects to ISO date strings (YYYY-MM-DD) */
const toISODate = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v)
/** Normalize YAML Date objects to ISO datetime strings */
const toISODatetime = (v: unknown) => (v instanceof Date ? v.toISOString() : v)

const WRAPPING_METHODS = ['default', 'optional', 'nullable', 'nullish'] as const

/**
 * Add a chainable `.orderBy()` method to a Zod schema. The scanner detects it from source code.
 *
 * Also wraps the Zod methods that produce a new schema instance (`.default()`, `.optional()`,
 * `.nullable()`, `.nullish()`) so the marker survives those wrappers — chain order doesn't matter.
 */
function withOrderBy<T extends z.ZodTypeAny>(schema: T): WithOrderBy<T> {
	const s = schema as WithOrderBy<T>
	s.orderBy = (_direction?: OrderByDirection) => schema
	for (const method of WRAPPING_METHODS) {
		const original = (schema as unknown as Record<string, unknown>)[method]
		if (typeof original !== 'function') continue
		;(s as unknown as Record<string, unknown>)[method] = function(this: unknown, ...args: unknown[]) {
			return withOrderBy((original as (...a: unknown[]) => z.ZodTypeAny).apply(this, args))
		}
	}
	return s
}

/** Build a CMS string field with optional length validation. Shared by text, url, email, textarea. */
function stringField(cmsType: string, hints?: { minLength?: number; maxLength?: number }) {
	let schema = z.string()
	if (hints?.minLength != null) schema = schema.min(hints.minLength)
	if (hints?.maxLength != null) schema = schema.max(hints.maxLength)
	return withOrderBy(schema.describe(`cms:${cmsType}`))
}

/** How a section type shows in the editor's picker, and what a new section starts with. Read from the config source. */
export interface SectionOptions<V = Record<string, unknown>> {
	/** Name an editor sees; the type's key when absent. */
	label?: string
	/** One sentence on what the section is for. */
	description?: string
	/** Address of a picture of the section (`/sections/hero.svg`). */
	preview?: string
	/** Ready-made content to start from, each one a choice in the picker. Write them as plain literals. */
	presets?: Array<{ label?: string; values: V }>
}

/** A section type: see `n.section`. */
export interface SectionType<S extends z.ZodRawShape = z.ZodRawShape> {
	schema: z.ZodObject<S>
}

type SectionValue<T extends Record<string, SectionType>> = {
	[K in keyof T & string]: { type: K; hidden?: boolean } & z.output<T[K]['schema']>
}[keyof T & string]

/**
 * One item of `n.sections`: checked against the type it names. A type the site no longer declares is
 * let through as it is, so removing a type from the code cannot fail the page that still holds one.
 */
function sectionItem<T extends Record<string, SectionType>>(types: T) {
	return z.looseObject({ type: z.string() }).transform((value, ctx): SectionValue<T> => {
		if (!Object.hasOwn(types, value.type)) return value as unknown as SectionValue<T>
		const result = types[value.type]!.schema.extend({ type: z.literal(value.type), hidden: z.boolean().optional() }).safeParse(value)
		if (result.success) return result.data as unknown as SectionValue<T>
		for (const issue of result.error.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path })
		return z.NEVER
	})
}

export const n = {
	/**
	 * A type of section for `n.sections`: its fields, and how the editor offers it.
	 *
	 * ```ts
	 * n.section(n.object({ title: n.text() }), { label: 'Hero', presets: [{ values: { title: 'Hello' } }] })
	 * ```
	 *
	 * @experimental
	 */
	section: <S extends z.ZodRawShape>(schema: z.ZodObject<S>, _options?: SectionOptions<z.input<z.ZodObject<S>>>): SectionType<S> => ({ schema }),
	/**
	 * A page as an ordered list of sections of the given types. Each item carries its `type`, and
	 * `hidden: true` when an editor has hidden it. Render it with `Sections` of `@nuasite/components`.
	 *
	 * @experimental
	 */
	sections: <T extends Record<string, SectionType>>(types: T) => z.array(sectionItem(types)),

	// --- Zod passthroughs ---
	/** Object schema. Takes layout hints (`label`, `help`, …) as a second argument, for the editor only. */
	object: <T extends z.ZodRawShape>(shape: T, _hints?: GroupHints) => z.object(shape),
	/**
	 * Array schema. Takes layout hints as a second argument, for the editor only:
	 * `n.array(n.object({ title: n.text({ label: 'Heading' }) }), { label: 'Benefits' })`.
	 */
	array: <T extends z.ZodTypeAny>(schema: T, _hints?: GroupHints) => z.array(schema),
	/**
	 * Enum schema — a closed option list, rendered as a select.
	 *
	 * Takes layout hints as a *second* argument (the value list occupies the first),
	 * so a closed list can still carry a `label`/`help` like every other marker.
	 * They configure the editor only; no Zod validation is applied.
	 */
	enum: <U extends string, T extends [U, ...U[]]>(values: T, _hints?: LayoutHints) => z.enum(values),
	/** Coerce namespace — parses input into the target type */
	coerce: {
		date: () => withOrderBy(z.coerce.date()),
		number: () => withOrderBy(z.coerce.number()),
		string: () => withOrderBy(z.coerce.string()),
		boolean: () => withOrderBy(z.coerce.boolean()),
	},

	// --- CMS semantic types ---
	/** Boolean / checkbox */
	boolean: () => withOrderBy(z.boolean().describe('cms:checkbox')),
	/** Number input with optional min/max/step */
	number: (hints?: NumberHints) => {
		let schema = z.number()
		if (hints?.min != null) schema = schema.min(hints.min)
		if (hints?.max != null) schema = schema.max(hints.max)
		return withOrderBy(schema.describe('cms:number'))
	},
	/** Image picker (opens media library). Accepts hints for the scanner; no Zod validation applied. */
	image: (_hints?: ImageHints) => withOrderBy(z.string().describe('cms:image')),
	/** File picker (opens media library for any file type — PDFs, docs, etc.). Accepts hints for the scanner; no Zod validation applied. */
	file: (_hints?: FileHints) => withOrderBy(z.string().describe('cms:file')),
	/** Video picker (MP4/WebM, rendered with `<Video>`). Accepts hints for the scanner; no Zod validation applied. */
	video: (_hints?: VideoHints) => withOrderBy(z.string().describe('cms:video')),
	/** URL input */
	url: (hints?: TextHints) => stringField('url', hints),
	/** Email input */
	email: (hints?: TextHints) => stringField('email', hints),
	/** Phone number input */
	tel: (hints?: TextHints) => stringField('tel', hints),
	/** Color picker */
	color: () => withOrderBy(z.string().describe('cms:color')),
	/** Year picker (integer input). Defaults to 1900–2100 when no min/max given. */
	year: (hints?: NumberHints) => {
		let schema = z.number()
		if (hints?.min != null) schema = schema.min(hints.min)
		if (hints?.max != null) schema = schema.max(hints.max)
		return withOrderBy(schema.describe('cms:year'))
	},
	/** Month picker (YYYY-MM). Accepts hints for the scanner; no Zod validation applied. */
	month: (_hints?: DateHints) => withOrderBy(z.string().describe('cms:month')),
	/** Date picker (handles YAML Date coercion → ISO date string). Accepts hints for the scanner; no Zod validation applied. */
	date: (_hints?: DateHints) => withOrderBy(z.preprocess(toISODate, z.string()).describe('cms:date')),
	/** Date + time picker (handles YAML Date coercion → ISO datetime string). Accepts hints for the scanner; no Zod validation applied. */
	datetime: (_hints?: DateHints) => withOrderBy(z.preprocess(toISODatetime, z.string()).describe('cms:datetime')),
	/** Time picker. Accepts hints for the scanner; no Zod validation applied. */
	time: (_hints?: DateHints) => withOrderBy(z.string().describe('cms:time')),
	/** Multiline textarea */
	textarea: (hints?: TextareaHints) => stringField('textarea', hints),
	/** Markdown body field — rendered with the rich MDX/markdown editor in the CMS. Stores a markdown string. */
	markdown: (hints?: TextareaHints) => stringField('markdown', hints),
	/** Text input */
	text: (hints?: TextHints) => stringField('text', hints),
	/** Plain string (no CMS type hint — type inferred from values) */
	string: () => withOrderBy(z.string()),
}

/**
 * Define a content collection with a declarative CMS form `layout`.
 *
 * A drop-in for Astro's `defineCollection` that additionally accepts a `cms`
 * block (`{ display, sidebar, sections }`) describing how the entry form is laid
 * out — tabs or stacked sections, a side column, and section grouping. The block
 * is read by the Nua CMS scanner from the config **source**; at runtime it is
 * stripped, so the returned value is exactly the Astro collection config.
 *
 * The same block carries how the collection appears where collections are listed:
 * `label` (display name), `order` (lower first), `group` (section heading) and
 * `hidden` (left out of collection browsers, still resolvable). Being read from the
 * source, they reach every consumer of the scan — including a standalone sidecar,
 * which never sees the Astro config.
 *
 * Astro's own `defineCollection` stamps `type: 'content_layer'` on any collection
 * that declares a `loader`, and Astro's content-config parser then *requires* that
 * type (a loader collection without it is rejected with "Invalid input"). Because
 * this helper returns the bare config instead of routing it through
 * `defineCollection`, it reproduces that one normalization. We can't delegate to
 * Astro's `defineCollection` (it lives behind the virtual `astro:content` module,
 * which doesn't resolve when this package is loaded from `astro.config.mjs` in
 * plain Node), so we mirror the single field it would have set.
 *
 * @example
 * ```ts
 * export const product = defineCmsCollection({
 *   loader: glob({ pattern: '**​/*.yaml', base: './content/product' }),
 *   schema: ({ image }) => n.object({ ... }),
 *   cms: {
 *     label: 'Products',
 *     order: 1,
 *     display: 'tabs',
 *     sidebar: ['line', 'is_bestseller'],
 *     sections: [{ title: 'Basics', fields: ['title', 'perex'] }],
 *   },
 * })
 * ```
 */
export function defineCmsCollection<T extends Record<string, unknown>>(
	config: T & { cms?: CollectionLayout },
): Omit<T, 'cms'> {
	const { cms: _cms, ...rest } = config
	if ('loader' in rest) {
		;(rest as { type?: string }).type ??= 'content_layer'
	}
	return rest
}

/**
 * Define a collection that is one file with one entry: site settings, a footer, the copy of
 * one page. Same as {@link defineCmsCollection} with `cms: { singleton: true }`, so the
 * scanner reports the collection as a `singleton`: the flag an editor goes by to open its
 * one entry instead of listing the collection (the built-in collection browsers do not use
 * it yet).
 *
 * Point the loader at the one file. The entry's id is the file name without its extension
 * (`site.json` → `site`), and that is the id to read it by.
 *
 * @example
 * ```ts
 * export const site = defineCmsSingleton({
 *   loader: glob({ pattern: 'site.json', base: './src/content/site' }),
 *   schema: n.object({ name: n.text(), footer: n.textarea() }),
 *   cms: { label: 'Site settings' },
 * })
 *
 * // in a page
 * const site = await getEntry('site', 'site')
 * ```
 */
export function defineCmsSingleton<T extends Record<string, unknown>>(
	config: T & { cms?: Omit<CollectionLayout, 'singleton'> },
): Omit<T, 'cms'> {
	return defineCmsCollection(config)
}
