import type { ListRef } from '@nuasite/cms-types'

/**
 * Props for `Sections`: the list of sections and the component that renders each type.
 *
 * @experimental
 */
export type SectionsProps = astroHTML.JSX.HTMLAttributes & {
	/** The `n.sections` field, from `fieldsOf(entry)`: `page.sections`. */
	field: ListRef<{ type: string; hidden?: boolean }>
	/** The component of each section type, by its `type`. Each gets the section's fields as `section`. */
	components: Record<string, unknown>
	/** Container tag, `div` by default. */
	as?: 'div' | 'main' | 'section' | 'article'
}
