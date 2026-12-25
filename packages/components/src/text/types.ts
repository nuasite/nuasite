import type { FieldRef, PropRef } from '@nuasite/cms-types'

/** Props for `Text`: the field to show, the tag to show it in, and that tag's own attributes. */
export type TextProps = astroHTML.JSX.HTMLAttributes & {
	/** The field, from `fieldsOf(entry)`: `f.title`. Or a prop of the component this is used in, from `propsOf(Astro)`. */
	field: FieldRef | PropRef
	/** Tag to render, `span` by default. */
	as?: string
}

/** How a field's value reads as text: nothing for an absent value, a date as its ISO date. */
export function fieldText(value: unknown): string {
	if (value === undefined || value === null) return ''
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10)
	if (typeof value === 'object') return ''
	return String(value)
}
