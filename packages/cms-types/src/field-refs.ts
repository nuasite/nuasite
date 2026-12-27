/**
 * Field references: a typed handle on one value of a collection entry, carrying the address
 * the editor writes it back to.
 *
 * `fieldsOf(entry)` turns an entry's `data` into a tree of refs that mirrors it. A template
 * renders `ref.value` and marks the element with `editable(ref)` (or the `Text`, `List` and
 * `Image` components of `@nuasite/components`), so the editor knows exactly which file and
 * which field the element shows, without searching the source for the text.
 *
 * An address is `<collection>/<id>#<path>`: the entry's collection, its id, and a dot path into
 * its data where array items are numbered from 0 (`site/site#links.0.label`). The collection
 * name holds no `/`, so the address splits at the first `/` and the first `#`.
 *
 * Nothing here needs Node or the DOM: it runs in a template, in a Worker, anywhere.
 */

import { isPropRef, type PropRef } from './prop-refs.ts'

/** A value rendered as one piece: text, a number, a date, an image, a reference. */
type Leaf = string | number | boolean | bigint | Date | null | undefined

/** Objects that are one value rather than a group of fields. */
type AtomicObject =
	// An `image()` field: Astro's ImageMetadata.
	| { src: string; width: number; height: number }
	// A `reference()` field.
	| { collection: string; id: string }

/** Where a value lives and what it is. */
export interface FieldRef<T = unknown> {
	/** The value to render; `undefined` when the entry does not hold it (yet). */
	readonly value: T | undefined
	/** `<collection>/<id>#<path>`, what `data-nua-field` carries. */
	readonly address: string
	readonly collection: string
	readonly id: string
	/** Dot path into the entry's data, array items numbered from 0. */
	readonly path: string
	/**
	 * Set when `value` is the fallback locale's, because the requested locale has none yet.
	 * `address` and `path` still name the requested locale, so an edit writes the translation.
	 */
	readonly fallbackFrom?: string
}

/** An array field: the ref of the whole list, and a tree for each of its items. */
export interface ListRef<I = unknown> extends FieldRef<I[]> {
	readonly items: ReadonlyArray<FieldTree<I>>
}

/**
 * The ref tree of a value of type `T`: a {@link FieldRef} for a leaf, a {@link ListRef} for an
 * array, and an object of trees for an object. Every key of `T` is present, also an optional
 * one the entry leaves out: reading it gives a ref with `value: undefined` and the address
 * the value would be written to.
 */
export type FieldTree<T> = [NonNullable<T>] extends [never] ? FieldRef<T>
	: NonNullable<T> extends Leaf ? FieldRef<T>
	: NonNullable<T> extends ReadonlyArray<infer I> ? ListRef<I>
	: NonNullable<T> extends AtomicObject ? FieldRef<T>
	: NonNullable<T> extends object ? { readonly [K in keyof NonNullable<T>]-?: FieldTree<NonNullable<T>[K]> }
	: FieldRef<T>

/**
 * Props of the component that renders one type of section: the ref tree of that type's fields.
 *
 * @example
 * ```ts
 * type Props = SectionProps<CollectionEntry<'home'>['data']['sections'], 'hero'>
 * ```
 */
export interface SectionProps<S extends ReadonlyArray<{ type: string }>, Type extends S[number]['type']> {
	section: FieldTree<Extract<S[number], { type: Type }>>
}

/** What `fieldsOf` needs of an entry: Astro's `CollectionEntry` has it. */
export interface FieldEntry<D = Record<string, unknown>> {
	collection: string
	id: string
	data: D
}

export interface FieldsOfOptions {
	/**
	 * Lift `data.translations[locale]` to the top of the tree. Shared fields stay where they
	 * are, and a translated field is read as `f.title` while its path is
	 * `translations.<locale>.title`. A key both shared and translated reads the translation, and
	 * a key the entry holds nowhere is taken as translated. An entry without `translations` is
	 * read as it is.
	 */
	locale?: string
	/**
	 * Locale whose value is shown when `locale` has none, also below an object the locale holds
	 * (a list is taken whole from the locale that holds it). The ref keeps the requested locale's
	 * address and says where the value came from in `fallbackFrom`.
	 */
	fallbackLocale?: string
}

type TranslationsOf<D> = D extends { translations?: infer T } ? NonNullable<T> : never
type TranslationOf<D> = [TranslationsOf<D>] extends [never] ? {} : NonNullable<TranslationsOf<D>[keyof TranslationsOf<D>]>

/** An entry's data as `fieldsOf` with a `locale` reads it: the shared fields and one locale's translation, side by side. */
export type LocalizedData<D> = [TranslationsOf<D>] extends [never] ? D
	: Omit<D, 'translations' | keyof TranslationOf<D>> & TranslationOf<D>

/** Key under which an entry keeps its per-locale values. */
const TRANSLATIONS = 'translations'

/** Marks the ref of an array the entry holds (see {@link isListRef}); a symbol, so it never meets a field name or JSON. */
const LIST = Symbol('nua.list')

/** Keys an unknown or absent value's node answers itself instead of treating them as a field name. */
const REF_KEYS = new Set(['value', 'address', 'collection', 'id', 'path', 'fallbackFrom', 'items'])

/**
 * The ref tree of an entry.
 *
 * Without a `locale` the tree mirrors `entry.data`. With one, the fields of
 * `data.translations[locale]` are lifted next to the shared fields (see {@link FieldsOfOptions}).
 *
 * @example
 * ```astro
 * ---
 * const f = fieldsOf(await getEntry('team', 'jana'), { locale: 'en', fallbackLocale: 'cs' })
 * ---
 * <h2 {...editable(f.title)}>{f.title.value}</h2>
 * <img src={f.photo.value} {...editable(f.photo)} />
 * ```
 */
export function fieldsOf<D extends object>(entry: FieldEntry<D>): FieldTree<D>
export function fieldsOf<D extends object>(entry: FieldEntry<D>, options: FieldsOfOptions & { locale: string }): FieldTree<LocalizedData<D>>
export function fieldsOf<D extends object>(entry: FieldEntry<D>, options?: FieldsOfOptions): FieldTree<D> | FieldTree<LocalizedData<D>>
export function fieldsOf(entry: FieldEntry<object>, options: FieldsOfOptions = {}): unknown {
	const base = { collection: entry.collection, id: entry.id }
	const data = isRecord(entry.data) ? entry.data : {}
	const { locale, fallbackLocale } = options
	const translations = locale !== undefined && isRecord(data[TRANSLATIONS]) ? data[TRANSLATIONS] : undefined
	if (locale === undefined || !translations) return node(base, data, '', undefined)

	const own = isRecord(translations[locale]) ? translations[locale] : {}
	const fallback = fallbackLocale !== undefined && fallbackLocale !== locale && isRecord(translations[fallbackLocale])
		? translations[fallbackLocale]
		: {}
	const translatedPath = (key: string) => join(join(TRANSLATIONS, locale), key)

	const children: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(data)) {
		if (key !== TRANSLATIONS) children[key] = node(base, value, key, undefined)
	}
	for (const key of new Set([...Object.keys(fallback), ...Object.keys(own)])) {
		children[key] = translatedNode(base, own[key], fallback[key], translatedPath(key), fallbackLocale)
	}
	// A key the entry holds nowhere is taken as translated: on an entry that has translations, the
	// shared fields are the ones held once and filled when it was created, while translated ones
	// appear over time. A wrong guess names a path the schema does not declare, which a write refuses.
	return objectNode(children, key => absent(base, translatedPath(key)))
}

/**
 * A translated value, with the fallback locale's filling in below it: an object the locale holds
 * reads a key it lacks from the fallback, at the requested locale's path. A list is one value,
 * taken whole from the locale that holds it, because its items need not line up across locales.
 */
function translatedNode(base: Base, own: unknown, fallback: unknown, path: string, fallbackLocale: string | undefined): unknown {
	if (own === undefined) return fallback === undefined ? absent(base, path) : node(base, fallback, path, fallbackLocale)
	if (!isGroup(own) || !isGroup(fallback)) return node(base, own, path, undefined)
	const children: Record<string, unknown> = {}
	for (const key of new Set([...Object.keys(fallback), ...Object.keys(own)])) {
		children[key] = translatedNode(base, own[key], fallback[key], join(path, key), fallbackLocale)
	}
	return objectNode(children, key => absent(base, join(path, key)))
}

/** An object whose keys are fields of their own, not one value like an image or a reference. */
function isGroup(value: unknown): value is Record<string, unknown> {
	return isRecord(value) && !isAtomic(value)
}

/**
 * The attributes that mark an element as showing a field: `data-nua-field` with the ref's
 * address (`data-nua-list` for a list), and `data-nua-fallback` when the value is the
 * fallback locale's. Spread them onto the element: `<h1 {...editable(f.title)}>`.
 * A component's own prop (see `propsOf`) is marked with `data-nua-prop`.
 */
export function editable(ref: FieldRef | PropRef): Record<string, string> {
	const attributes: Record<string, string> = isPropRef(ref) ? { 'data-nua-prop': ref.propAddress } : {}
	if (!isFieldRef(ref)) return attributes
	attributes[isListRef(ref) ? 'data-nua-list' : 'data-nua-field'] = ref.address
	if (ref.fallbackFrom !== undefined) attributes['data-nua-fallback'] = ref.fallbackFrom
	return attributes
}

/** The address of a list's item: `<list address>.<index>`, what `data-nua-item` carries. */
export function itemAddress(list: FieldRef, index: number): string {
	return `${list.address}.${index}`
}

/**
 * Whether a ref is the ref of an array the entry holds. An absent value is not one, even read
 * where the type promises a list: its `items` is empty, but nothing says it is a list.
 */
export function isListRef(ref: FieldRef): ref is ListRef {
	return typeof ref === 'object' && ref !== null && LIST in ref
}

/** Whether a value is a ref from `fieldsOf`, one of a value the entry does not hold included. */
export function isFieldRef(value: unknown): value is FieldRef {
	return isRecord(value) && 'value' in value && typeof value.address === 'string' && typeof value.path === 'string'
		&& parseFieldAddress(value.address) !== null
}

/** Split an address into its parts, or `null` when it is not one. */
export function parseFieldAddress(address: string): { collection: string; id: string; path: string } | null {
	const hash = address.indexOf('#')
	const slash = address.indexOf('/')
	if (hash < 0 || slash <= 0 || slash > hash) return null
	const collection = address.slice(0, slash)
	const id = address.slice(slash + 1, hash)
	const path = address.slice(hash + 1)
	if (id === '' || path === '' || path.split('.').some(segment => segment === '')) return null
	return { collection, id, path }
}

type Base = { collection: string; id: string }

function ref(base: Base, value: unknown, path: string, fallbackFrom: string | undefined): FieldRef {
	return Object.freeze({
		value,
		address: `${base.collection}/${base.id}#${path}`,
		collection: base.collection,
		id: base.id,
		path,
		...(fallbackFrom !== undefined ? { fallbackFrom } : {}),
	})
}

function node(base: Base, value: unknown, path: string, fallbackFrom: string | undefined): unknown {
	if (Array.isArray(value)) {
		const items = value.map((item, index) => node(base, item, join(path, String(index)), fallbackFrom))
		return Object.freeze({ ...ref(base, value, path, fallbackFrom), items: Object.freeze(items), [LIST]: true })
	}
	if (isRecord(value) && !isAtomic(value)) {
		const children: Record<string, unknown> = {}
		for (const [key, child] of Object.entries(value)) children[key] = node(base, child, join(path, key), fallbackFrom)
		return objectNode(children, key => absent(base, join(path, key), fallbackFrom))
	}
	return ref(base, value, path, fallbackFrom)
}

/** An object of trees whose missing keys read as absent values, so every key the type promises can be read. */
function objectNode(children: Record<string, unknown>, missing: (key: string) => unknown): unknown {
	Object.freeze(children)
	return new Proxy(children, {
		get(target, key) {
			if (typeof key !== 'string') return Reflect.get(target, key)
			if (Object.hasOwn(target, key)) return target[key]
			// Not a thenable, so a tree handed to `await` or a Promise resolves to itself.
			if (key === 'then') return undefined
			return missing(key)
		},
	})
}

/**
 * A value the entry does not hold: an empty ref at the path it would be written to. Read
 * further, it gives absent children, so `f.seo.title.value` is `undefined` rather than a throw
 * when the entry has no `seo`. Its own ref keys (`value`, `address`, …, `items`) answer as for
 * an empty ref: under an absent object a field named like one of them cannot be reached.
 */
function absent(base: Base, path: string, fallbackFrom?: string): unknown {
	const empty: Record<string, unknown> = { ...ref(base, undefined, path, fallbackFrom), items: Object.freeze([]) }
	return new Proxy(Object.freeze(empty), {
		get(target, key) {
			if (typeof key !== 'string' || REF_KEYS.has(key)) return Reflect.get(target, key)
			if (key === 'then') return undefined
			return absent(base, join(path, key), fallbackFrom)
		},
	})
}

function join(path: string, key: string): string {
	return path === '' ? key : `${path}.${key}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Date)
}

function isAtomic(value: Record<string, unknown>): boolean {
	const isImage = typeof value.src === 'string' && typeof value.width === 'number' && typeof value.height === 'number'
	const isReference = typeof value.collection === 'string' && typeof value.id === 'string' && Object.keys(value).length === 2
	return isImage || isReference
}
