/**
 * A plain list written in a template (`<ul><li>One</li><li>Two</li></ul>`), edited and
 * saved as a whole: items can be added, removed and moved, not only reworded.
 *
 * Only a list the source spells out qualifies. Each item is a bare `<li>` holding text and
 * inline formatting. An item with attributes, a link, an image, a component, a nested list or
 * an expression means more than its text, so such a list keeps its items as separate elements.
 */

import { type HTMLElement as ParsedElement, parse } from 'node-html-parser'
import { type ElementSpan, findElements, lineEnd, lineOf, lineStart, locateSnippet } from './element-span.ts'
import { escapeTemplateText } from './template-text.ts'

interface TemplateListItem {
	/** Offset of the item's `<li>`. */
	start: number
	/** Offset just past the item's `</li>`. */
	end: number
	inner: string
}

interface TemplateList {
	openEnd: number
	closeStart: number
	items: TemplateListItem[]
}

/** Whether an element inside an item is only formatting of its text: `className` is its class, if any. */
export type IsInlineFormatting = (tag: string, className: string) => boolean

/** A list in a template file: where it starts and its exact source. */
export interface LocatedTemplateList {
	line: number
	source: string
}

/** Read `source`, which is one list and nothing else; `null` when the list is not a plain one. */
function parseTemplateList(source: string, isInline?: IsInlineFormatting): TemplateList | null {
	const elements = findElements(source, 0, source.length)
	const list = elements[0]
	if (!list || list.start !== 0 || list.void || list.end !== source.length || !isList(list)) return null

	const inner = source.slice(list.openEnd, list.closeStart)
	// An expression can render anything, and a comment would be lost or moved by a rewrite.
	if (/[{}]|<!--/.test(inner)) return null

	const items: TemplateListItem[] = []
	let end = list.openEnd
	for (const element of elements.slice(1)) {
		if (element.start < end) {
			const openTag = source.slice(element.start, element.openEnd)
			const className = parse(openTag).querySelector('*')?.getAttribute('class') ?? ''
			if (element.name !== element.tag || isList(element) || (isInline && !isInline(element.tag, className))) return null
			continue
		}
		if (element.name !== 'li' || element.void || !/^<li\s*>$/.test(source.slice(element.start, element.openEnd))) return null
		if (source.slice(end, element.start).trim()) return null
		items.push({ start: element.start, end: element.end, inner: source.slice(element.openEnd, element.closeStart) })
		end = element.end
	}
	if (items.length === 0 || source.slice(end, list.closeStart).trim()) return null
	return { openEnd: list.openEnd, closeStart: list.closeStart, items }
}

function isList(element: ElementSpan): boolean {
	return element.name === 'ul' || element.name === 'ol'
}

/**
 * The plain list that opens on 1-based `line` of `content` and renders exactly `renderedItems`
 * (the inner HTML of each rendered item), or `null`. Comparing the items is what tells a list
 * the source spells out from one that only starts there. Of two such lists on the line neither is it.
 */
export function locateTemplateList(
	content: string,
	line: number,
	tag: string,
	renderedItems: string[],
	isInline: IsInlineFormatting,
): LocatedTemplateList | null {
	const from = lineStart(content, line)
	if (from < 0) return null
	const [list, another] = listsRendering(content, from, lineEnd(content, from), tag, renderedItems, isInline)
	return (!another && list) || null
}

/** Every plain list in the markup of `content` that renders exactly `renderedItems`, for a page that does not say where its elements come from. */
export function findTemplateLists(content: string, tag: string, renderedItems: string[], isInline: IsInlineFormatting): LocatedTemplateList[] {
	const markup = content.match(/^\s*---[\s\S]*?\n---/)?.[0].length ?? 0
	return listsRendering(content, markup, content.length, tag, renderedItems, isInline)
}

function listsRendering(
	content: string,
	from: number,
	to: number,
	tag: string,
	renderedItems: string[],
	isInline: IsInlineFormatting,
): LocatedTemplateList[] {
	const rendered = templateListKey(renderedItems)
	return findElements(content, from, to, tag).flatMap((element) => {
		const source = content.slice(element.start, element.end)
		const items = parseTemplateList(source, isInline)?.items
		return items && templateListKey(items.map(item => item.inner)) === rendered ? [{ line: lineOf(content, element.start), source }] : []
	})
}

/** What a list says, item by item (see `itemKey`): equal for lists that read and look the same. */
export function templateListKey(itemHtml: string[]): string {
	return itemHtml.map(itemKey).join('\u0004')
}

/** The text of each item, one per line. */
export function templateListText(itemHtml: string[]): string {
	return itemHtml.map(html => collapse(parse(html).text).trim()).join('\n')
}

/**
 * Write the list's items as the editor sent them. An item that says what the source already
 * says keeps its source text, wherever it moved, so a save changes only the lines it has to.
 * `originalItems` are those the edit began on. What the source has besides them (an item or bold text
 * someone added since) would be removed unseen, so then nothing is written.
 */
export function applyListChange(
	content: string,
	change: { sourceSnippet: string; sourceLine: number },
	items: string[],
	originalItems: string[],
	isInline: IsInlineFormatting,
): { success: true; content: string } | { success: false; error: string } {
	const source = change.sourceSnippet
	const list = source ? parseTemplateList(source) : null
	const at = list ? locateSnippet(content, source, change.sourceLine) : -1
	// The editor leaves out a line break at the end of an item: it cannot tell it from its own.
	const shownItems = (inner: string[]) => templateListKey(inner.map(item => item.replace(/(?:\s*<br\s*\/?>)+\s*$/i, '')))
	if (!list || at < 0 || shownItems(list.items.map(item => item.inner)) !== shownItems(originalItems)) {
		return { success: false, error: 'The list is no longer in the file as the page showed it. Reload the page and edit it again' }
	}

	const wanted = items.map(item => item.trim()).filter(item => collapse(parse(item).text).trim())
	if (wanted.length === 0) return { success: false, error: 'A list needs at least one item with text' }
	if (!wanted.every(item => holdsOnlyInline(item, isInline))) {
		return { success: false, error: 'A list item can hold only text and inline formatting' }
	}

	const unused = list.items.map(item => ({ key: itemKey(item.inner), source: source.slice(item.start, item.end) }))
	const written = wanted.map(item => {
		const key = itemKey(item)
		const same = unused.findIndex(candidate => candidate.key === key)
		return same >= 0 ? unused.splice(same, 1)[0]!.source : `<li>${escapeTemplateText(item, true)}</li>`
	})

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
			const attributes = Object.entries(el.attributes)
				.filter(([name]) => !name.startsWith('data-astro-') && !name.startsWith('data-cms-'))
				.map(([name, value]) => `${name}=${name === 'class' ? value.split(/\s+/).filter(token => !SCOPE_CLASS.test(token)).join(' ') : value}`)
				.filter(attribute => attribute !== 'class=')
				.sort()
			// The control characters keep a tag apart from text that reads the same.
			return `\u0001${[el.tagName.toLowerCase(), ...attributes].join('\u0002')}\u0001${write(el)}\u0003`
		}).join('')
	// The editor sends a non-breaking space next to formatting as a plain one.
	return collapse(write(parse(html)).replace(/\u00a0/g, ' ')).trim()
}

/** The class Astro scopes a component's styles with under `scopedStyleStrategy: 'class'`. */
const SCOPE_CLASS = /^astro-[a-z0-9]{8}$/

/** Collapse the whitespace HTML collapses: a non-breaking space stays. */
function collapse(text: string): string {
	return text.replace(/[ \t\r\n\f]+/g, ' ')
}
