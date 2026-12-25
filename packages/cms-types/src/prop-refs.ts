/**
 * Prop references: a typed handle on one prop of a component, so that an element can say which prop it shows.
 *
 * `propsOf(Astro)` gives a ref for each prop. A component marks the element with `editable(p.title)`, and the
 * editor writes an edit of it into the tag that uses the component: `<SectionTitle title="…" />`. A value that
 * came in as a field reference stays that reference, so the edit goes into the content entry instead.
 *
 * An address is `<file>#<prop>`: the component's file from `src/` on, and the prop's name.
 *
 * Nothing here needs Node or the DOM: it runs in a template, in a Worker, anywhere.
 */

import { type FieldRef, isFieldRef } from './field-refs.ts'

/** One prop of a component: what it was given, and which one it is. */
export interface PropRef<T = unknown> {
	/** The value the component was given; `undefined` when it was not given one, so a default is the component's to show. */
	readonly value: T | undefined
	readonly prop: string
	/** `<file>#<prop>`, what `data-nua-prop` carries. Without the file when it is not known. */
	readonly propAddress: string
}

/** A ref for each prop of `P`: a prop that takes a reference (a field's, another component's) gives that one when it was given one. */
export type PropRefs<P> = {
	readonly [K in keyof P]-?: [Extract<P[K], FieldRef | PropRef>] extends [never] ? PropRef<P[K]>
		: Extract<P[K], FieldRef | PropRef> | PropRef<Exclude<P[K], FieldRef | PropRef>>
}

/**
 * The props of a component as refs, from its `Astro` global.
 *
 * @example
 * ```astro
 * ---
 * interface Props { title: string | FieldRef<string> | PropRef<string>; level?: 2 | 3 }
 * const { level = 2 } = Astro.props
 * const p = propsOf(Astro)
 * const Tag = level === 2 ? 'h2' : 'h3'
 * ---
 * <Tag {...editable(p.title)}>{p.title.value}<span aria-hidden="true">#</span></Tag>
 * ```
 */
export function propsOf<P extends object>(astro: { readonly props: P; readonly self?: unknown }): PropRefs<P> {
	const given = new Map<string, unknown>(Object.entries(astro.props))
	const file = componentFile(astro.self)
	const refs = new Proxy({}, {
		get(_, key) {
			// Not a thenable, so the refs handed to `await` resolve to themselves.
			if (typeof key !== 'string' || key === 'then') return undefined
			const value = given.get(key)
			const propAddress = `${file}#${key}`
			// The reference it was given, knowing the prop too: the page then says which component shows it.
			if (isFieldRef(value)) return Object.freeze(Object.create(value, { propAddress: { value: propAddress } }))
			return isPropRef(value) ? value : Object.freeze({ value, prop: key, propAddress })
		},
	})
	// The proxy answers for every name, those `P` promises among them.
	return refs as PropRefs<P>
}

export function isPropRef(ref: unknown): ref is PropRef {
	return typeof ref === 'object' && ref !== null && 'propAddress' in ref
}

/** Split the value of `data-nua-prop`, or `null` when it is not one. It comes from the page, so a file is never one above the project. */
export function parsePropAddress(address: string): { file?: string; prop: string } | null {
	const hash = address.lastIndexOf('#')
	const prop = address.slice(hash + 1)
	if (hash < 0 || !/^[^\s"'<>/={}]+$/.test(prop)) return null
	const file = address.slice(0, hash)
	if (file.split(/[\\/]/).includes('..')) return null
	return hash === 0 ? { prop } : { file, prop }
}

/** The component's file from `src/` on. Never a path of the machine it was built on: that would end up in the page. */
function componentFile(self: unknown): string {
	const id = (typeof self === 'function' || typeof self === 'object') && self !== null && 'moduleId' in self ? self.moduleId : undefined
	if (typeof id !== 'string') return ''
	const normalized = id.replaceAll('\\', '/').replace(/\?.*$/, '')
	const at = `/${normalized}`.lastIndexOf('/src/')
	return at < 0 ? '' : normalized.slice(at)
}
