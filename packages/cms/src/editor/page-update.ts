import { isRenderedAttribute } from '../list-item.ts'
import type { Attribute } from '../types.ts'
import { CSS } from './constants.ts'
import { dropUnsaved } from './list-editing.ts'
import { hasOwnText, ownTextOf } from './own-text.ts'

/**
 * A dev server may patch the live page to a new render instead of reloading it. The patch makes the DOM
 * what the server sent: every attribute the editor set and every unsaved edit it painted is gone, and
 * CMS IDs, which count the page's elements, may name other elements. No event says so. These helpers
 * notice it and tell which element of the new render is which of the old one.
 */

/** A CMS element of one render. */
export interface PageElement {
	id: string
	el: HTMLElement
	/** Its tag and, when the page marks it with a field address, that field: one never becomes an element with another. */
	kind: string
	/** What the server rendered in it. */
	content: { src: string; href: string; text: string }
	/** Its kind and content. */
	key: string
	/** The elements in it with their text (see `formattingOf`): an edit can write them along with the text. */
	formatting: string
}

/** What the server rendered in an element an edit is painted on, where it differs from what the element shows. */
export interface RenderedState {
	html?: string
	src?: string
	href?: string
}

/** The text HTML renders, with whitespace collapsed. */
export function textOfHtml(html: string): string {
	const template = document.createElement('template')
	template.innerHTML = html
	return collapse(template.content.textContent)
}

/**
 * The elements in some HTML, such as bold text or the items of a list, each with its attributes and text. Of a
 * CMS element only that it is there: it has edits of its own. Of an item only what a save writes: an empty one, or
 * the line break left in one that was emptied, is in the editor alone.
 */
function formattingOf(html: string): string {
	const template = document.createElement('template')
	template.innerHTML = html
	for (const item of Array.from(template.content.children)) {
		if (!(item instanceof HTMLLIElement)) continue
		dropUnsaved(item)
		if (!item.innerHTML.trim()) item.remove()
	}
	return Array.from(template.content.querySelectorAll('*'), el => {
		return el.closest(`[${CSS.ID_ATTRIBUTE}]`) ? el.tagName : `${[el.tagName, ...ownAttributes(el)].join(' ')}:${collapse(el.textContent)}`
	}).join('|')
}

/** The attributes of an element in a fixed order, without those the renderer and the editor put on it. */
function ownAttributes(el: Element): string[] {
	const isStyled = el.hasAttribute('data-cms-styled')
	return Array.from(el.attributes)
		.filter(({ name }) => !isRenderedAttribute(name) && name !== 'contenteditable')
		// A styled text has its class shown by a style of the editor's.
		.filter(({ name }) => !isStyled || name !== 'style')
		.map(({ name, value }) => `${name}=${value}`)
		.filter(attribute => attribute !== 'class=')
		.sort()
}

/**
 * Whether two pieces of HTML have the same text and formatting, whatever the editor or the renderer put on their elements.
 * `el` is the one they are the content of: when it has a text of its own, only that counts.
 */
export function showsTheSame(html: string, other: string, el: HTMLElement): boolean {
	if (hasOwnText(el)) return shownTextOf(el, html) === shownTextOf(el, other)
	const [one, two] = [spaceItems(html), spaceItems(other)]
	return textOfHtml(one) === textOfHtml(two) && formattingOf(one) === formattingOf(two)
}

/** The spaces between the items of a list are the source's: an item added in the editor has none around it. */
function spaceItems(html: string): string {
	return html.replace(/<li\b|<\/li>/gi, tag => tag.startsWith('</') ? `${tag} ` : ` ${tag}`)
}

/** The text a person sees in some HTML, each item of a list and each broken line on a line of its own. */
export function readableText(html: string): string {
	const template = document.createElement('template')
	template.innerHTML = html.replace(/\s+/g, ' ')
	for (const br of template.content.querySelectorAll('br')) br.replaceWith('\n')
	for (const item of template.content.querySelectorAll('li')) item.append('\n')
	return (template.content.textContent ?? '').split('\n').map(collapse).filter(Boolean).join('\n')
}

function collapse(text: string | null): string {
	return (text ?? '').replace(/\s+/g, ' ').trim()
}

function isList(el: HTMLElement): boolean {
	return el.tagName === 'UL' || el.tagName === 'OL'
}

/** The text an element with this HTML shows as its own: without the elements beside it where it has one value to edit. */
function shownTextOf(el: HTMLElement, html: string): string {
	if (!hasOwnText(el)) return textOfHtml(html)
	const template = document.createElement('template')
	template.innerHTML = html
	return collapse(ownTextOf(template.content))
}

/** The text an element is recognized by. A list loses its spaces: those between items are the source's, and an item added in the editor has none around it. */
function identifyingText(el: HTMLElement, text: string): string {
	return isList(el) ? text.replace(/\s+/g, '') : text
}

/** The field an element is marked with. An index in its path is left open: an item keeps its text, not its index, when the list changes. */
function markedField(el: HTMLElement): string {
	const address = el.getAttribute('data-nua-field') ?? ''
	const hash = address.indexOf('#') + 1
	return address.slice(0, hash) + address.slice(hash).split('.').map(part => /^\d+$/.test(part) ? '*' : part).join('.')
}

/** The page's CMS elements in order, one per ID. */
export function listPageElements(rendered: (el: HTMLElement, id: string) => RenderedState): PageElement[] {
	const byId = new Map<string, PageElement>()
	for (const el of document.querySelectorAll<HTMLElement>(`[${CSS.ID_ATTRIBUTE}]`)) {
		const id = el.getAttribute(CSS.ID_ATTRIBUTE)
		if (!id || byId.has(id)) continue
		const kind = `${el.tagName}${el.getAttribute('data-nua-prop') ?? ''}|${markedField(el)}`
		const text = hasOwnText(el) ? collapse(ownTextOf(el)) : identifyingText(el, collapse(el.textContent))
		const shown = { src: el.getAttribute('src') ?? '', href: el.getAttribute('href') ?? '', text }
		const state = rendered(el, id)
		// The elements beside a text of its own can follow from it, as the label of a link to the heading does.
		const formatting = hasOwnText(el) ? '' : formattingOf(state.html ?? el.innerHTML)
		byId.set(id, withContent({ id, el, kind, content: shown, key: '', formatting }, state))
	}
	return [...byId.values()]
}

/** The element as it is when the server renders this in it. */
function withContent(element: PageElement, { html, src, href }: RenderedState): PageElement {
	const content = {
		src: src ?? element.content.src,
		href: href ?? element.content.href,
		text: html === undefined ? element.content.text : identifyingText(element.el, shownTextOf(element.el, html)),
	}
	return { ...element, content, key: [element.kind, content.src, content.href, content.text].join('|') }
}

/** The elements of the old render, those whose saved content the new render already shows with that content. */
export function withSavedContent(before: PageElement[], after: PageElement[], savedContent: ReadonlyMap<string, RenderedState>): PageElement[] {
	const count = (elements: PageElement[], key: string) => elements.filter(el => el.key === key).length
	return before.map((old) => {
		const content = savedContent.get(old.id)
		if (!content) return old
		const saved = withContent(old, content)
		return count(after, saved.key) > count(before, saved.key) ? saved : old
	})
}

export interface PageMatch {
	/** The element of the new render each one of the old render became, by old ID. */
	matched: Map<string, PageElement>
	/** The old IDs matched by nothing but their place, so possibly another element. */
	guessed: Set<string>
}

/**
 * Match the elements of two renders. An update changes one place of a page as a rule, so what is the same
 * from the start and from the end is matched first, which keeps repeated texts apart. Between them an
 * element is found by content nothing else there has, by its field, or by its place when as many elements
 * came out as went in. One found in no way is missing. Two elements that render the same in the same
 * place cannot be told apart: the first one is taken. `known` are the new IDs of elements that whoever
 * changed the page left in it, by their old ones: those are not searched for.
 */
export function matchPageElements(before: PageElement[], after: PageElement[], known?: ReadonlyMap<string, string>): PageMatch {
	const matched = new Map<string, PageElement>()
	const guessed = new Set<string>()
	if (known?.size) {
		const byId = new Map(after.map(el => [el.id, el]))
		for (const { id } of before) {
			const next = byId.get(known.get(id) ?? '')
			if (next) matched.set(id, next)
		}
		const found = new Set(matched.values())
		before = before.filter(({ id }) => !matched.has(id))
		after = after.filter(el => !found.has(el))
	}
	let start = 0
	while (start < before.length && start < after.length && before[start]!.key === after[start]!.key) {
		matched.set(before[start]!.id, after[start]!)
		start++
	}
	let endBefore = before.length
	let endAfter = after.length
	while (endBefore > start && endAfter > start && before[endBefore - 1]!.key === after[endAfter - 1]!.key) {
		matched.set(before[--endBefore]!.id, after[--endAfter]!)
	}

	const oldRest = before.slice(start, endBefore)
	const newRest = after.slice(start, endAfter)
	const taken = new Set<PageElement>()
	const matchUnique = (by: 'key' | 'kind', candidates: PageElement[]) => {
		for (const old of candidates) {
			const same = newRest.filter(el => el[by] === old[by])
			if (matched.has(old.id) || same.length !== 1 || taken.has(same[0]!) || oldRest.filter(el => el[by] === old[by]).length !== 1) continue
			matched.set(old.id, same[0]!)
			taken.add(same[0]!)
		}
	}
	matchUnique('key', oldRest)
	const isMarked = (el: PageElement) => !el.kind.endsWith('|')
	matchUnique('kind', oldRest.filter(el => isMarked(el) && !el.kind.includes('*')))
	if (oldRest.length === newRest.length) {
		oldRest.forEach((old, i) => {
			const next = newRest[i]!
			if (matched.has(old.id) || taken.has(next) || next.kind !== old.kind) return
			matched.set(old.id, next)
			if (!isMarked(old)) guessed.add(old.id)
		})
	}
	return { matched, guessed }
}

/**
 * Put an edit of an element's attributes or classes on what the new render has: the values the user did
 * not change, and where each is written in the source, are the new ones. `overwrites` is true when a
 * value the user did change was changed to something else in the page too.
 */
export function rebaseAttributes(
	original: Record<string, Attribute>,
	edited: Record<string, Attribute>,
	fresh: Record<string, Attribute>,
): { original: Record<string, Attribute>; edited: Record<string, Attribute>; isDirty: boolean; overwrites: boolean } {
	const copy = () => Object.fromEntries(Object.entries(fresh).map(([name, attribute]) => [name, { ...attribute }]))
	const rebased = { original: copy(), edited: copy(), isDirty: false, overwrites: false }
	for (const name of new Set([...Object.keys(original), ...Object.keys(edited)])) {
		const value = edited[name]?.value
		if (value === original[name]?.value) continue
		if (value === undefined) delete rebased.edited[name]
		else rebased.edited[name] = { ...fresh[name], value }
		if (value === fresh[name]?.value) continue
		rebased.isDirty = true
		if (fresh[name]?.value !== original[name]?.value) rebased.overwrites = true
	}
	return rebased
}

/** Edited content with the IDs of the CMS elements nested in it replaced by those of the new render. */
export function renameNestedIds(content: string, matched: ReadonlyMap<string, { id: string }>): string {
	return content.replace(/(data-cms-id="|\{\{cms:)([^"}]+)/g, (whole, prefix: string, id: string) => {
		const next = matched.get(id)
		return next ? prefix + next.id : whole
	})
}

/**
 * Call `onUpdate` when the page was patched under the editor. `wired` returns the elements the editor set
 * up, with the ID each had then. The editor always leaves `contenteditable` on those as `true` or `false`,
 * so one without it was rewritten. A page none of whose set up elements is left was replaced as a whole.
 * `onUpdate` runs before the browser paints, or moves the focus off an element that stopped being editable.
 * What it changes itself is not reported.
 */
export function watchPageUpdates(wired: () => ReadonlyMap<HTMLElement, string>, onUpdate: () => void): () => void {
	const pathname = window.location.pathname
	const observer = new MutationObserver((records) => {
		// A client router's navigation is another page, not an update of this one.
		if (window.location.pathname !== pathname) return
		const elements = wired()
		const isRewritten = ({ type, target }: MutationRecord) =>
			type === 'attributes' && target instanceof HTMLElement && target.isConnected && elements.has(target)
			&& (!target.hasAttribute('contenteditable') || target.getAttribute(CSS.ID_ATTRIBUTE) !== elements.get(target))
		const isReplaced = () =>
			elements.size > 0 && records.some(({ type }) => type === 'childList')
			&& ![...elements.keys()].some(el => el.isConnected)
			&& document.querySelector(`[${CSS.ID_ATTRIBUTE}]`) !== null
		if (!records.some(isRewritten) && !isReplaced()) return
		onUpdate()
		observer.takeRecords()
	})
	observer.observe(document.documentElement, {
		subtree: true,
		childList: true,
		attributes: true,
		attributeFilter: ['contenteditable', CSS.ID_ATTRIBUTE],
	})
	return () => observer.disconnect()
}

/** A selection inside an element, counted in characters of its text, so it can be set again on new nodes. */
export interface TextSelection {
	start: number
	end: number
	/** The item of a list the characters are counted in: the end of one and the start of the next, or an empty one, are the same count in the whole list. */
	item?: number
}

export function readTextSelection(el: HTMLElement): TextSelection | null {
	const selection = window.getSelection()
	const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
	if (!range || !el.contains(range.commonAncestorContainer)) return null
	const item = isList(el) ? [...el.children].findIndex(child => child.contains(range.commonAncestorContainer)) : -1
	const before = document.createRange()
	before.selectNodeContents(el.children[item] ?? el)
	before.setEnd(range.startContainer, range.startOffset)
	const start = before.toString().length
	return { start, end: start + range.toString().length, ...(item >= 0 && { item }) }
}

export function writeTextSelection(el: HTMLElement, { start, end, item }: TextSelection): void {
	const root = (item === undefined ? undefined : el.children[item]) ?? el
	const range = document.createRange()
	range.selectNodeContents(root)
	range.collapse(!root.textContent)
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
	let offset = 0
	let started = false
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const length = node.nodeValue?.length ?? 0
		if (!started && start <= offset + length) {
			range.setStart(node, start - offset)
			started = true
		}
		if (started && end <= offset + length) {
			range.setEnd(node, end - offset)
			break
		}
		offset += length
	}
	const selection = window.getSelection()
	selection?.removeAllRanges()
	selection?.addRange(range)
}
