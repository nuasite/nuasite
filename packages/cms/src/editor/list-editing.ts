/**
 * Typing in a list edited as a whole (a manifest entry with `isList`): the `<ul>` or `<ol>` is the
 * editable element and its `<li>` children are the items.
 *
 * What changes the items is done here rather than left to the browser. Left alone, browsers leave
 * the list on Enter in an empty item, unwrap an item into loose text on Backspace, and carry
 * inline styles over when they merge two.
 */

import {
	belongsToOneItem,
	isRenderedAttribute,
	LIST_ITEM_ATTRIBUTE,
	LIST_LINK_ATTRIBUTE,
	markedTag,
	markWithUrl,
	urlForTemplate,
} from '../list-item.ts'
import { getEditableHtmlFromElement, normalizeEditorSpaces } from './dom.ts'
import { typeInText } from './own-text.ts'

/** The bullet or number a pasted line starts with, as other apps write a list into plain text. */
const PASTED_BULLET = /^\s*(?:[-*+\u2022\u25E6\u25AA\u2023\u00B7\u2013]|\d{1,3}[.)])\s+/

const LINE_BREAK = /\r\n|[\r\n\u2028\u2029]/

/** The class Astro scopes a component's styles with under `scopedStyleStrategy: 'class'`. */
const SCOPE_CLASS = /^astro-[a-z0-9]{8}$/

function itemsOf(list: HTMLElement): HTMLElement[] {
	return Array.from(list.children).filter((child): child is HTMLElement => child instanceof HTMLElement && child.tagName === 'LI')
}

/** The item holding `node`, or `null` when it is outside every item of `list`. */
function itemHolding(list: HTMLElement, node: Node): HTMLElement | null {
	return itemsOf(list).find(item => item.contains(node)) ?? null
}

function isBlank(item: HTMLElement): boolean {
	return !item.textContent?.trim()
}

/** An item with nothing in it needs a line break to have a height and take the caret. */
function keepOpen(item: HTMLElement): void {
	if (!item.textContent && !item.querySelector('br')) item.replaceChildren(document.createElement('br'))
}

function putCaret(node: Node, offset: number): void {
	const selection = window.getSelection()
	if (!selection) return
	const range = document.createRange()
	range.setStart(node, offset)
	range.collapse(true)
	selection.removeAllRanges()
	selection.addRange(range)
}

/**
 * The selection inside `list` as a range that starts and ends in items. A browser can also put its
 * ends in the list itself, between two items (Select all does).
 */
function rangeInItems(list: HTMLElement, range?: Range | null): { range: Range; first: HTMLElement; last: HTMLElement } | null {
	const selection = window.getSelection()
	const current = range ?? (selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null)
	if (!current || !list.contains(current.startContainer) || !list.contains(current.endContainer)) return null

	const items = itemsOf(list)
	const wanted = current.cloneRange()
	let first = itemHolding(list, current.startContainer)
	let last = itemHolding(list, current.endContainer)
	if (!first) {
		first = items.find(item => current.comparePoint(item, 0) >= 0) ?? items.at(-1) ?? null
		if (!first) return null
		wanted.setStart(first, 0)
	}
	if (!last) {
		last = current.collapsed ? first : items.filter(item => current.comparePoint(item, 0) <= 0).at(-1) ?? first
		if (current.collapsed) wanted.collapse(true)
		else wanted.setEnd(last, last.childNodes.length)
	}
	// A triple click, or Shift+Down, ends the selection at the start of the item after the last selected one.
	const reached = document.createRange()
	reached.setStart(last, 0)
	reached.setEnd(wanted.endContainer, wanted.endOffset)
	const before = items[items.indexOf(last) - 1]
	if (first !== last && before && !isBlank(last) && !reached.toString().trim()) {
		const shorter = wanted.cloneRange()
		shorter.setEnd(before, before.childNodes.length)
		// With no text left in it, the selection is only the gap between items: deleting it joins them.
		if (shorter.toString().trim()) {
			last = before
			wanted.setEnd(last, last.childNodes.length)
		}
	}
	return { range: wanted, first, last }
}

/** Make the selection what {@link rangeInItems} takes it for, so that the browser's own editing does the same. */
function settleSelection(list: HTMLElement): void {
	const selection = window.getSelection()
	const at = selection && !selection.isCollapsed ? rangeInItems(list) : null
	if (!selection || !at || itemHolding(list, selection.getRangeAt(0).endContainer) === at.last) return
	selection.removeAllRanges()
	selection.addRange(at.range)
}

/** Whether the selection reaches over more than one item of the list. */
export function selectsSeveralItems(list: HTMLElement): boolean {
	const at = rangeInItems(list)
	return !!at && at.first !== at.last
}

/** Delete the selection, joining the items at its two ends. Leaves the caret there; `null` outside the list. */
function deleteSelection(list: HTMLElement, range?: Range | null): { item: HTMLElement; caret: Range } | null {
	const at = rangeInItems(list, range)
	if (!at) return null
	const { first, last, range: selected } = at
	if (first === last) {
		selected.deleteContents()
		return { item: first, caret: selected }
	}

	const head = document.createRange()
	head.setStart(selected.startContainer, selected.startOffset)
	head.setEnd(first, first.childNodes.length)
	head.deleteContents()
	const rest = document.createRange()
	rest.setStart(selected.endContainer, selected.endOffset)
	rest.setEnd(last, last.childNodes.length)
	const kept = rest.extractContents()

	const items = itemsOf(list)
	for (const item of items.slice(items.indexOf(first) + 1, items.indexOf(last) + 1)) item.remove()
	const caret = joinAt(first, kept)
	return { item: first, caret }
}

/** Append `content` to `item` and return the caret between the two. The parts of a link split in two are one link again. */
function joinAt(item: HTMLElement, content: DocumentFragment): Range {
	dropFillers(item)
	content.normalize()
	const caret = document.createRange()
	const last = item.lastChild
	const next = content.firstChild
	if (last instanceof HTMLElement && next instanceof HTMLElement && isSameLink(last, next)) {
		const offset = last.childNodes.length
		last.append(...next.childNodes)
		// The first part can be the copy, when items were moved.
		if (linkMark(last).startsWith('+')) { for (const { name, value } of Array.from(next.attributes)) last.setAttribute(name, value) }
		next.remove()
		caret.setStart(last, offset)
	} else {
		caret.setStart(item, item.childNodes.length)
	}
	item.append(content)
	keepOpen(item)
	caret.collapse(true)
	return caret
}

/** Remove from an item what editing left in it and a save does not write: links without a text, and what is at its end (see {@link dropFillers}). */
export function dropUnsaved(item: HTMLElement): void {
	for (const link of Array.from(item.querySelectorAll(`a[${LIST_LINK_ATTRIBUTE}]`))) {
		if (!link.textContent?.trim()) link.replaceWith(link.textContent ?? '')
	}
	dropFillers(item)
}

/** Remove what is left at the end of an item of a line break that only gave an empty line its height, or of a text that was deleted. */
function dropFillers(item: HTMLElement): void {
	while (item.lastChild && isFiller(item.lastChild)) item.lastChild.remove()
}

/** An element with attributes and no text can be an icon, which is the source's. A link without a text is nothing to click on. */
function isFiller(node: Node): boolean {
	if (node.nodeName === 'BR') return true
	if (node.textContent !== '') return false
	return !(node instanceof HTMLElement) || node.nodeName === 'A' || node.attributes.length === 0 || node.querySelector('br') !== null
}

function linkMark(el: Element): string {
	return el.getAttribute(LIST_LINK_ATTRIBUTE) ?? ''
}

function isSameLink(one: Element, other: Element): boolean {
	return linkMark(one) !== '' && linkMark(one).replace(/^\+/, '') === linkMark(other).replace(/^\+/, '')
}

/** End the item at the caret and start another with what followed it. An empty item stays the only empty one. */
export function splitItem(list: HTMLElement): boolean {
	const at = deleteSelection(list)
	if (!at) return false
	const { item, caret } = at
	if (isBlank(item)) {
		keepOpen(item)
		putCaret(item, 0)
		return true
	}
	if (isAtStart(item, caret)) {
		// The text stays in the item it is in, with what belongs to that item only: the empty one is the new one.
		const { startContainer, startOffset } = caret
		item.before(newItemFrom(item, document.createDocumentFragment()))
		putCaret(startContainer, startOffset)
		return true
	}
	const next = newItemAfter(item, contentAfter(item, caret))
	keepOpen(item)
	putCaret(next, 0)
	return true
}

function isAtStart(item: HTMLElement, caret: Range): boolean {
	const before = document.createRange()
	before.setStart(item, 0)
	before.setEnd(caret.startContainer, caret.startOffset)
	return !/[^ \t\r\n\f]/.test(before.toString()) && !before.cloneContents().querySelector('br')
}

/** The place of `caret`, taken out of the elements that have no text on one side of it: what they have there, such as an icon, stays with their text. */
function outOfTextless(item: HTMLElement, caret: Range): Range {
	const at = caret.cloneRange()
	const { startContainer } = at
	for (let el = startContainer instanceof Element ? startContainer : startContainer.parentElement; el && el !== item; el = el.parentElement) {
		const beside = document.createRange()
		beside.selectNodeContents(el)
		beside.setStart(at.startContainer, at.startOffset)
		if (!beside.toString().trim()) {
			at.setStartAfter(el)
			at.collapse(true)
			continue
		}
		beside.selectNodeContents(el)
		beside.setEnd(at.startContainer, at.startOffset)
		if (beside.toString().trim()) return at
		at.setStartBefore(el)
		at.collapse(true)
	}
	return at
}

function contentAfter(item: HTMLElement, caret: Range): DocumentFragment {
	const rest = outOfTextless(item, caret)
	const split = linkAround(item, rest.startContainer)
	rest.setEnd(item, item.childNodes.length)
	const icons = new Set(Array.from(item.querySelectorAll('*')).filter(el => !el.textContent && el.tagName !== 'A'))
	const content = rest.extractContents()
	const moved = split && content.querySelector('a')
	// Splitting inside a `<strong>` leaves an empty one on the side that got no text.
	for (const part of [content, item]) {
		for (const el of Array.from(part.querySelectorAll('*'))) {
			if (el.tagName !== 'BR' && el.tagName !== 'WBR' && !el.textContent && !el.querySelector('br') && !icons.has(el)) el.remove()
		}
	}
	if (moved && item.contains(split)) makeCopy(moved, LIST_LINK_ATTRIBUTE)
	// The part of a split element that moves on is a copy of it.
	const ids = new Set(Array.from(item.querySelectorAll('[id]'), el => el.id))
	for (const el of Array.from(content.querySelectorAll('[id]'))) if (ids.has(el.id)) el.removeAttribute('id')
	return content
}

function newItemAfter(item: HTMLElement, content: DocumentFragment): HTMLElement {
	const next = newItemFrom(item, content)
	item.after(next)
	return next
}

/** A new item with the attributes of `item`, as the server will write it: the page's styles match on them. */
function newItemFrom(item: HTMLElement, content: DocumentFragment): HTMLElement {
	const next = item.cloneNode(false) as HTMLElement
	makeCopy(next, LIST_ITEM_ATTRIBUTE)
	next.append(content)
	keepOpen(next)
	return next
}

/** Take off a cloned element what belongs to the one it was cloned from, and say so in its mark. */
function makeCopy(el: Element, markAttribute: string): void {
	for (const { name, value } of Array.from(el.attributes)) if (belongsToOneItem(name, value)) el.removeAttribute(name)
	const mark = el.getAttribute(markAttribute)
	if (mark && !mark.startsWith('+')) el.setAttribute(markAttribute, `+${mark}`)
}

/** The link of a list edited as a whole that `node` is in. */
export function linkAround(list: HTMLElement, node: Node): HTMLElement | null {
	const link = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>(`a[${LIST_LINK_ATTRIBUTE}]`)
	return link && list.contains(link) ? link : null
}

/** The link whose whole text `range` has, and nothing else. */
function linkCovered(list: HTMLElement, range: AbstractRange): HTMLElement | null {
	const covered = document.createRange()
	covered.setStart(range.startContainer, range.startOffset)
	covered.setEnd(range.endContainer, range.endOffset)
	const text = covered.toString().trim()
	if (!text) return null
	const links = Array.from(list.querySelectorAll<HTMLElement>(`a[${LIST_LINK_ATTRIBUTE}]`))
	return links.find(link => covered.intersectsNode(link) && link.textContent?.trim() === text) ?? null
}

/** The link without a text that a caret is right beside: a browser does not keep the caret inside one. */
function emptyLinkAt(list: HTMLElement, range: AbstractRange): HTMLElement | null {
	if (!range.collapsed) return null
	const item = itemHolding(list, range.startContainer)
	const links = item ? Array.from(item.querySelectorAll<HTMLElement>(`a[${LIST_LINK_ATTRIBUTE}]`)) : []
	return links.find(link => {
		if (link.textContent) return false
		const between = document.createRange()
		between.selectNode(link)
		if (between.comparePoint(range.startContainer, range.startOffset) < 0) between.setStart(range.startContainer, range.startOffset)
		else between.setEnd(range.startContainer, range.startOffset)
		return !between.toString()
	}) ?? null
}

/** Write over the whole text of a link, in the formatting it begins with, and put the caret after it. The link stays, also without a text. */
function writeLinkText(link: HTMLElement, inserted: string): void {
	const texts = document.createTreeWalker(link, NodeFilter.SHOW_TEXT)
	const first = texts.nextNode() instanceof Text ? texts.currentNode as Text : link.appendChild(document.createTextNode(''))
	const others: Node[] = []
	while (texts.nextNode()) others.push(texts.currentNode)
	for (let other of others) {
		// The formatting of a text goes with it, unless there is an icon in it.
		while (other.parentElement && other.parentElement !== link && other.parentElement.childNodes.length === 1) other = other.parentElement
		if (!other.contains(first)) other.parentNode?.removeChild(other)
	}
	putCaret(first, typeInText(first, 0, first.length, inserted))
	const item = link.closest('li')
	if (item && isBlank(item) && !item.querySelector('br')) item.append(document.createElement('br'))
}

/**
 * Typing in a link, and deleting its whole text. A browser would remove the link with its text, and put what is
 * typed at its ends beside it. `range` is what the input replaces, `inserted` is `null` for a deletion. `false`
 * when the browser's own editing is right.
 */
export function editLink(list: HTMLElement, range: AbstractRange, inserted: string | null): boolean {
	const covered = linkCovered(list, range)
	if (covered) {
		writeLinkText(covered, inserted ?? '')
		return true
	}
	const link = linkAround(list, range.startContainer) ?? emptyLinkAt(list, range)
	if (!link) return false
	if (!link.textContent) {
		if (inserted !== null) {
			writeLinkText(link, inserted)
			return true
		}
		// The text is gone already, now the link goes too.
		const place = document.createTextNode('')
		link.replaceWith(place)
		putCaret(place, 0)
		return true
	}
	if (!link.contains(range.endContainer)) return false
	const text = range.startContainer
	const item = itemHolding(list, link)
	if (inserted === null || !item || !(text instanceof Text) || text !== range.endContainer) return false

	const after = document.createRange()
	after.selectNodeContents(item)
	after.setStart(text, range.startOffset)
	const isLastInItem = range.collapsed && !after.toString().trim()
	const isWholeItem = item.textContent?.trim() === link.textContent.trim()
	if (isLastInItem && !isWholeItem && !/^[\p{L}\p{N}]/u.test(inserted)) {
		// After a link that ends a sentence, a space or a comma ends the link too: the sentence goes on after it.
		const next = link.nextSibling instanceof Text ? link.nextSibling : document.createTextNode('')
		if (next !== link.nextSibling) link.after(next)
		putCaret(next, typeInText(next, 0, 0, inserted))
		return true
	}
	putCaret(text, typeInText(text, range.startOffset, range.endOffset, inserted))
	return true
}

/**
 * Delete at the edge of an item, or over several of them: Backspace at the start of an item joins it
 * to the one before, Delete at its end joins the next one. `false` when the browser's own deletion
 * stays inside one item and is right.
 */
export function deleteAcrossItems(list: HTMLElement, direction: 'backward' | 'forward'): boolean {
	const at = rangeInItems(list)
	if (!at) return false
	if (!at.range.collapsed) {
		if (at.first === at.last) return false
		const joined = deleteSelection(list)
		if (joined) putCaret(joined.caret.startContainer, joined.caret.startOffset)
		return true
	}

	const item = at.first
	const beside = document.createRange()
	beside.selectNodeContents(item)
	if (direction === 'backward') beside.setEnd(at.range.startContainer, at.range.startOffset)
	else beside.setStart(at.range.startContainer, at.range.startOffset)
	// The template's own line breaks around the text are not visible, and are not something to delete.
	if (/[^ \t\r\n\f]/.test(beside.toString()) || (!isBlank(item) && beside.cloneContents().querySelector('br'))) return false

	const items = itemsOf(list)
	const index = items.indexOf(item)
	const [target, removed] = direction === 'backward' ? [items[index - 1], item] : [item, items[index + 1]]
	if (!target || !removed) {
		// Nothing before the first item or after the last. An empty first item still goes, for the next one.
		const next = items[index + 1]
		if (direction === 'backward' && next && isBlank(item)) {
			item.remove()
			putCaret(next, 0)
		}
		return true
	}
	if (isBlank(target) && !isBlank(removed)) {
		// The item with the text stays, with what belongs to it only.
		target.remove()
		putCaret(removed, 0)
		return true
	}
	const content = document.createRange()
	content.selectNodeContents(removed)
	if (isBlank(removed)) content.deleteContents()
	const caret = joinAt(target, content.extractContents())
	removed.remove()
	putCaret(caret.startContainer, caret.startOffset)
	return true
}

/** Make a link of the list lead elsewhere. The rest of its tag stays as the source has it. */
export function setLinkUrl(link: HTMLElement, url: string): void {
	const mark = markWithUrl(linkMark(link), url)
	if (mark === null || url === link.getAttribute('href')) return
	link.setAttribute('href', urlForTemplate(url))
	link.setAttribute(LIST_LINK_ATTRIBUTE, mark)
}

/** Take a link off its text. */
export function removeLink(link: HTMLElement): void {
	link.replaceWith(...link.childNodes)
}

/** Insert pasted text at `range`: its first line goes into the item there, each further line is an item. */
export function insertLines(list: HTMLElement, text: string, range: Range | null): boolean {
	const lines = text.split(LINE_BREAK)
	const several = lines.filter(line => line.trim()).length > 1
	const parts = several
		? lines.map(line => line.replace(PASTED_BULLET, '').trim()).filter(Boolean)
		// One line can be a piece of a sentence: its spaces and a leading dash are part of it.
		: [lines.find(line => line.trim()) ?? lines[0]!]
	if (!parts[0]) return false

	const selected = range ?? window.getSelection()?.getRangeAt(0)
	const link = parts.length === 1 && selected ? linkCovered(list, selected) ?? emptyLinkAt(list, selected) : null
	if (link) {
		writeLinkText(link, parts[0])
		return true
	}
	const at = deleteSelection(list, range)
	if (!at) return false
	let { item } = at
	if (parts.length === 1 && !isBlank(item)) {
		const inserted = document.createTextNode(parts[0])
		at.caret.insertNode(inserted)
		putCaret(inserted, inserted.length)
		return true
	}
	const last = parts.at(-1)!
	if (!isBlank(item) && isAtStart(item, at.caret)) {
		// As with Enter there: the text stays in its item, and the lines before it are the new ones.
		for (const part of parts.slice(0, -1)) {
			const content = document.createDocumentFragment()
			content.append(document.createTextNode(part))
			item.before(newItemFrom(item, content))
		}
		const joined = document.createTextNode(last)
		at.caret.insertNode(joined)
		putCaret(joined, joined.length)
		return true
	}
	const rest = contentAfter(item, at.caret)
	const restIsFiller = !rest.textContent
	dropFillers(item)
	item.append(document.createTextNode(parts[0]))
	for (const part of parts.slice(1)) {
		const content = document.createDocumentFragment()
		content.append(document.createTextNode(part))
		item = newItemAfter(item, content)
	}
	const inserted = item.lastChild!
	if (!restIsFiller) item.append(rest)
	putCaret(inserted, inserted.textContent!.length)
	return true
}

/** Move the item with the caret one place up or down, keeping the caret in it. */
export function moveItem(list: HTMLElement, direction: 'up' | 'down'): boolean {
	const at = rangeInItems(list)
	if (!at || at.first !== at.last) return false
	const items = itemsOf(list)
	const other = items[items.indexOf(at.first) + (direction === 'up' ? -1 : 1)]
	if (!other) return false
	const { startContainer, startOffset } = at.range
	// The neighbour moves, not the item: taking the item out of the page would drop its caret.
	if (direction === 'up') at.first.after(other)
	else at.first.before(other)
	putCaret(startContainer, startOffset)
	return true
}

/** The inner HTML of each item as it is to be saved, without what editing and rendering added. */
export function getListItems(list: HTMLElement): string[] {
	return itemsOf(list).map(item => {
		const copy = document.createElement('li')
		copy.innerHTML = getEditableHtmlFromElement(item)
		for (const el of Array.from(copy.querySelectorAll('*'))) {
			const mark = linkMark(el)
			if (mark) {
				// The mark says all the source has on the link; a script of the page may have added to it.
				for (const name of el.getAttributeNames()) if (name !== LIST_LINK_ATTRIBUTE) el.removeAttribute(name)
				continue
			}
			for (const name of el.getAttributeNames()) {
				if (isRenderedAttribute(name)) el.removeAttribute(name)
			}
			const classes = (el.getAttribute('class') ?? '').split(/\s+/).filter(token => token && !SCOPE_CLASS.test(token))
			if (classes.length > 0) el.setAttribute('class', classes.join(' '))
			else el.removeAttribute('class')
		}
		const texts = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT)
		while (texts.nextNode()) texts.currentNode.nodeValue = normalizeEditorSpaces(texts.currentNode.nodeValue ?? '')
		dropUnsaved(copy)
		return copy.innerHTML.trim()
	})
}

/** What the server marked each item with, and a copy of it carries on: see `LIST_ITEM_ATTRIBUTE`. */
export function getListItemMarks(list: HTMLElement): string[] {
	return itemsOf(list).map(item => item.getAttribute(LIST_ITEM_ATTRIBUTE) ?? '')
}

/** The text of each item, one per line, as the manifest entry's `text` has it. */
export function getListText(list: HTMLElement): string {
	return itemsOf(list).map(item => normalizeEditorSpaces(item.textContent ?? '').replace(/\s+/g, ' ').trim()).join('\n')
}

/** {@link getListText} of the list `html` is the content of. */
export function listTextOfHtml(html: string): string {
	return getListText(listOfHtml(html))
}

/** {@link getListItems} of the list `html` is the content of. */
export function listItemsOfHtml(html: string): string[] {
	return getListItems(listOfHtml(html))
}

/**
 * What a save of the list `html` is the content of writes, to compare it with another: its items without the empty
 * ones, each link with the tag it gets. A list can read the same and lead elsewhere.
 */
export function savedListItems(html: string): Array<{ content: string; tag: string }> {
	const list = listOfHtml(html)
	const marks = getListItemMarks(list)
	return getListItems(list).flatMap((item, i) => {
		const holder = listOfHtml(item)
		if (!holder.textContent?.trim()) return []
		for (const link of Array.from(holder.querySelectorAll(`a[${LIST_LINK_ATTRIBUTE}]`))) {
			link.setAttribute(LIST_LINK_ATTRIBUTE, markedTag('a', linkMark(link)) ?? linkMark(link))
		}
		return [{ content: holder.innerHTML.replace(/\s+/g, ' '), tag: markedTag('li', marks[i]!) ?? marks[i]! }]
	})
}

/** {@link getListItemMarks} of the list `html` is the content of. */
export function listItemMarksOfHtml(html: string): string[] {
	return getListItemMarks(listOfHtml(html))
}

function listOfHtml(html: string): HTMLElement {
	const list = document.createElement('ul')
	list.innerHTML = html
	return list
}

/** {@link editLink} for an input event, with the range the browser says it is about to change. */
function editsLink(list: HTMLElement, event: InputEvent): boolean {
	const { inputType: type } = event
	const isDeletion = type.startsWith('delete')
	if (event.isComposing || (!isDeletion && type !== 'insertText' && type !== 'insertReplacementText')) return false
	const selection = window.getSelection()
	const selected = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
	// The selection may have been settled since the browser worked out its range. Beside an empty link the link goes
	// first, not the character before it.
	const isSettled = selected && (!selected.collapsed || emptyLinkAt(list, selected))
	const range = isSettled ? selected : event.getTargetRanges?.()[0] ?? selected
	const inserted = isDeletion ? null : event.data ?? event.dataTransfer?.getData('text/plain') ?? ''
	return range !== null && editLink(list, range, inserted)
}

/** Take over the typing in `list` that changes its items. `onChange` runs after each change made here. */
export function setupListEditing(list: HTMLElement, onChange: () => void, signal: AbortSignal): void {
	list.addEventListener('beforeinput', event => {
		// Some phone keyboards send events that cannot be cancelled: the browser would then edit a second time.
		if (!event.cancelable) return
		const type = event.inputType
		settleSelection(list)
		if (type === 'insertParagraph' || type === 'insertLineBreak') {
			event.preventDefault()
			if (splitItem(list)) onChange()
		} else if (editsLink(list, event)) {
			event.preventDefault()
			onChange()
		} else if (type.startsWith('delete')) {
			if (!deleteAcrossItems(list, type.endsWith('Forward') ? 'forward' : 'backward')) return
			event.preventDefault()
			onChange()
		} else if (type === 'insertText' && selectsSeveralItems(list)) {
			// The typed character itself is still the browser's to insert, at the caret left here.
			deleteAcrossItems(list, 'backward')
		}
	}, { signal })
	// What an input method composes cannot be prevented, so the items are joined before it starts.
	list.addEventListener('compositionstart', () => {
		settleSelection(list)
		if (selectsSeveralItems(list)) deleteAcrossItems(list, 'backward')
	}, { signal })
	list.addEventListener('keydown', event => {
		if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return
		event.preventDefault()
		if (moveItem(list, event.key === 'ArrowUp' ? 'up' : 'down')) onChange()
	}, { signal })
}
