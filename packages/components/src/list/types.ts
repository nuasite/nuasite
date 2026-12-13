import type { ListRef } from '@nuasite/cms-types'

/** Props for `List`: the list field, the container tag and the tag that wraps each item. */
export type ListProps = astroHTML.JSX.HTMLAttributes & {
	/** The list field, from `fieldsOf(entry)`: `f.links`. */
	field: ListRef
	/** Container tag, `div` by default. */
	as?: string
	/**
	 * Tag each item is wrapped in, carrying `data-nua-item`: `li` inside a `ul` or `ol`, `div`
	 * otherwise. `false` renders the items unwrapped, and the editor then cannot tell which
	 * element is which item.
	 */
	itemAs?: string | false
}

/** The tag an item is wrapped in when `itemAs` is not given. */
export function defaultItemTag(container: string): string {
	return container === 'ul' || container === 'ol' ? 'li' : 'div'
}
