/**
 * A plain list written in a template (`<ul><li>One</li><li>Two</li></ul>`), edited and
 * saved as a whole: items can be added, removed and moved, not only reworded.
 *
 * Only a list the source spells out qualifies. Each item is a `<li>` with plain attributes, if any,
 * holding text and inline formatting. An item with a link, an image, a component, a nested list or an
 * expression means more than its text, so such a list keeps its items as separate elements.
 *
 * An item keeps its opening tag as written, wherever it goes. Where the tags of a list differ, the page
 * says which one each item has (see `LIST_ITEM_ATTRIBUTE`): its text would not tell.
 */

import { type HTMLElement as ParsedElement, parse } from 'node-html-parser'
import { belongsToOneItem, type SplitListReason } from '../list-item.ts'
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
	/** What to mark each rendered item with, when the save has to know the tag it has in the source. */
	itemMarks?: string[]
}

/** An attribute of an opening tag: its name and, when it has a value, `=` and that. Not a directive (`class:list`), nor a value in backticks. */
const ATTRIBUTE = /\s+([^\s"'<>/=`:{}]+)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`{}]+))?/g
const PLAIN_ITEM_TAG = new RegExp(`^<li(?:${ATTRIBUTE.source})*\\s*>$`)

/** Read `source`, which is one list and nothing else; the reason when the list is not a plain one. */
function parseTemplateList(source: string, isInline?: IsInlineFormatting): TemplateList | SplitListReason {
	const elements = findElements(source, 0, source.length)
	const list = elements[0]
	if (!list || list.start !== 0 || list.void || list.end !== source.length || !isList(list)) return 'uncertain'

	const inner = source.slice(list.openEnd, list.closeStart)
	// An expression can render anything, and a comment would be lost or moved by a rewrite.
	if (/[{}]|<!--/.test(inner)) return 'code'

	const items: TemplateListItem[] = []
	let end = list.openEnd
	for (const element of elements.slice(1)) {
		const open = source.slice(element.start, element.openEnd)
		if (element.start < end) {
			if (element.name !== element.tag) return 'content'
			const className = parse(open).querySelector('*')?.getAttribute('class') ?? ''
			if (isList(element) || (isInline && !isInline(element.tag, className))) return reasonOfTag(element.tag)
			continue
		}
		if (element.name !== 'li' || element.void) return 'content'
		// An address of a content entry names one item, and a copy of the item would claim it too.
		if (!PLAIN_ITEM_TAG.test(open) || /\sdata-nua-/.test(open)) return 'code'
		if (source.slice(end, element.start).trim()) return 'content'
		items.push({ start: element.start, end: element.end, open, inner: source.slice(element.openEnd, element.closeStart) })
		end = element.end
	}
	if (items.length === 0 || source.slice(end, list.closeStart).trim()) return 'content'
	return { openEnd: list.openEnd, closeStart: list.closeStart, items }
}

function isList(element: ElementSpan): boolean {
	return element.name === 'ul' || element.name === 'ol'
}

function reasonOfTag(tag: string): SplitListReason {
	return tag === 'a' ? 'link' : tag === 'ul' || tag === 'ol' ? 'nested' : 'content'
}

/** Why a list with these tags in its items is not a plain one, as far as the page can tell. */
export function splitReasonOf(tags: Array<{ tag: string; className: string }>, isInline: IsInlineFormatting): SplitListReason {
	const other = tags.find(({ tag, className }) => !isInline(tag, className))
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
		const itemMarks = sharedTag(list) === null ? list.items.map(({ open }) => encodeURIComponent(open)) : undefined
		return [{ line: lineOf(content, element.start), source, itemMarks }]
	})
}

/** The opening tag every item of the list has, a new one included; `null` when it matters which item is which. */
function sharedTag({ items }: TemplateList): string | null {
	const { open } = items[0]!
	return items.every(item => item.open === open) && copiedTag(open) === open ? open : null
}

/** The opening tag a mark says the item has, `null` when it is none of a plain item. */
function markedTag(mark: string): string | null {
	let open: string
	try {
		open = decodeURIComponent(mark.replace(/^\+/, ''))
	} catch {
		return null
	}
	if (!PLAIN_ITEM_TAG.test(open) || /\sdata-nua-/.test(open)) return null
	return mark.startsWith('+') ? copiedTag(open) : open
}

/** The opening tag of a new item made from one with this tag. */
function copiedTag(open: string): string {
	return open.replace(ATTRIBUTE, (attribute, name: string, value: string | undefined) => belongsToOneItem(name, value ?? '') ? '' : attribute)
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
	if (at < 0 || shownItems(list.items.map(item => item.inner)) !== shownItems(originalItems)) return { success: false, error: LIST_CHANGED }

	const wanted = items.map((item, i) => ({ html: item.trim(), mark: marks[i] ?? '' })).filter(({ html }) => collapse(parse(html).text).trim())
	if (wanted.length === 0) return { success: false, error: 'A list needs at least one item with text' }
	if (!wanted.every(({ html }) => holdsOnlyInline(html, isInline))) {
		return { success: false, error: 'A list item can hold only text and inline formatting' }
	}

	const seen = new Set([...originalMarks, ...marks].flatMap(mark => mark ? [markedTag(mark), markedTag(`+${mark}`)] : []))
	if (seen.size > 0 && list.items.some(({ open }) => !seen.has(open))) return { success: false, error: LIST_CHANGED }

	const unused = new Set(list.items)
	const shared = sharedTag(list)
	const given = new Set<string>()
	const written: string[] = []
	for (const { html, mark } of wanted) {
		const own = mark ? markedTag(mark) : shared
		if (own === null) return { success: false, error: LIST_CHANGED }
		// Of two items that say they are the same one, the second is a copy.
		const open = given.has(own) ? copiedTag(own) : own
		// A mark comes with the request: a script is taken only from the file.
		if (/\son[a-z]+\s*=/i.test(open) && !list.items.some(item => item.open === open || copiedTag(item.open) === open)) {
			return { success: false, error: LIST_CHANGED }
		}
		given.add(open)
		const key = itemKey(html)
		const from = [...unused].find(item => item.open === open && itemKey(item.inner) === key)
		if (from) unused.delete(from)
		written.push(from ? source.slice(from.start, from.end) : `${open}${escapeTemplateText(html, true)}</li>`)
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
		return isInline(tag, el.getAttribute('class') ?? '')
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
		.filter(([name]) => !name.startsWith('data-astro-') && !name.startsWith('data-cms-'))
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
