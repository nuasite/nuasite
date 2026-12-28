/**
 * A plain list written in a template (`<ul><li>One</li><li>Two</li></ul>`), edited and
 * saved as a whole: items can be added, removed and moved, not only reworded.
 *
 * Only a list the source spells out qualifies. Each item is a `<li>` with plain attributes, if any,
 * holding text, inline formatting and links with a text and plain attributes. An item with an image, a
 * component, a nested list or an expression means more than its text, so such a list keeps its items as
 * separate elements.
 *
 * An item and a link keep their opening tag as written, wherever they go. The page says which one each has
 * (see `LIST_ITEM_ATTRIBUTE`): its text would not tell, and the browser spells attributes its own way.
 */

import { type HTMLElement as ParsedElement, parse } from 'node-html-parser'
import { ADDRESS_REFUSED, isAllowedAddress } from '../link-address.ts'
import {
	addressesOf,
	copiedTag,
	isPlainTag,
	isRenderedAttribute,
	LIST_LINK_ATTRIBUTE,
	markedTag,
	scriptsOf,
	type SplitListReason,
} from '../list-item.ts'
import { type ElementSpan, findElements, lineEnd, lineOf, lineStart, locateSnippet } from './element-span.ts'
import { escapeTemplateText } from './template-text.ts'

interface TemplateListItem {
	/** Offset of the item's `<li>`. */
	start: number
	/** Offset just past the item's `</li>`. */
	end: number
	/** The item's opening tag. */
	open: string
	inner: string
}

interface TemplateList {
	openEnd: number
	closeStart: number
	items: TemplateListItem[]
	/** The opening tags of the links in the items, in order. */
	links: string[]
}

/** Whether an element inside an item is only formatting of its text: `className` is its class, if any. */
export type IsInlineFormatting = (tag: string, className: string) => boolean

/** An item as the page shows it. */
export interface RenderedListItem {
	innerHTML: string
	attributes: Record<string, string>
}

/** A list in a template file: where it starts and its exact source. */
export interface LocatedTemplateList {
	line: number
	source: string
	/** What to mark each rendered item with: the tag it has in the source. */
	itemMarks: string[]
	/** The same for the links in the items, in order. */
	linkMarks: string[]
}

/** Read `source`, which is one list and nothing else; the reason when the list is not a plain one. */
function parseTemplateList(source: string, isInline?: IsInlineFormatting): TemplateList | SplitListReason {
	const elements = findElements(source, 0, source.length)
	const list = elements[0]
	if (!list || list.start !== 0 || list.void || list.end !== source.length || !isList(list)) return 'uncertain'

	const inner = source.slice(list.openEnd, list.closeStart)
	// An expression can render anything, and a comment would be lost or moved by a rewrite.
	if (/[{}]|<!--/.test(inner)) return 'code'

	const items: TemplateListItem[] = []
	const links: string[] = []
	let end = list.openEnd
	let linkEnd = 0
	for (const element of elements.slice(1)) {
		const open = source.slice(element.start, element.openEnd)
		const content = source.slice(element.openEnd, element.closeStart)
		if (element.start < end) {
			if (element.name !== element.tag) return 'content'
			if (element.tag === 'a') {
				if (!isPlainTag('a', open)) return 'code'
				// A link without a text is an icon or an anchor, and would go with an edit: one that lost its text does.
				if (element.start < linkEnd || !hasText(content)) return 'content'
				links.push(open)
				linkEnd = element.end
				continue
			}
			const className = parse(open).querySelector('*')?.getAttribute('class') ?? ''
			if (isList(element) || (isInline && !isInline(element.tag, className))) return reasonOfTag(element.tag)
			continue
		}
		if (element.name !== 'li' || element.void) return 'content'
		if (!isPlainTag('li', open)) return 'code'
		// An item without a text goes with a save: it is one the editor left empty, not an icon or a divider.
		if (source.slice(end, element.start).trim() || !hasText(content)) return 'content'
		items.push({ start: element.start, end: element.end, open, inner: content })
		end = element.end
	}
	if (items.length === 0 || source.slice(end, list.closeStart).trim()) return 'content'
	return { openEnd: list.openEnd, closeStart: list.closeStart, items, links }
}

function hasText(html: string): boolean {
	return parse(html).text.trim() !== ''
}

function isList(element: ElementSpan): boolean {
	return element.name === 'ul' || element.name === 'ol'
}

function reasonOfTag(tag: string): SplitListReason {
	return tag === 'ul' || tag === 'ol' ? 'nested' : 'content'
}

/** Why a list with these tags in its items is not a plain one, as far as the page can tell. */
export function splitReasonOf(tags: Array<{ tag: string; className: string }>, isInline: IsInlineFormatting): SplitListReason {
	const other = tags.find(({ tag, className }) => tag !== 'a' && !isInline(tag, className))
	return other ? reasonOfTag(other.tag) : 'uncertain'
}

/**
 * The plain list that opens on 1-based `line` of `content` and renders exactly `rendered`, or why there
 * is none. Comparing the items is what tells a list the source spells out from one that only starts
 * there. Of two such lists on the line neither is it.
 */
export function locateTemplateList(
	content: string,
	line: number,
	tag: string,
	rendered: RenderedListItem[],
	isInline: IsInlineFormatting,
): LocatedTemplateList | SplitListReason {
	const from = lineStart(content, line)
	if (from < 0) return 'uncertain'
	const to = lineEnd(content, from)
	const [list, another] = listsRendering(content, from, to, tag, rendered, isInline)
	if (list) return another ? 'uncertain' : list
	const [element, other] = findElements(content, from, to, tag)
	const parsed = element && !other ? parseTemplateList(content.slice(element.start, element.end), isInline) : 'uncertain'
	return typeof parsed === 'string' ? parsed : 'uncertain'
}

/** Every plain list in the markup of `content` that renders exactly `rendered`, for a page that does not say where its elements come from. */
export function findTemplateLists(content: string, tag: string, rendered: RenderedListItem[], isInline: IsInlineFormatting): LocatedTemplateList[] {
	const markup = content.match(/^\s*---[\s\S]*?\n---/)?.[0].length ?? 0
	return listsRendering(content, markup, content.length, tag, rendered, isInline)
}

function listsRendering(
	content: string,
	from: number,
	to: number,
	tag: string,
	rendered: RenderedListItem[],
	isInline: IsInlineFormatting,
): LocatedTemplateList[] {
	const text = templateListKey(rendered.map(item => item.innerHTML))
	const tags = rendered.map(item => attributesKey(item.attributes)).join('\u0004')
	return findElements(content, from, to, tag).flatMap((element) => {
		const source = content.slice(element.start, element.end)
		const list = parseTemplateList(source, isInline)
		if (typeof list === 'string' || templateListKey(list.items.map(item => item.inner)) !== text) return []
		if (list.items.map(({ open }) => attributesKey(parse(open).querySelector('li')?.attributes ?? {})).join('\u0004') !== tags) return []
		return [{
			line: lineOf(content, element.start),
			source,
			itemMarks: list.items.map(({ open }) => encodeURIComponent(open)),
			linkMarks: list.links.map(encodeURIComponent),
		}]
	})
}

/** The opening tag every item of the list has, a new one included; `null` when it matters which item is which. */
function sharedTag({ items }: TemplateList): string | null {
	const { open } = items[0]!
	return items.every(item => item.open === open) && copiedTag(open) === open ? open : null
}

/**
 * Gives out opening tags to the elements that claim them: each as often as the source has it, and once when it
 * does not have it any more. One claimed again is a copy, and goes without what belongs to one element.
 */
function claimTags(source: string[]): (open: string) => string {
	const claimed = new Map<string, number>()
	return (open) => {
		const times = (claimed.get(open) ?? 0) + 1
		claimed.set(open, times)
		return times > Math.max(1, source.filter(tag => tag === open).length) ? copiedTag(open) : open
	}
}

/** The opening tag of a link as a browser writes it: no text of an item has a `<` in it. */
const LINK_TAG = /<a(?=[\s>])(?:"[^"]*"|'[^']*'|[^"'>])*>/gi
const MARKED_LINK = new RegExp(`<a ${LIST_LINK_ATTRIBUTE}="([^"]*)">`, 'g')

/**
 * The item with nothing but a mark on each link, `null` when it is not known what one of them is in the source.
 * A link without a mark, from an editor older than those, is the one of the source with the same attributes.
 */
function markLinks(html: string, links: string[], claim: (open: string) => string = open => open): string | null {
	let isKnown = true
	const marked = html.replace(LINK_TAG, (tag) => {
		const attributes = parse(tag).querySelector('a')?.attributes ?? {}
		const mark = attributes[LIST_LINK_ATTRIBUTE]
		// Those editors leave out every attribute of Astro's.
		const keyOf = (all: Record<string, string>) => {
			return attributesKey(Object.fromEntries(Object.entries(all).filter(([name]) => !name.startsWith('data-astro-'))))
		}
		const open = mark
			? markedTag('a', mark)
			: links.find(link => keyOf(parse(link).querySelector('a')?.attributes ?? {}) === keyOf(attributes))
		if (!open) {
			isKnown = false
			return tag
		}
		return `<a ${LIST_LINK_ATTRIBUTE}="${encodeURIComponent(claim(open))}">`
	})
	return isKnown ? marked : null
}

/** The item with the opening tag of each link in place of its mark. */
function writeLinks(marked: string): string {
	return marked.replace(MARKED_LINK, (_tag, mark: string) => decodeURIComponent(mark))
}

/** What a list says, item by item (see `itemKey`): equal for lists that read and look the same. */
export function templateListKey(itemHtml: string[]): string {
	return itemHtml.map(itemKey).join('\u0004')
}

/** The text of each item, one per line. */
export function templateListText(itemHtml: string[]): string {
	return itemHtml.map(html => collapse(parse(html).text).trim()).join('\n')
}

const LIST_CHANGED = 'The list is no longer in the file as the page showed it. Reload the page and edit it again'

/**
 * Write the list's items as the editor sent them. An item that says what the source already
 * says keeps its source text, wherever it moved, so a save changes only the lines it has to.
 * `marks` are the items' `LIST_ITEM_ATTRIBUTE`. `originalItems` and `originalMarks` are those the edit
 * began on. What the source has besides them (an item, bold text or a class someone added since) would be
 * removed unseen, so then nothing is written.
 */
export function applyListChange(
	content: string,
	change: { sourceSnippet: string; sourceLine: number },
	{ items, marks, originalItems, originalMarks }: { items: string[]; marks: string[]; originalItems: string[]; originalMarks: string[] },
	isInline: IsInlineFormatting,
): { success: true; content: string } | { success: false; error: string } {
	const source = change.sourceSnippet
	const list = source ? parseTemplateList(source) : 'uncertain'
	if (typeof list === 'string') return { success: false, error: LIST_CHANGED }
	const at = locateSnippet(content, source, change.sourceLine)
	// The editor leaves out a line break at the end of an item: it cannot tell it from its own.
	const shownItems = (inner: string[]) => templateListKey(inner.map(item => item.replace(/(?:\s*<br\s*\/?>)+\s*$/i, '')))
	const shown = originalItems.map(item => markLinks(item, list.links))
	if (at < 0 || !shown.every(item => item !== null) || shownItems(list.items.map(item => item.inner)) !== shownItems(shown.map(writeLinks))) {
		return { success: false, error: LIST_CHANGED }
	}

	const wanted = items.map((item, i) => ({ html: item.trim(), mark: marks[i] ?? '' })).filter(({ html }) => hasText(html))
	if (wanted.length === 0) return { success: false, error: 'A list needs at least one item with text' }
	if (!wanted.every(({ html }) => holdsOnlyInline(html, isInline))) {
		return { success: false, error: 'A list item can hold only text, inline formatting and links' }
	}

	const seen = new Set([...originalMarks, ...marks].flatMap(mark => mark ? [markedTag('li', mark), markedTag('li', `+${mark}`)] : []))
	if (seen.size > 0 && list.items.some(({ open }) => !seen.has(open))) return { success: false, error: LIST_CHANGED }

	const unused = new Set(list.items)
	const shared = sharedTag(list)
	const claimItem = claimTags(list.items.map(item => item.open))
	const claimLink = claimTags(list.links)
	// A mark comes with the request: an `on…` attribute is taken only from the file.
	const scripts = new Set([...list.items.map(item => item.open), ...list.links].flatMap(scriptsOf))
	const isScripted = (open: string) => scriptsOf(open).some(script => !scripts.has(script))
	// An address of the file stays, whatever it is: refusing it would block every other edit of the list.
	const addresses = new Set(list.links.flatMap(addressesOf))
	const isRefused = (open: string) => addressesOf(open).some(address => !addresses.has(address) && !isAllowedAddress(address))
	const written: string[] = []
	for (const { html, mark } of wanted) {
		const own = mark ? markedTag('li', mark) : shared
		const marked = markLinks(html, list.links, claimLink)
		if (own === null || marked === null) return { success: false, error: LIST_CHANGED }
		const open = claimItem(own)
		const links = [...marked.matchAll(MARKED_LINK)].map(([, link]) => decodeURIComponent(link!))
		if ([open, ...links].some(isScripted)) return { success: false, error: LIST_CHANGED }
		if (links.some(isRefused)) return { success: false, error: ADDRESS_REFUSED }
		const key = itemKey(writeLinks(marked))
		const from = [...unused].find(item => item.open === open && itemKey(item.inner) === key)
		if (from) unused.delete(from)
		written.push(from ? source.slice(from.start, from.end) : `${open}${writeLinks(escapeTemplateText(marked, true))}</li>`)
	}

	const before = source.slice(list.openEnd, list.items[0]!.start)
	const between = list.items.slice(1).map((item, i) => source.slice(list.items[i]!.end, item.start))
	const separator = between[0] ?? (before.includes('\n') ? before : '')
	const inner = written.map((item, i) => (i === 0 ? before : between[i - 1] ?? separator) + item).join('')
	const updated = source.slice(0, list.openEnd) + inner + source.slice(list.items.at(-1)!.end)
	return { success: true, content: content.slice(0, at) + updated + content.slice(at + source.length) }
}

function holdsOnlyInline(html: string, isInline: IsInlineFormatting): boolean {
	return parse(html, { comment: true }).querySelectorAll('*').every(el => {
		const tag = el.tagName.toLowerCase()
		return tag === 'a' || isInline(tag, el.getAttribute('class') ?? '')
	}) && !html.includes('<!--')
}

/**
 * What an item says: its text with entities decoded and whitespace collapsed, and its tags with
 * their attributes, leaving out those Astro and the editor add while rendering.
 */
function itemKey(html: string): string {
	const write = (node: ParsedElement): string =>
		node.childNodes.map(child => {
			if (child.nodeType === 3) return child.text
			if (child.nodeType !== 1) return ''
			const el = child as ParsedElement
			// The control characters keep a tag apart from text that reads the same.
			return `\u0001${[el.tagName.toLowerCase(), attributesKey(el.attributes)].filter(Boolean).join('\u0002')}\u0001${write(el)}\u0003`
		}).join('')
	// The editor sends a non-breaking space next to formatting as a plain one.
	return collapse(write(parse(html)).replace(/\u00a0/g, ' ')).trim()
}

function attributesKey(attributes: Record<string, string>): string {
	return Object.entries(attributes)
		.filter(([name]) => !isRenderedAttribute(name))
		.map(([name, value]) => `${name}=${name === 'class' ? value.split(/\s+/).filter(token => token && !SCOPE_CLASS.test(token)).join(' ') : value}`)
		.filter(attribute => attribute !== 'class=')
		.sort()
		.join('\u0002')
}

/** The class Astro scopes a component's styles with under `scopedStyleStrategy: 'class'`. */
const SCOPE_CLASS = /^astro-[a-z0-9]{8}$/

/** Collapse the whitespace HTML collapses: a non-breaking space stays. */
function collapse(text: string): string {
	return text.replace(/[ \t\r\n\f]+/g, ' ')
}
