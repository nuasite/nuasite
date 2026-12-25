/** What the page says of the lists written in its templates, shared by the server that writes it and the editor that reads it. */

/**
 * On the items of a list whose items do not all have the same opening tag: the tag as the source has it, encoded
 * as a URI component. It stays true through saves and reloads, whatever becomes of the other items. The editor
 * puts a `+` before it on an item made from that one.
 */
export const LIST_ITEM_ATTRIBUTE = 'data-cms-list-item'

/** On a list whose items are edited one by one: why it is not edited as a whole. */
export const SPLIT_LIST_ATTRIBUTE = 'data-cms-split-list'

/**
 * - `link`: an item has a link in it
 * - `nested`: it has a list in it, or is in an item of one
 * - `content`: an item holds something else than text, such as an image or a component
 * - `code`: an expression, a directive or a comment in the source
 * - `around`: there is text next to it in the same block, which is edited as one text with it
 * - `uncertain`: it is not certain where the source has it
 */
export type SplitListReason = 'link' | 'nested' | 'content' | 'code' | 'around' | 'uncertain'

const UNIQUE_ATTRIBUTE =
	/^(?:id|value|title|itemid|accesskey|autofocus|aria-(?:current|label|posinset|labelledby|describedby|details|controls|owns|flowto)|data-(?:[\w-]+-)?(?:id|key|index|slug|testid))$/i

/** Whether an attribute says something of one item only, so that a new item made from it goes without. */
export function belongsToOneItem(name: string, value: string): boolean {
	return UNIQUE_ATTRIBUTE.test(name) || /view-transition-name|anchor-name/.test(value)
}
