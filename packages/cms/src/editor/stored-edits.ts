/**
 * The unsaved edits of a page, taken back only where they still belong. They are stored by element ID,
 * and an ID names another element once the page changed: an edit put on another element would be painted
 * over a different text, and saved there. So each is stored with the place it was made on.
 */

import type { ReadonlySignal } from '@preact/signals'
import { STORAGE_KEYS } from './constants.ts'
import { type PageElement, textOfHtml } from './page-update.ts'
import * as signals from './signals.ts'
import {
	loadAttributeEditsFromStorage,
	loadBgImageEditsFromStorage,
	loadColorEditsFromStorage,
	loadEditsFromStorage,
	loadImageEditsFromStorage,
	removeStoredEditsOf,
} from './storage.ts'
import type {
	Attribute,
	CmsManifest,
	EditPlace,
	SavedAttributeEdits,
	SavedBackgroundImageEdits,
	SavedColorEdits,
	SavedEdits,
	SavedImageEdits,
	StoredForSource,
} from './types.ts'

export interface StoredEdits {
	savedEdits: SavedEdits
	savedImageEdits: SavedImageEdits
	savedColorEdits: SavedColorEdits
	savedAttributeEdits: SavedAttributeEdits
	savedBgImageEdits: SavedBackgroundImageEdits
}

type Kind = keyof StoredEdits

const KINDS: Record<Kind, { storageKey: string; tracked: ReadonlySignal<ReadonlyMap<string, unknown>> }> = {
	savedEdits: { storageKey: STORAGE_KEYS.PENDING_EDITS, tracked: signals.pendingChanges },
	savedImageEdits: { storageKey: STORAGE_KEYS.PENDING_IMAGE_EDITS, tracked: signals.pendingImageChanges },
	savedColorEdits: { storageKey: STORAGE_KEYS.PENDING_COLOR_EDITS, tracked: signals.pendingColorChanges },
	savedAttributeEdits: { storageKey: STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS, tracked: signals.pendingAttributeChanges },
	savedBgImageEdits: { storageKey: STORAGE_KEYS.PENDING_BG_IMAGE_EDITS, tracked: signals.pendingBgImageChanges },
}
const KIND_NAMES: readonly Kind[] = ['savedEdits', 'savedImageEdits', 'savedColorEdits', 'savedAttributeEdits', 'savedBgImageEdits']

/** The place of each element of a page: what the server rendered in it, and which of the elements that render the same it is. */
export function placesOf(page: readonly PageElement[]): Map<string, EditPlace> {
	const counts = new Map<string, number>()
	for (const { key } of page) counts.set(key, (counts.get(key) ?? 0) + 1)
	const seen = new Map<string, number>()
	return new Map(page.map(({ id, key }) => {
		const nth = seen.get(key) ?? 0
		seen.set(key, nth + 1)
		return [id, { key, nth, count: counts.get(key) ?? 1 }]
	}))
}

function isSamePlace(before: EditPlace | undefined, now: EditPlace | undefined): boolean {
	return before !== undefined && now !== undefined && before.key === now.key && before.nth === now.nth && before.count === now.count
}

/** The page's stored edits, sorted by what to do with each. */
export interface TakenEdits {
	/** The edits that still have their place. */
	stored: StoredEdits
	/** The IDs of those that lost it, and of those the page has by now: a save can reload the page before its answer comes. */
	gone: Record<Kind, Set<string>>
	/** Whether one that lost its place is not in the page either, so the person has to be told. */
	isLost: boolean
}

/** Read the stored edits. `page` is the page as the server rendered it, so call this before any edit is painted. Nothing is removed from the storage yet. */
export function takeStoredEdits(page: readonly PageElement[]): TakenEdits {
	const stored: StoredEdits = {
		savedEdits: loadEditsFromStorage(),
		savedImageEdits: loadImageEditsFromStorage(),
		savedColorEdits: loadColorEditsFromStorage(),
		savedAttributeEdits: loadAttributeEditsFromStorage(),
		savedBgImageEdits: loadBgImageEditsFromStorage(),
	}
	const taken: TakenEdits = {
		stored,
		gone: {
			savedEdits: new Set(),
			savedImageEdits: new Set(),
			savedColorEdits: new Set(),
			savedAttributeEdits: new Set(),
			savedBgImageEdits: new Set(),
		},
		isLost: false,
	}
	const places = placesOf(page)
	const elements = new Map(page.map(({ id, el }) => [id, el]))
	drop(taken, (kind, id, edit) => {
		const isSame = isSamePlace(edit.place, places.get(id))
		// What the element was edited from is gone from the page when the edit was written. While it is still
		// there, an element with the edit's content is another one that got the ID.
		const isReplaced = page.filter(({ key }) => key === edit.place?.key).length === (edit.place?.count ?? 0) - 1
		if ((isSame || isReplaced) && isInPage(stored, kind, id, elements.get(id))) return 'saved'
		return isSame ? 'keep' : 'lost'
	})
	return taken
}

/** Once the manifest is known: sort out also the edits made for another file or on other classes and attributes, and clean the storage. */
export function dropChangedEdits(taken: TakenEdits, manifest: CmsManifest): void {
	const { stored } = taken
	const holds = (now: Record<string, Attribute> | undefined, values: Record<string, Attribute> | undefined) =>
		Object.entries(values ?? {}).every(([name, { value }]) => (now?.[name]?.value ?? '') === (value ?? ''))
	const judge = (now: Record<string, Attribute> | undefined, original: Record<string, Attribute>, edited: Record<string, Attribute>) =>
		holds(now, original) ? 'keep' : holds(now, edited) ? 'saved' : 'lost'
	drop(taken, (kind, id, edit) => {
		const entry = manifest.entries[id]
		if (edit.sourcePath && entry?.sourcePath && edit.sourcePath !== entry.sourcePath) return 'lost'
		const color = kind === 'savedColorEdits' ? stored.savedColorEdits[id] : undefined
		if (color) return judge(entry?.colorClasses, color.originalClasses, color.newClasses)
		const attributes = kind === 'savedAttributeEdits' ? stored.savedAttributeEdits[id] : undefined
		if (attributes) return judge(entry?.attributes, attributes.originalAttributes, attributes.newAttributes)
		return 'keep'
	})
	for (const kind of KIND_NAMES) {
		if (taken.gone[kind].size > 0) removeStoredEditsOf(KINDS[kind].storageKey, taken.gone[kind])
	}
}

/** Take out the edits `judge` does not keep. One still tracked from the last edit mode is on the page already. */
function drop(taken: TakenEdits, judge: (kind: Kind, id: string, edit: StoredForSource) => 'keep' | 'saved' | 'lost'): void {
	for (const kind of KIND_NAMES) {
		const edits: Record<string, StoredForSource> = taken.stored[kind]
		for (const [id, edit] of Object.entries(edits)) {
			if (KINDS[kind].tracked.value.has(id)) continue
			const verdict = judge(kind, id, edit)
			if (verdict === 'keep') continue
			if (verdict === 'lost') taken.isLost = true
			taken.gone[kind].add(id)
			delete edits[id]
		}
	}
}

/** Whether the page already shows what the edit made: nothing is left to save. */
function isInPage(stored: StoredEdits, kind: Kind, id: string, el: HTMLElement | undefined): boolean {
	if (!el) return false
	const text = kind === 'savedEdits' ? stored.savedEdits[id] : undefined
	if (text) return outlineOf(el.innerHTML) === outlineOf(text.currentHTML)
	const image = kind === 'savedImageEdits' ? stored.savedImageEdits[id] : undefined
	if (image) return el.getAttribute('src') === image.newSrc && (el.getAttribute('alt') ?? '') === image.newAlt
	const bg = kind === 'savedBgImageEdits' ? stored.savedBgImageEdits[id] : undefined
	if (bg) {
		const pairs = [
			[bg.originalBgImageClass, bg.newBgImageClass],
			[bg.originalBgSize, bg.newBgSize],
			[bg.originalBgPosition, bg.newBgPosition],
			[bg.originalBgRepeat, bg.newBgRepeat],
		]
		const has = (token: string | undefined) => !!token && el.classList.contains(token)
		return pairs.every(([before, after]) => before === after || (!has(before) && (!after || has(after))))
	}
	return false
}

/** The text and the formatting of some HTML, without what only the editor or the renderer puts on its elements. */
function outlineOf(html: string): string {
	const template = document.createElement('template')
	template.innerHTML = html
	const elements = Array.from(template.content.querySelectorAll('*'), el => `${el.tagName}.${el.className}:${textOfHtml(el.innerHTML)}`)
	return [textOfHtml(html), ...elements].join('|')
}
