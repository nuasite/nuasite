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
import { STRINGS } from './strings.ts'
import type {
	Attribute,
	SavedAttributeEdits,
	SavedBackgroundImageEdit,
	SavedBackgroundImageEdits,
	SavedColorEdits,
	SavedEdits,
	SavedImageEdits,
	StoredEdits,
} from './types.ts'

export interface EarlierEdits {
	/** The edits that belong to this page, by the ID their element has now. */
	adopted: StoredEdits
	/** The edits without a place here, by the ID they were stored under. `stored` are those the page took: one of `adopted` it did not take has none either. */
	leftBeside: (stored: StoredEdits) => StoredEdits
	/** What was stored and is not a whole edit. Nothing can be put back from it, only shown. */
	damaged: DamagedEdits
}

type Kind = keyof StoredEdits
type DamagedEdits = Partial<Record<Kind, Record<string, unknown>>>

/** All of them were always stored, one the element does not have as an empty text. */
const BACKGROUND_CLASSES: ReadonlyArray<keyof SavedBackgroundImageEdit> = [
	'originalBgImageClass',
	'newBgImageClass',
	'originalBgSize',
	'newBgSize',
	'originalBgPosition',
	'newBgPosition',
	'originalBgRepeat',
	'newBgRepeat',
]

function noEdits(): StoredEdits {
	return { savedEdits: {}, savedImageEdits: {}, savedColorEdits: {}, savedAttributeEdits: {}, savedBgImageEdits: {} }
}

/** Sort the edits an earlier editor left. `page` is the page as the server rendered it. Changes nothing in the storage. */
export function sortEarlierEdits(page: readonly PageElement[]): EarlierEdits | null {
	const texts = readEarlierEdits<SavedEdits>(STORAGE_KEYS.PENDING_EDITS, ['originalText', 'newText', 'currentHTML'])
	const images = readEarlierEdits<SavedImageEdits>(STORAGE_KEYS.PENDING_IMAGE_EDITS, ['originalSrc', 'newSrc', 'originalAlt', 'newAlt'])
	const colors = readEarlierEdits<SavedColorEdits>(STORAGE_KEYS.PENDING_COLOR_EDITS, [], ['originalClasses', 'newClasses'])
	const attributes = readEarlierEdits<SavedAttributeEdits>(STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS, [], ['originalAttributes', 'newAttributes'])
	const backgrounds = readEarlierEdits<SavedBackgroundImageEdits>(STORAGE_KEYS.PENDING_BG_IMAGE_EDITS, BACKGROUND_CLASSES)
	const all: StoredEdits = {
		savedEdits: texts.whole,
		savedImageEdits: images.whole,
		savedColorEdits: colors.whole,
		savedAttributeEdits: attributes.whole,
		savedBgImageEdits: backgrounds.whole,
	}
	const damaged: DamagedEdits = {
		savedEdits: texts.damaged,
		savedImageEdits: images.damaged,
		savedColorEdits: colors.damaged,
		savedAttributeEdits: attributes.damaged,
		savedBgImageEdits: backgrounds.damaged,
	}
	if (!hasEdits(all) && !hasEdits(damaged)) return null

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
		// An emptied text is no sign: an image, or anything without a text, shows the same.
		if (readableText(edit.currentHTML) && showsTheSame(element.el.innerHTML, edit.currentHTML, element.el)) saved.add(id)
		else if (isOnlyWithText(page, element, edit.originalText, byEarlierId)) found.set(id, element)
	}
	for (const [id, edit] of Object.entries(all.savedImageEdits)) {
		const element = byEarlierId.get(id)
		if (!element) continue
		const alike = page.filter(({ el }) => el.getAttribute('src') === edit.originalSrc)
		if (showsImage(element.el, edit.newSrc, edit.newAlt)) saved.add(id)
		else if (alike.length === 1 && showsImage(element.el, edit.originalSrc, edit.originalAlt)) found.set(id, element)
	}

	if (!isAllFromPage(all, page, saved, byEarlierId)) {
		found.clear()
		saved.clear()
	}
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

	const leftBeside = (stored: StoredEdits) =>
		pickEdits(all, (kind, id) => {
			const element = found.get(id)
			if (element) return !stored[kind][element.id]
			// Whether the other kinds were saved along with the text of their element is not known, so those are told of.
			return !(saved.has(id) && (kind === 'savedEdits' || kind === 'savedImageEdits'))
		})
	return { adopted, leftBeside, damaged }
}

function pickEdits(edits: StoredEdits, has: (kind: Kind, id: string) => boolean): StoredEdits {
	const pick = <E>(kind: Kind, ofKind: Record<string, E>): Record<string, E> =>
		Object.fromEntries(Object.entries(ofKind).filter(([id]) => has(kind, id)))
	return {
		savedEdits: pick('savedEdits', edits.savedEdits),
		savedImageEdits: pick('savedImageEdits', edits.savedImageEdits),
		savedColorEdits: pick('savedColorEdits', edits.savedColorEdits),
		savedAttributeEdits: pick('savedAttributeEdits', edits.savedAttributeEdits),
		savedBgImageEdits: pick('savedBgImageEdits', edits.savedBgImageEdits),
	}
}

export function hasEdits(edits: StoredEdits | DamagedEdits): boolean {
	return Object.values(edits).some(ofKind => Object.keys(ofKind).length > 0)
}

/** Keep of what the earlier editor stored only this. Without any, its keys are removed. */
export function keepEarlierEdits(edits: StoredEdits = noEdits(), damaged: DamagedEdits = {}): void {
	writeEarlierEdits(STORAGE_KEYS.PENDING_EDITS, { ...edits.savedEdits, ...damaged.savedEdits })
	writeEarlierEdits(STORAGE_KEYS.PENDING_IMAGE_EDITS, { ...edits.savedImageEdits, ...damaged.savedImageEdits })
	writeEarlierEdits(STORAGE_KEYS.PENDING_COLOR_EDITS, { ...edits.savedColorEdits, ...damaged.savedColorEdits })
	writeEarlierEdits(STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS, { ...edits.savedAttributeEdits, ...damaged.savedAttributeEdits })
	writeEarlierEdits(STORAGE_KEYS.PENDING_BG_IMAGE_EDITS, { ...edits.savedBgImageEdits, ...damaged.savedBgImageEdits })
}

/** What damaged edits still hold: the text that was typed where that is left, else all there is. */
export function textsOfDamaged(damaged: DamagedEdits): string[] {
	return Object.values(damaged).flatMap(ofKind => Object.values(ofKind)).map((edit) => {
		if (typeof edit === 'string') return edit
		const { currentHTML, newText, hasStyledContent } = Object(edit)
		const shown = typeof currentHTML === 'string' ? readableText(currentHTML) : ''
		if (shown) return shown
		if (typeof newText !== 'string' || !newText.trim()) return JSON.stringify(edit)
		// HTML only where the element had formatting; else the text as it was typed, with its line breaks as tags.
		return hasStyledContent === true ? readableText(newText) || newText : newText.replaceAll('<br>', '\n')
	}).filter(text => text.trim())
}

/** What the edits put on the page or took from it, as a person can read and copy it. */
export function textsOf(edits: StoredEdits): string[] {
	const { earlierEditRemoved } = STRINGS.editor
	const changed = (original: Record<string, Attribute>, edited: Record<string, Attribute>) =>
		Object.entries(edited)
			.filter(([name, { value }]) => (value ?? '') !== (original[name]?.value ?? ''))
			.map(([name, { value }]) => value ? `${name}: ${value}` : earlierEditRemoved(`${name}: ${original[name]?.value}`))
			.join('\n')
	return [
		...Object.values(edits.savedEdits).map(({ currentHTML, originalText }) =>
			readableText(currentHTML) || earlierEditRemoved(readableText(originalText.replace(NESTED, ' ')))
		),
		...Object.values(edits.savedImageEdits).map(({ newSrc, newAlt, originalSrc }) =>
			[newSrc, newAlt].filter(Boolean).join('\n') || earlierEditRemoved(originalSrc)
		),
		...Object.values(edits.savedColorEdits).map(edit => changed(edit.originalClasses, edit.newClasses)),
		...Object.values(edits.savedAttributeEdits).map(edit => changed(edit.originalAttributes, edit.newAttributes)),
		...Object.values(edits.savedBgImageEdits).map(backgroundsOf).map(({ before, after }) => after || earlierEditRemoved(before)),
	].filter(Boolean)
}

/** An element with an edit of its own, as the text around it names it. */
const NESTED = /\{\{cms:[^}]*\}\}/g

/** The classes of a background before the edit and after it. */
function backgroundsOf(edit: SavedBackgroundImageEdit): { before: string; after: string } {
	const before = [edit.originalBgImageClass, edit.originalBgSize, edit.originalBgPosition, edit.originalBgRepeat]
	const after = [edit.newBgImageClass, edit.newBgSize, edit.newBgPosition, edit.newBgRepeat]
	return { before: before.filter(Boolean).join(' '), after: after.filter(Boolean).join(' ') }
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
 * Whether what every edit was made on is on this page. The edits are of one page, so one made on something this
 * page does not have says it is another page, or a changed one, and equal texts prove nothing. A text has to be
 * the whole text of an element. An address or a class has to be on the element of the edit where that is known.
 */
function isAllFromPage(
	all: StoredEdits,
	page: readonly PageElement[],
	saved: ReadonlySet<string>,
	byEarlierId: ReadonlyMap<string, PageElement>,
): boolean {
	const texts = new Set(page.flatMap(({ el }) => wholeTexts(el)))
	const hasText = (text: string) => {
		const own = squeeze(text.replace(NESTED, '').replace(/<w?br\s*\/?>/g, ''))
		return !own || texts.has(own)
	}
	const sources = new Set(page.map(({ el }) => el.getAttribute('src')))
	/** Whether the element shows what the edit was made on, or what it made when it is saved already. */
	const isOnElement = (id: string, before: (el: Element) => boolean, after: (el: Element) => boolean) => {
		const element = byEarlierId.get(id)
		const elements = element ? [element.el] : page.flatMap(({ el }) => [el, ...el.querySelectorAll('*')])
		return elements.some(el => before(el) || after(el))
	}
	const has = (classes: string) => (el: Element) => classes.split(/\s+/).every(name => !name || el.classList.contains(name))
	const classesOf = (values: Record<string, Attribute>) => Object.values(values).map(({ value }) => value).join(' ')
	const leadsTo = (attributes: Record<string, Attribute>) => (el: Element) =>
		['href', 'src'].every(name => !attributes[name]?.value || el.getAttribute(name) === attributes[name].value)

	const areTexts = Object.entries(all.savedEdits).every(([id, edit]) => saved.has(id) || hasText(edit.originalText))
	const areImages = Object.entries(all.savedImageEdits).every(([id, edit]) => saved.has(id) || sources.has(edit.originalSrc))
	const areAddresses = Object.entries(all.savedAttributeEdits)
		.every(([id, edit]) => isOnElement(id, leadsTo(edit.originalAttributes), leadsTo(edit.newAttributes)))
	const areColors = Object.entries(all.savedColorEdits)
		.every(([id, edit]) => isOnElement(id, has(classesOf(edit.originalClasses)), has(classesOf(edit.newClasses))))
	const areBackgrounds = Object.entries(all.savedBgImageEdits).every(([id, edit]) => {
		const { before, after } = backgroundsOf(edit)
		return isOnElement(id, has(before), has(after))
	})
	return areTexts && areImages && areAddresses && areColors && areBackgrounds
}

function squeeze(text: string | null): string {
	return (text ?? '').replace(/\s+/g, '')
}

/** The texts an earlier edit of this element can have been made on: with the elements inside it or without. In a list, those of its items and links. */
function wholeTexts(el: HTMLElement): string[] {
	if (!isWholeList(el)) return textsAround(el, `[${CSS.ID_ATTRIBUTE}]`)
	const links = [...el.querySelectorAll('a')].map(link => squeeze(link.textContent))
	return [...links, ...Array.from(el.children).flatMap(item => textsAround(item, 'a'))]
}

function textsAround(el: Element, nested: string): string[] {
	const rest = el.cloneNode(true) as Element
	for (const inside of rest.querySelectorAll(nested)) inside.remove()
	return [squeeze(el.textContent), squeeze(rest.textContent)]
}
