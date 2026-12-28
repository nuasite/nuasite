/** What the page says of the lists written in its templates, shared by the server that writes it and the editor that reads it. */

import { isAddressAttribute } from './link-address.ts'

/**
 * On the items of a list edited as a whole: the item's opening tag as the source has it, encoded as a URI component.
 * It stays true through saves and reloads, whatever becomes of the other items. The editor puts a `+` before it on an
 * item made from that one.
 */
export const LIST_ITEM_ATTRIBUTE = 'data-cms-list-item'

/** The same on the links in those items. The `+` is on the second part of a link split in two. */
export const LIST_LINK_ATTRIBUTE = 'data-cms-list-link'

/** On a list whose items are edited one by one: why it is not edited as a whole. */
export const SPLIT_LIST_ATTRIBUTE = 'data-cms-split-list'

/**
 * - `link`: an item has a link in it. Only servers from before links were a part of such lists say so
 * - `nested`: it has a list in it, or is in an item of one
 * - `content`: an item holds something else than text, such as an image or a component, or has no text
 * - `code`: an expression, a directive or a comment in the source
 * - `around`: there is text next to it in the same block, which is edited as one text with it
 * - `uncertain`: it is not certain where the source has it
 */
export type SplitListReason = 'link' | 'nested' | 'content' | 'code' | 'around' | 'uncertain'

/** An attribute of an opening tag: its name and, when it has a value, `=` and that. Not a directive (`class:list`), nor a value in backticks. */
const ATTRIBUTE = /\s+([^\s"'<>/=`:{}]+)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`{}]+))?/g
const PLAIN_TAGS = { li: plainTag('li'), a: plainTag('a') }

function plainTag(name: string): RegExp {
	return new RegExp(`^<${name}(?:${ATTRIBUTE.source})*\\s*>$`)
}

/** Whether an opening tag has only attributes with a plain value, and no address of a content entry: that names one element. */
export function isPlainTag(name: 'li' | 'a', open: string): boolean {
	return PLAIN_TAGS[name].test(open) && !/\sdata-nua-/.test(open)
}

/** The opening tag a mark says the element has, `null` when it is not a plain one. */
export function markedTag(name: 'li' | 'a', mark: string): string | null {
	let open: string
	try {
		open = decodeURIComponent(mark.replace(/^\+/, ''))
	} catch {
		return null
	}
	if (!isPlainTag(name, open)) return null
	return mark.startsWith('+') ? copiedTag(open) : open
}

const UNIQUE_ATTRIBUTE =
	/^(?:id|value|title|itemid|accesskey|autofocus|aria-(?:current|label|posinset|labelledby|describedby|details|controls|owns|flowto)|data-(?:[\w-]+-)?(?:id|key|index|slug|testid))$/i

/** Whether an attribute says something of one item only, so that a new item made from it goes without. */
export function belongsToOneItem(name: string, value: string): boolean {
	return UNIQUE_ATTRIBUTE.test(name) || /view-transition-name|anchor-name/.test(value)
}

/** The opening tag of an element made from one with this tag. */
export function copiedTag(open: string): string {
	return open.replace(ATTRIBUTE, (attribute, name: string, value: string | undefined) => belongsToOneItem(name, value ?? '') ? '' : attribute)
}

/** The `on…` attributes of an opening tag, as written. */
export function scriptsOf(open: string): string[] {
	return [...open.matchAll(ATTRIBUTE)].filter(([, name]) => /^on/i.test(name!)).map(([attribute]) => attribute.trim())
}

/** The addresses in an opening tag, each as written. */
export function addressesOf(open: string): string[] {
	return [...open.matchAll(ATTRIBUTE)].flatMap(([, name, value]) => {
		return value && isAddressAttribute(name!) ? [value.replace(/^\s*=\s*/, '').replace(/^(["'])(.*)\1$/s, '$2')] : []
	})
}

/** Whether the renderer or the CMS puts an attribute with this name on elements. Astro's router has some that a page's author writes. */
export function isRenderedAttribute(name: string): boolean {
	return /^data-(?:cms-|astro-(?!(?:reload|prefetch|history)$))/.test(name)
}

/** A URL without braces, which would be an expression in a template. */
export function urlForTemplate(url: string): string {
	return url.replaceAll('{', '%7B').replaceAll('}', '%7D')
}

/** The mark of a link that leads to `url`, with the rest of its tag as it is; `null` when the mark is not a plain link's. */
export function markWithUrl(mark: string, url: string): string | null {
	const copied = mark.startsWith('+') ? '+' : ''
	const open = markedTag('a', mark.slice(copied.length))
	if (open === null) return null
	const spelled = urlForTemplate(url).replace(/&/g, '&amp;')
	const spell = (quote: string) => `href=${quote}${spelled.replaceAll(quote, quote === '"' ? '&quot;' : '&#39;')}${quote}`
	let isWritten = false
	const written = open.replace(ATTRIBUTE, (attribute, name: string, value: string | undefined) => {
		if (isWritten || name.toLowerCase() !== 'href') return attribute
		isWritten = true
		return `${attribute.match(/^\s+/)![0]}${spell(value?.trimEnd().endsWith("'") ? "'" : '"')}`
	})
	return copied + encodeURIComponent(isWritten ? written : open.replace(/^<a/, () => `<a ${spell('"')}`))
}
