/**
 * The unsaved edits an editor before 0.73 left in the tab. It stored them under keys that do not say of which
 * page, by element IDs that count differently now. So one is taken over only where everything there is to go by
 * agrees: the element is where the old ID puts it, shows the text (or image) the edit was made on, and nothing
 * else on the page shows the same. What stays behind is shown to the person, and removed once they close that.
 */

import { CSS, STORAGE_KEYS } from './constants.ts'
import { getEditableTextFromElement } from './dom.ts'
import { type PageElement, readableText, renameNestedIds, showsTheSame } from './page-update.ts'
import {
	loadAttributeEditsFromStorage,
	loadBgImageEditsFromStorage,
	loadColorEditsFromStorage,
	loadEditsFromStorage,
	loadImageEditsFromStorage,
	readEarlierEdits,
	writeEarlierEdits,
} from './storage.ts'
import type { Attribute, SavedAttributeEdits, SavedBackgroundImageEdits, SavedColorEdits, SavedEdits, SavedImageEdits, StoredEdits } from './types.ts'

export interface EarlierEdits {
	/** The edits that belong to this page, by the ID their element has now. */
	adopted: StoredEdits
	/** Those that found no place here, by the ID they were stored under. */
	left: StoredEdits
	/** What `left` holds, for the person to copy. */
	leftTexts: string[]
}

function noEdits(): StoredEdits {
	return { savedEdits: {}, savedImageEdits: {}, savedColorEdits: {}, savedAttributeEdits: {}, savedBgImageEdits: {} }
}

/** Sort the edits an earlier editor left. `page` is the page as the server rendered it. Changes nothing in the storage. */
export function sortEarlierEdits(page: readonly PageElement[]): EarlierEdits | null {
	const all: StoredEdits = {
		savedEdits: readEarlierEdits<SavedEdits>(STORAGE_KEYS.PENDING_EDITS),
		savedImageEdits: readEarlierEdits<SavedImageEdits>(STORAGE_KEYS.PENDING_IMAGE_EDITS),
		savedColorEdits: readEarlierEdits<SavedColorEdits>(STORAGE_KEYS.PENDING_COLOR_EDITS),
		savedAttributeEdits: readEarlierEdits<SavedAttributeEdits>(STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS),
		savedBgImageEdits: readEarlierEdits<SavedBackgroundImageEdits>(STORAGE_KEYS.PENDING_BG_IMAGE_EDITS),
	}
	if (Object.values(all).every(edits => Object.keys(edits).length === 0)) return null

	const adopted = noEdits()
	// An element edited since then keeps that edit.
	const editedSince = new Set(
		[loadEditsFromStorage(), loadImageEditsFromStorage(), loadColorEditsFromStorage(), loadAttributeEditsFromStorage(), loadBgImageEditsFromStorage()]
			.flatMap(edits => Object.keys(edits)),
	)
	const byEarlierId = new Map([...earlierIds(page)].filter(([, { id }]) => !editedSince.has(id)))
	/** The elements recognized by their text or image, by the ID they had. */
	const found = new Map<string, PageElement>()
	/** The edits the page shows already: a save reloaded it before its answer came. */
	const saved = new Set<string>()
	for (const [id, edit] of Object.entries(all.savedEdits)) {
		const element = byEarlierId.get(id)
		if (!element) continue
		if (showsTheSame(element.el.innerHTML, edit.currentHTML, element.el)) saved.add(id)
		else if (isOnlyWithText(page, element, edit.originalText, byEarlierId)) found.set(id, element)
	}
	for (const [id, edit] of Object.entries(all.savedImageEdits)) {
		const element = byEarlierId.get(id)
		if (!element) continue
		const alike = page.filter(({ el }) => el.getAttribute('src') === edit.originalSrc)
		if (showsImage(element.el, edit.newSrc, edit.newAlt)) saved.add(id)
		else if (alike.length === 1 && showsImage(element.el, edit.originalSrc, edit.originalAlt)) found.set(id, element)
	}

	if (!isAllFromPage(all, page, saved)) found.clear()
	const renamed = new Map([...byEarlierId].map(([id, element]) => [id, { id: element.id }]))
	for (const [id, edit] of Object.entries(all.savedEdits)) {
		const element = found.get(id)
		if (!element) continue
		adopted.savedEdits[element.id] = {
			...edit,
			originalText: renameNestedIds(edit.originalText, renamed),
			newText: renameNestedIds(edit.newText, renamed),
			currentHTML: renameNestedIds(edit.currentHTML, renamed),
		}
	}
	const move = <E>(from: Record<string, E>, to: Record<string, E>) => {
		for (const [id, edit] of Object.entries(from)) {
			const element = found.get(id)
			if (element) to[element.id] = edit
		}
	}
	move(all.savedImageEdits, adopted.savedImageEdits)
	// These name no text. Their element is certain only when another edit of it found it.
	move(all.savedColorEdits, adopted.savedColorEdits)
	move(all.savedAttributeEdits, adopted.savedAttributeEdits)
	move(all.savedBgImageEdits, adopted.savedBgImageEdits)

	const left = pickEdits(all, id => !found.has(id))
	// Whether the other kinds were saved along with the text of their element is not known, so those are told of.
	for (const id of saved) {
		delete left.savedEdits[id]
		delete left.savedImageEdits[id]
	}
	return { adopted, left, leftTexts: textsOf(left) }
}

/** The edits of the elements with these IDs. */
export function pickEdits(edits: StoredEdits, has: (id: string) => boolean): StoredEdits {
	const pick = <E>(ofKind: Record<string, E>): Record<string, E> => Object.fromEntries(Object.entries(ofKind).filter(([id]) => has(id)))
	return {
		savedEdits: pick(edits.savedEdits),
		savedImageEdits: pick(edits.savedImageEdits),
		savedColorEdits: pick(edits.savedColorEdits),
		savedAttributeEdits: pick(edits.savedAttributeEdits),
		savedBgImageEdits: pick(edits.savedBgImageEdits),
	}
}

/** Keep of the earlier editor's edits only these. Without any, its keys are removed. */
export function keepEarlierEdits(edits: StoredEdits = noEdits()): void {
	writeEarlierEdits(STORAGE_KEYS.PENDING_EDITS, edits.savedEdits)
	writeEarlierEdits(STORAGE_KEYS.PENDING_IMAGE_EDITS, edits.savedImageEdits)
	writeEarlierEdits(STORAGE_KEYS.PENDING_COLOR_EDITS, edits.savedColorEdits)
	writeEarlierEdits(STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS, edits.savedAttributeEdits)
	writeEarlierEdits(STORAGE_KEYS.PENDING_BG_IMAGE_EDITS, edits.savedBgImageEdits)
}

/** What the edits put on the page, as a person can read and copy it. */
export function textsOf(edits: StoredEdits): string[] {
	const changed = (original: Record<string, Attribute>, edited: Record<string, Attribute>) =>
		Object.entries(edited).filter(([name, { value }]) => value && value !== original[name]?.value).map(([name, { value }]) => `${name}: ${value}`)
	return [
		...Object.values(edits.savedEdits).map(edit => readableText(edit.currentHTML)),
		...Object.values(edits.savedImageEdits).map(edit => [edit.newSrc, edit.newAlt].filter(Boolean).join('\n')),
		...Object.values(edits.savedColorEdits).map(edit => changed(edit.originalClasses, edit.newClasses).join('\n')),
		...Object.values(edits.savedAttributeEdits).map(edit => changed(edit.originalAttributes, edit.newAttributes).join('\n')),
		...Object.values(edits.savedBgImageEdits).map(edit =>
			[edit.newBgImageClass, edit.newBgSize, edit.newBgPosition, edit.newBgRepeat].filter(Boolean).join(' ')
		),
	].filter(Boolean)
}

/**
 * The page's elements by the ID the earlier editor's server gave each. It numbered every outermost element of a
 * component, also when a component has several, and the items of a list and the links in them where the list
 * itself is one element now. All lists are numbered before the texts, and texts in the order of the page.
 */
function earlierIds(page: readonly PageElement[]): Map<string, PageElement> {
	const roots = [...document.querySelectorAll(`[${CSS.COMPONENT_ID_ATTRIBUTE}]`)].map(el => el.getAttribute(CSS.COMPONENT_ID_ATTRIBUTE))
	const moreRoots = roots.length - new Set(roots).size
	const lists = page.filter(({ el }) => isWholeList(el))
	const firstList = Math.min(...lists.map(({ id }) => numberOf(id)))
	const ids = new Map<string, PageElement>()
	for (const element of page) {
		if (isWholeList(element.el)) continue
		const number = numberOf(element.id)
		if (Number.isNaN(number)) continue
		const above = number < firstList ? [] : lists.filter(({ el }) => el.compareDocumentPosition(element.el) & Node.DOCUMENT_POSITION_FOLLOWING)
		const inLists = above.reduce((count, { el }) => count + elementsInList(el), 0)
		ids.set(`cms-${number + moreRoots + inLists - (number < firstList ? 0 : lists.length)}`, element)
	}
	return ids
}

function numberOf(id: string): number {
	return /^cms-\d+$/.test(id) ? Number(id.slice('cms-'.length)) : Number.NaN
}

/** Whether the list is edited as a whole, so its items have no IDs. */
function isWholeList(el: HTMLElement): boolean {
	return (el.tagName === 'UL' || el.tagName === 'OL') && !el.hasAttribute('data-cms-markdown') && !el.hasAttribute('data-cms-bg-img')
}

/** How many elements the earlier editor had in a list: each link, and each item with text outside of its links. */
function elementsInList(list: HTMLElement): number {
	return Array.from(list.children).reduce((count, item) => {
		const rest = item.cloneNode(true) as Element
		const links = [...rest.querySelectorAll('a')].filter(link => link.textContent?.trim())
		for (const link of links) link.remove()
		return count + links.length + (rest.textContent?.trim() ? 1 : 0)
	}, 0)
}

/** Whether the element shows the text, and is the only one on the page that does. The elements inside it have to be those the text names. */
function isOnlyWithText(
	page: readonly PageElement[],
	element: PageElement,
	originalText: string,
	byEarlierId: ReadonlyMap<string, PageElement>,
): boolean {
	const plain = (text: string) => text.replace(/\{\{cms:[^}]*\}\}/g, '{{}}').replace(/\s+/g, ' ').trim()
	const text = plain(originalText)
	// Of links alone there is no text to recognize.
	if (!text.replace(/\{\{\}\}|\s/g, '')) return false
	const shown = getEditableTextFromElement(element.el)
	const nested = (value: string) => [...value.matchAll(/\{\{cms:([^}]+)\}\}/g)].map(match => match[1]!)
	const [before, now] = [nested(originalText), nested(shown)]
	if (before.length !== now.length || before.some((id, i) => byEarlierId.get(id)?.id !== now[i])) return false
	return plain(shown) === text && page.filter(({ el }) => plain(getEditableTextFromElement(el)) === text).length === 1
}

function showsImage(el: HTMLElement, src: string, alt: string): boolean {
	return el.getAttribute('src') === src && (el.getAttribute('alt') ?? '') === (alt ?? '')
}

/**
 * Whether what every edit was made on is somewhere on this page. The edits are of one page, so one made on
 * something this page does not have says it is another page, or a changed one, and equal texts prove nothing.
 */
function isAllFromPage({ savedEdits, savedImageEdits }: StoredEdits, page: readonly PageElement[], saved: ReadonlySet<string>): boolean {
	const squeeze = (text: string | null) => (text ?? '').replace(/\s+/g, '')
	const texts = page.map(({ el }) => squeeze(el.textContent)).join('\n')
	const hasText = (text: string) =>
		text.split(/\{\{cms:[^}]*\}\}|<w?br\s*\/?>/).every(part => texts.includes(squeeze(part)))
	const sources = new Set(page.map(({ el }) => el.getAttribute('src')))
	return Object.entries(savedEdits).every(([id, edit]) => saved.has(id) || hasText(edit.originalText))
		&& Object.entries(savedImageEdits).every(([id, edit]) => saved.has(id) || sources.has(edit.originalSrc))
}
