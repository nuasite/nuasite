/**
 * The unsaved edits of a page, taken back only where they still belong. They are stored by element ID,
 * and an ID names another element once the page changed: an edit put on another element would be painted
 * over a different text, and saved there. So each is stored with the place it was made on.
 */

import type { ReadonlySignal } from '@preact/signals'
import { CSS, STORAGE_KEYS } from './constants.ts'
import { type PageElement, readableText, renameNestedIds, showsTheSame } from './page-update.ts'
import { rendersImageEdit } from './shown-image.ts'
import * as signals from './signals.ts'
import {
	loadAttributeEditsFromStorage,
	loadBgImageEditsFromStorage,
	loadColorEditsFromStorage,
	loadEditsFromStorage,
	loadImageEditsFromStorage,
	writeStoredEdits,
} from './storage.ts'
import type { Attribute, CmsManifest, EditPlace, StoredEdits, StoredForSource } from './types.ts'

type Kind = keyof StoredEdits

const KINDS: Record<Kind, { storageKey: string; tracked: ReadonlySignal<ReadonlyMap<string, unknown>> }> = {
	savedEdits: { storageKey: STORAGE_KEYS.PENDING_EDITS, tracked: signals.pendingChanges },
	savedImageEdits: { storageKey: STORAGE_KEYS.PENDING_IMAGE_EDITS, tracked: signals.pendingImageChanges },
	savedColorEdits: { storageKey: STORAGE_KEYS.PENDING_COLOR_EDITS, tracked: signals.pendingColorChanges },
	savedAttributeEdits: { storageKey: STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS, tracked: signals.pendingAttributeChanges },
	savedBgImageEdits: { storageKey: STORAGE_KEYS.PENDING_BG_IMAGE_EDITS, tracked: signals.pendingBgImageChanges },
}
const KIND_NAMES: readonly Kind[] = ['savedEdits', 'savedImageEdits', 'savedColorEdits', 'savedAttributeEdits', 'savedBgImageEdits']

/** The place of each element of a page: what the server rendered in it, formatting included, and which of the elements that render the same it is. */
export function placesOf(page: readonly PageElement[]): Map<string, EditPlace> {
	const places = page.map(({ id, key, formatting }) => ({ id, key: `${key}|${formatting}` }))
	const counts = new Map<string, number>()
	for (const { key } of places) counts.set(key, (counts.get(key) ?? 0) + 1)
	const seen = new Map<string, number>()
	return new Map(places.map(({ id, key }) => {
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
	/** The edits that still have their place, by the ID their element has now. */
	stored: StoredEdits
	/** The kinds whose storage holds something else than `stored`: one edit was dropped or got another ID. */
	changed: Set<Kind>
	/** Whether one that lost its place is not in the page either, so the person has to be told. A save can reload the page before its answer comes. */
	isLost: boolean
	/** The texts of those, for the person to copy. */
	lostTexts: string[]
	/** The edits of an earlier editor among `stored`. One of them that is lost is told of with the others it left. */
	adopted?: StoredEdits
	/** Whether the storage took no change of `stored`: it can be full. */
	isUnwritten: boolean
}

/**
 * Read the stored edits. `page` is the page as the server rendered it, so call this before any edit is painted.
 * Nothing is removed from the storage yet. `adopted` are edits an earlier editor stored, already matched to this
 * page (see `earlier-edits.ts`): they join the page's own, and are stored with them once the manifest is known.
 */
export function takeStoredEdits(page: readonly PageElement[], adopted?: StoredEdits): TakenEdits {
	const stored: StoredEdits = {
		savedEdits: loadEditsFromStorage(),
		savedImageEdits: loadImageEditsFromStorage(),
		savedColorEdits: loadColorEditsFromStorage(),
		savedAttributeEdits: loadAttributeEditsFromStorage(),
		savedBgImageEdits: loadBgImageEditsFromStorage(),
	}
	const taken: TakenEdits = { stored, changed: new Set(), isLost: false, lostTexts: [], adopted, isUnwritten: false }
	const places = placesOf(page)
	for (const kind of adopted ? KIND_NAMES : []) {
		const edits: Record<string, StoredForSource> = stored[kind]
		for (const [id, edit] of Object.entries<StoredForSource>(adopted![kind])) {
			edits[id] = { ...edit, place: places.get(id) }
			taken.changed.add(kind)
		}
	}
	const elements = new Map(page.map(({ id, el }) => [id, el]))
	// Every edit is judged by all that were stored, also by those taken out before it.
	const all: StoredEdits = {
		savedEdits: { ...stored.savedEdits },
		savedImageEdits: { ...stored.savedImageEdits },
		savedColorEdits: { ...stored.savedColorEdits },
		savedAttributeEdits: { ...stored.savedAttributeEdits },
		savedBgImageEdits: { ...stored.savedBgImageEdits },
	}
	const showsResult = (kind: Kind, id: string, at = id) => isInPage(all, kind, id, elements.get(at))
	const isUnmoved = (kind: Kind, id: string) => isSamePlace(all[kind][id]?.place, places.get(id))
	/** Whether an edit of the element `id`, of any kind an element is recognized by, makes what the one at `at` shows. */
	const isMadeBy = (id: string, at: string) => KIND_NAMES.some(kind => changesPlace(all, kind, id) && showsResult(kind, id, at))
	const editedIds = [...new Set(KIND_NAMES.flatMap(kind => Object.keys(all[kind])))]
	/** The other edited elements that would show the same. Once one of their edits is written, the element at `at` is not the one an edit was made on. */
	const makersOf = (id: string, at: string) => editedIds.filter(other => other !== id && isMadeBy(other, at))
	const moves = findMoves(
		stored,
		places,
		elements,
		(kind, id, to) => !showsResult(kind, id) && !isMadeBy(id, id) && makersOf(id, to).length === 0,
	)
	drop(taken, (kind, id, edit) => {
		if (moves[kind].has(id)) return 'keep'
		const isSame = isSamePlace(edit.place, places.get(id))
			&& makersOf(id, id).every(other => KIND_NAMES.every(otherKind => !all[otherKind][other] || isUnmoved(otherKind, other)))
		// What the element was edited from is gone from the page when the edit was written, or is there as what another
		// edit wrote. While it is still there, an element with the edit's content is another one that got the ID.
		const originals = [...places].filter(([at, { key }]) => key === edit.place?.key && !(at !== id && isMadeBy(at, at)))
		const isReplaced = originals.length === (edit.place?.count ?? 0) - 1
		if ((isSame || isReplaced) && showsResult(kind, id)) return 'saved'
		// Written together with the element's text: `dropChangedEdits` tells by the values whether this one was too.
		if (isReplaced && isMadeBy(id, id) && kind !== 'savedEdits' && kind !== 'savedImageEdits') {
			const edits: Record<string, StoredForSource> = stored[kind]
			edits[id] = { ...edit, place: places.get(id) }
			taken.changed.add(kind)
			return 'keep'
		}
		return isSame ? 'keep' : 'lost'
	})
	for (const kind of KIND_NAMES) {
		if (moves[kind].size === 0) continue
		taken.changed.add(kind)
		const edits: Record<string, StoredForSource> = stored[kind]
		const moved = [...moves[kind]].map(([id, to]) => [to, edits[id]!] as const)
		for (const id of moves[kind].keys()) delete edits[id]
		for (const [to, edit] of moved) edits[to] = edit
	}
	return taken
}

type Moves = Record<Kind, Map<string, string>>

/**
 * The edits whose element got another ID, as when something was added above it, each with that ID. Only an
 * element nothing else on the page renders the same as is found: of several equal ones another may be gone.
 * `isCertain` says whether the found one is what the edit was made on, not what an edit that is written made.
 */
function findMoves(
	stored: StoredEdits,
	places: ReadonlyMap<string, EditPlace>,
	elements: ReadonlyMap<string, HTMLElement>,
	isCertain: (kind: Kind, id: string, to: string) => boolean,
): Moves {
	const moves: Moves = {
		savedEdits: new Map(),
		savedImageEdits: new Map(),
		savedColorEdits: new Map(),
		savedAttributeEdits: new Map(),
		savedBgImageEdits: new Map(),
	}
	const alone = new Map([...places].filter(([, { count }]) => count === 1).map(([id, { key }]) => [key, id]))
	for (const kind of KIND_NAMES) {
		const tracked = KINDS[kind].tracked.value
		for (const [id, edit] of Object.entries<StoredForSource>(stored[kind])) {
			const to = edit.place?.count === 1 ? alone.get(edit.place.key) : undefined
			if (to === undefined || to === id || tracked.has(id) || tracked.has(to) || !isCertain(kind, id, to)) continue
			const text = kind === 'savedEdits' ? stored.savedEdits[id] : undefined
			if (text) {
				// The elements inside have other IDs as well.
				const before = [...text.originalText.matchAll(/\{\{cms:([^}]+)\}\}/g)].map(match => match[1]!)
				const now = [...elements.get(to)?.querySelectorAll(`[${CSS.ID_ATTRIBUTE}]`) ?? []].map(el => el.getAttribute(CSS.ID_ATTRIBUTE) ?? '')
				if (before.length !== now.length) continue
				const renamed = new Map(before.map((old, i) => [old, { id: now[i]! }]))
				text.originalText = renameNestedIds(text.originalText, renamed)
				text.newText = renameNestedIds(text.newText, renamed)
				text.currentHTML = renameNestedIds(text.currentHTML, renamed)
			}
			moves[kind].set(id, to)
		}
	}
	return moves
}

/**
 * Once the manifest is known: sort out also the edits made for another file or on other classes and attributes,
 * and bring the storage up to date. Returns the elements that lose an edit of their text here.
 */
export function dropChangedEdits(taken: TakenEdits, manifest: CmsManifest): string[] {
	const { stored } = taken
	const holds = (now: Record<string, Attribute> | undefined, values: Record<string, Attribute> | undefined) =>
		Object.entries(values ?? {}).every(([name, { value }]) => (now?.[name]?.value ?? '') === (value ?? ''))
	const judge = (now: Record<string, Attribute> | undefined, original: Record<string, Attribute>, edited: Record<string, Attribute>) =>
		holds(now, original) ? 'keep' : holds(now, edited) ? 'saved' : 'lost'
	const textsBefore = Object.keys(stored.savedEdits)
	drop(taken, (kind, id, edit) => {
		const entry = manifest.entries[id]
		if (edit.sourcePath && entry?.sourcePath && edit.sourcePath !== entry.sourcePath) return 'lost'
		const color = kind === 'savedColorEdits' ? stored.savedColorEdits[id] : undefined
		if (color) return judge(entry?.colorClasses, color.originalClasses, color.newClasses)
		const attributes = kind === 'savedAttributeEdits' ? stored.savedAttributeEdits[id] : undefined
		if (attributes) return judge(entry?.attributes, attributes.originalAttributes, attributes.newAttributes)
		const bg = kind === 'savedBgImageEdits' ? stored.savedBgImageEdits[id] : undefined
		if (bg) {
			const now = entry?.backgroundImage
			return judge(
				now && bgClasses(now.bgImageClass, now.bgSize, now.bgPosition, now.bgRepeat),
				bgClasses(bg.originalBgImageClass, bg.originalBgSize, bg.originalBgPosition, bg.originalBgRepeat),
				bgClasses(bg.newBgImageClass, bg.newBgSize, bg.newBgPosition, bg.newBgRepeat),
			)
		}
		return 'keep'
	})
	writeChanged(taken)
	return textsBefore.filter(id => !stored.savedEdits[id])
}

function writeChanged(taken: TakenEdits): void {
	const written = [...taken.changed].map(kind => writeStoredEdits(KINDS[kind].storageKey, taken.stored[kind]))
	taken.isUnwritten = written.includes(false)
}

/**
 * Once the page is set up: take out the edits nothing tracks, since their element cannot be edited any more. Without
 * a word when it was handed to the host. Returns the elements that lose an edit of their text here.
 */
export function dropUntrackedEdits(taken: TakenEdits, handedOver: ReadonlySet<string>): string[] {
	const { stored } = taken
	const textsBefore = Object.keys(stored.savedEdits).filter(id => !handedOver.has(id))
	drop(taken, (_kind, id) => handedOver.has(id) ? 'saved' : 'lost')
	writeChanged(taken)
	return textsBefore.filter(id => !stored.savedEdits[id])
}

/** The elements with a stored edit whose source was known when it was made, and is not in this manifest. An `adopted` edit was made on a known source too, though it does not say which. */
export function editsToLocate({ stored, adopted }: TakenEdits, manifest: CmsManifest): string[] {
	const ids = KIND_NAMES.flatMap(kind =>
		Object.entries<StoredForSource>(stored[kind]).filter(([id, edit]) => edit.sourcePath || adopted?.[kind][id]).map(([id]) => id)
	)
	return [...new Set(ids)].filter(id => manifest.entries[id] && !manifest.entries[id].sourcePath)
}

/** The classes of a background image, compared like other classes. */
export function bgClasses(image: string, size = '', position = '', repeat = ''): Record<'image' | 'size' | 'position' | 'repeat', Attribute> {
	return { image: { value: image }, size: { value: size }, position: { value: position }, repeat: { value: repeat } }
}

/** Take out the edits `judge` does not keep. One still tracked from the last edit mode is on the page already. */
function drop(taken: TakenEdits, judge: (kind: Kind, id: string, edit: StoredForSource) => 'keep' | 'saved' | 'lost'): void {
	for (const kind of KIND_NAMES) {
		const edits: Record<string, StoredForSource> = taken.stored[kind]
		for (const [id, edit] of Object.entries(edits)) {
			if (KINDS[kind].tracked.value.has(id)) continue
			const verdict = judge(kind, id, edit)
			if (verdict === 'keep') continue
			if (verdict === 'lost' && !taken.adopted?.[kind][id]) {
				taken.isLost = true
				if (kind === 'savedEdits') taken.lostTexts.push(readableText(taken.stored.savedEdits[id]!.currentHTML))
			}
			taken.changed.add(kind)
			delete edits[id]
		}
	}
}

/** Whether the edit changes what its element is recognized by (see `placesOf`): its text, `src` or `href`. */
function changesPlace(stored: StoredEdits, kind: Kind, id: string): boolean {
	if (kind !== 'savedAttributeEdits') return kind === 'savedEdits' || kind === 'savedImageEdits'
	const edit = stored.savedAttributeEdits[id]
	return ['href', 'src'].some(name => edit?.newAttributes[name]?.value !== edit?.originalAttributes[name]?.value)
}

/** Whether the page already shows what the edit made: nothing is left to save. */
function isInPage(stored: StoredEdits, kind: Kind, id: string, el: HTMLElement | undefined): boolean {
	if (!el) return false
	const text = kind === 'savedEdits' ? stored.savedEdits[id] : undefined
	if (text) return showsTheSame(el.innerHTML, text.currentHTML, el)
	const image = kind === 'savedImageEdits' ? stored.savedImageEdits[id] : undefined
	if (image) return rendersImageEdit(el.getAttribute('src'), image) && (el.getAttribute('alt') ?? '') === image.newAlt
	const attributes = kind === 'savedAttributeEdits' ? stored.savedAttributeEdits[id] : undefined
	if (attributes) {
		const edited = Object.entries(attributes.newAttributes).filter(([name, { value }]) => value !== attributes.originalAttributes[name]?.value)
		return edited.length > 0 && edited.every(([name, { value }]) => el.getAttribute(name) === value)
	}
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
