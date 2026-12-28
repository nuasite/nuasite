/**
 * Putting a page together from sections (experimental): what the controls over a section (`SectionTools`)
 * do. The page marks its list with `data-nua-sections` and each section with `data-nua-section` (its type).
 *
 * An operation shows in the page at once. It is then written through the field routes, one after another,
 * and last the page is asked for again and what the server renders otherwise is put in (`section-page.ts`).
 * The page reloads only when that cannot be done. A refused write puts the page back.
 */

import { newRepeaterItem } from '@nuasite/cms-core/editor-write-model'
import { type FieldDefinition, parseFieldAddress, type SectionTypeDefinition } from '@nuasite/cms-types'
import { computed, signal } from '@preact/signals'
import { declaredField } from '../handlers/field-ops.ts'
import { fieldEntryKey, readFieldHash } from './api.ts'
import { followPageUpdate, holdSavesFor, listItemPosition, readyEntryHash, setEntryHash, watchEntryWrites } from './editor.ts'
import { fetchWithTimeout } from './fetch.ts'
import { addWrittenSteps, clearHistory } from './history.ts'
import {
	addressOf,
	arrange,
	copyOf,
	emptySection,
	fetchRender,
	findList,
	isHidden,
	isSameRender,
	keepInPlace,
	liveSections,
	matchShown,
	type PageRender,
	ReloadNeeded,
	sectionsOf,
	ServerUnreachable,
	setHidden,
	shapeOf,
	type ShownPage,
	shownRevision,
	showRender,
	showsOperations,
} from './section-page.ts'
import * as signals from './signals.ts'
import { STRINGS } from './strings.ts'
import type { CmsManifest } from './types.ts'

const TEXTS = STRINGS.section

export type SectionValue = Record<string, unknown> & { type: string }

export interface PageSection {
	element: HTMLElement
	list: HTMLElement
	address: string
	index: number
	count: number
	type: string
	hidden: boolean
	/** The type's declaration; absent for a type the site no longer has. */
	definition: SectionTypeDefinition | undefined
}

/** The section types the list an element is marked as may hold. */
export function sectionTypesOf(manifest: CmsManifest, list: HTMLElement): SectionTypeDefinition[] {
	const parsed = parseFieldAddress(list.getAttribute('data-nua-list') ?? '')
	const fields = parsed ? manifest.collectionDefinitions?.[parsed.collection]?.fields : undefined
	return (parsed && fields && declaredField(fields, parsed.path)?.field.sections) || []
}

export function readSection(manifest: CmsManifest, element: HTMLElement): PageSection | null {
	const position = listItemPosition(element)
	if (!position) return null
	const type = element.getAttribute('data-nua-section') ?? ''
	const definition = sectionTypesOf(manifest, position.list).find(section => section.type === type)
	const { address, list, index, count } = position
	return { element, list, address, index, count, type, hidden: isHidden(element), definition }
}

/** What a section type offers in the picker: each preset, or the type with its required fields blank. */
export function sectionChoices(types: SectionTypeDefinition[]): Array<{ definition: SectionTypeDefinition; label: string; value: SectionValue }> {
	return types.flatMap(definition => {
		const { type, presets } = definition
		const label = definition.label ?? type
		if (!presets?.length) return [{ definition, label, value: { type, ...newRepeaterItem(definition.fields) } }]
		return presets.map(preset => ({ definition, label: preset.label ?? label, value: { type, ...structuredClone(preset.values) } }))
	})
}

/** The fields a settings form shows, those of a group (`{ group: 'Look' }`) first. */
export function settingsFields(definition: SectionTypeDefinition): FieldDefinition[] {
	const shown = definition.fields.filter(field => !field.hidden)
	return [...shown.filter(field => field.group), ...shown.filter(field => !field.group)]
}

export async function readValue(apiBase: string, address: string): Promise<unknown> {
	const res = await fetchWithTimeout(`${apiBase}/field?address=${encodeURIComponent(address)}`, { credentials: 'include' })
	const body: { value?: unknown } = res.ok ? await res.json().catch(() => ({})) : {}
	return body.value
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

// ============================================================================
// Operations
// ============================================================================

/** Fields of a section to write; those in `without` are left out of it. */
export interface SectionChanges {
	values: Record<string, unknown>
	without: string[]
}

/** One change of a list of sections, by the indices it has before it. */
type Operation =
	| { kind: 'move'; index: number; to: number }
	/** `value` is missing until the write that knows it: the copied section's, or the one another operation takes out. */
	| { kind: 'insert'; index: number; type: string; value?: unknown; copyOf?: number }
	| { kind: 'remove'; index: number }
	| { kind: 'hide'; index: number; hidden: boolean }
	| { kind: 'set'; index: number; changes: SectionChanges }

/** An operation done on the page, with the one that takes it back. */
interface Step {
	list: string
	label: string
	redo: Operation
	undo: Operation
	/** The types in the list after the step, and before it. */
	after: string
	before: string
}

const MAX_STEPS = 30
const STEPS_KEY = 'cms-section-steps'

const undoSteps = signal<Step[]>([])
const redoSteps = signal<Step[]>([])

/** What the notice over the page says of the last operation; null when there is none to take back. */
export const lastOperation = signal<{ label: string } | null>(null)
/** Counts the changes the operations made to the page, for what is drawn over it. */
export const sectionsVersion = signal(0)
/** Counts the times the page came to show what the file says. */
export const renderedVersion = signal(0)

/**
 * The hash of each entry's file the page's sections are from, by `<collection>/<id>`: read before the render
 * the page shows was asked for, and moved on by the writes made here. An operation names a section by its
 * place, so it is written under this hash only. Under a newer one the place could be another section's.
 */
const pageHashes = new Map<string, string>()

const entryOf = (step: Step) => fieldEntryKey(step.list)

function setSteps(undo: Step[], redo: Step[]): void {
	undoSteps.value = undo.slice(-MAX_STEPS)
	redoSteps.value = redo
	storeSteps()
}

interface StoredSteps {
	path: string
	/** The files' hashes after the last step. */
	hashes: Record<string, string>
	undo: Step[]
	redo: Step[]
}

/** The steps outlive a reload of the page. */
function storeSteps(): void {
	const stored: StoredSteps = {
		path: window.location.pathname,
		hashes: Object.fromEntries(pageHashes),
		undo: undoSteps.value,
		redo: redoSteps.value,
	}
	try {
		sessionStorage.setItem(STEPS_KEY, JSON.stringify(stored))
	} catch {
		// Full or not allowed: undo works until the page reloads.
	}
}

function storedSteps(): StoredSteps | null {
	try {
		const stored: StoredSteps | null = JSON.parse(sessionStorage.getItem(STEPS_KEY) ?? 'null')
		return stored?.path === window.location.pathname && stored.hashes ? stored : null
	} catch {
		// Not readable: nothing to take back.
		return null
	}
}

/** The files' hashes now, of every entry the page has a list of sections from. One that cannot be read is left out. */
async function readHashes(): Promise<Map<string, string>> {
	const addresses = new Map([...document.querySelectorAll('[data-nua-sections]')].map(list => [fieldEntryKey(addressOf(list)), addressOf(list)]))
	const read = await Promise.all([...addresses].map(async ([key, address]) => ({ key, hash: await readFieldHash(apiBase, address) })))
	return new Map(read.flatMap(({ key, hash }): Array<[string, string]> => hash === undefined ? [] : [[key, hash]]))
}

const isOfOtherFile = (hashes: ReadonlyMap<string, string>) => [...hashes].some(([key, hash]) => pageHashes.get(key) !== hash)

/** The page shows the files of these hashes. Steps in a file someone else changed go: they would undo that change too. */
function followFiles(hashes: ReadonlyMap<string, string>): void {
	if (!isOfOtherFile(hashes)) return
	const isKept = (step: Step) => pageHashes.get(entryOf(step)) === (hashes.get(entryOf(step)) ?? pageHashes.get(entryOf(step)))
	const [undo, redo] = [undoSteps.value.filter(isKept), redoSteps.value.filter(isKept)]
	if (undo.at(-1) !== undoSteps.value.at(-1)) lastOperation.value = null
	for (const [key, hash] of hashes) pageHashes.set(key, hash)
	setSteps(undo, redo)
}

const fits = (step: Step, shape: 'before' | 'after') => {
	const list = findList(step.list)
	return !!list && shapeOf(list) === step[shape]
}

// ============================================================================
// The live page
// ============================================================================

/** Sections taken out of the page, by the operation that puts them back: undo then shows them at once. */
const takenOut = new WeakMap<Operation, HTMLElement>()
/** Sections whose content was written since the last render: what they look like only the server knows. */
let edited = new WeakSet<HTMLElement>()
/** What took the place of a section's element, for controls that were opened over the old one. */
const successors = new WeakMap<HTMLElement, HTMLElement>()

/** The element that shows a section now. */
export function currentElement(element: HTMLElement): HTMLElement {
	let current = element
	for (let next = successors.get(current); next; next = successors.get(current)) current = next
	return current
}

/** Do an operation on the live page. Returns the section it leaves to look at. */
function showOperation(list: HTMLElement, operation: Operation, inverse: Operation): HTMLElement | null {
	const sections = sectionsOf(list)
	const section = sections[operation.index]
	switch (operation.kind) {
		case 'move':
			if (!section) return null
			sections.splice(operation.index, 1)
			sections.splice(operation.to, 0, section)
			keepInPlace(section, () => arrange(list, sections))
			return section
		case 'remove':
			if (!section) return null
			takenOut.set(inverse, section)
			sections.splice(operation.index, 1)
			arrange(list, sections)
			return null
		case 'insert': {
			const source = operation.copyOf === undefined ? undefined : sections[operation.copyOf]
			const added = takenOut.get(operation) ?? (source ? copyOf(source) : emptySection(operation.type))
			takenOut.delete(operation)
			sections.splice(operation.index, 0, added)
			arrange(list, sections)
			return added
		}
		case 'hide':
			if (section) setHidden(section, operation.hidden)
			return section ?? null
		case 'set':
			if (section) edited.add(section)
			return section ?? null
	}
}

// ============================================================================
// Writing
// ============================================================================

interface QueuedOperation {
	list: HTMLElement
	operation: Operation
	/** Its opposite: the write fills in what only the file says. */
	inverse: Operation
	/** The page and the steps from before it. */
	sections: Array<{ element: HTMLElement; hidden: boolean }>
	steps: [undo: Step[], redo: Step[]]
	/** Told whether the operation was written. */
	onDone: (isWritten: boolean) => void
}

const queue: QueuedOperation[] = []
let apiBase = ''
let running = false
/** A render the page does not show may be there. */
let isStale = false
/** An operation was written since the page showed a render: the next one is awaited, not only looked for. */
let isAwaitingRender = false
let shown: ShownPage | null = null
/** The first render, to compare the next ones with. Nothing is written before it is here: later it would be another page. */
let shownLoading: Promise<void> = Promise.resolve()

function perform(list: HTMLElement, operation: Operation, inverse: Operation, onDone: QueuedOperation['onDone'] = () => {}): HTMLElement | null {
	queue.push({
		list,
		operation,
		inverse,
		sections: sectionsOf(list).map(element => ({ element, hidden: isHidden(element) })),
		steps: [undoSteps.value, redoSteps.value],
		onDone,
	})
	const section = showOperation(list, operation, inverse)
	// Its steps are older than any of the texts from here on.
	clearHistory()
	sectionsVersion.value++
	// It is written before the page is asked for again.
	wake?.()
	run()
	return section
}

function doStep(list: HTMLElement, label: string, redo: Operation, undo: Operation, onDone?: QueuedOperation['onDone']): HTMLElement | null {
	const before = shapeOf(list)
	const steps = undoSteps.value
	const section = perform(list, redo, undo, onDone)
	setSteps([...steps, { list: addressOf(list), label, redo, undo, before, after: shapeOf(list) }], [])
	lastOperation.value = { label }
	return section
}

function stepBack(): void {
	const step = undoSteps.value.at(-1)
	if (!step) return
	const list = findList(step.list)
	if (!list || !fits(step, 'after')) return dropSteps()
	const [undo, redo] = [undoSteps.value, redoSteps.value]
	bringIntoView(perform(list, step.undo, step.redo))
	setSteps(undo.slice(0, -1), [...redo, step])
	lastOperation.value = null
}

function stepForward(): void {
	const step = redoSteps.value.at(-1)
	if (!step) return
	const list = findList(step.list)
	if (!list || !fits(step, 'before')) return dropSteps()
	const [undo, redo] = [undoSteps.value, redoSteps.value]
	bringIntoView(perform(list, step.redo, step.undo))
	setSteps([...undo, step], redo.slice(0, -1))
	lastOperation.value = { label: step.label }
}

/** The list is not what the steps left: someone else changed it. */
function dropSteps(): void {
	setSteps([], [])
	lastOperation.value = null
	signals.showToast(TEXTS.nothingToUndo, 'info')
}

export const undoOperation = stepBack

function bringIntoView(section: HTMLElement | null): void {
	const rect = section?.getBoundingClientRect()
	if (rect && (rect.bottom < 80 || rect.top > window.innerHeight - 80)) section?.scrollIntoView({ block: 'center', behavior: 'instant' })
}

function run(): void {
	if (running) return
	running = true
	holdSavesFor(
		work().finally(() => {
			running = false
		}),
	)
}

async function work(): Promise<void> {
	while (queue.length > 0 || isStale) {
		const next = queue[0]
		if (!next) {
			isStale = false
			await refresh()
			continue
		}
		try {
			await shownLoading
			await write(next)
			queue.shift()
			isAwaitingRender = true
			isReported = false
			// The write filled in what taking the operation back needs.
			storeSteps()
			next.onDone(true)
		} catch (error) {
			takeBack(next)
			signals.showToast(error instanceof Error ? error.message : TEXTS.notChanged, 'error')
		}
		lastChangeAt = Date.now()
		isStale = true
	}
}

/** Put the page back as it was before a refused operation and all after it. */
function takeBack({ list, sections, steps }: QueuedOperation): void {
	const refused = queue.splice(0)
	arrange(list, sections.map(({ element }) => element))
	for (const { element, hidden } of sections) setHidden(element, hidden)
	setSteps(...steps)
	lastOperation.value = null
	sectionsVersion.value++
	// The last one first, as each goes back to what was before it.
	for (const { onDone } of refused.reverse()) onDone(false)
}

async function write({ list, operation, inverse }: QueuedOperation): Promise<void> {
	const address = addressOf(list)
	const key = fieldEntryKey(address)
	// Without a render the page is known to show, its places in the file are not certain. `refresh` gets one, or reloads.
	if (!shown) throw new Error(TEXTS.notChanged)
	const isWritable = await readyEntryHash(key) !== undefined
	const baseHash = pageHashes.get(key)
	if (!isWritable || baseHash === undefined) throw new Error(TEXTS.hashMissing)
	const send = async (route: string, body: Record<string, unknown>) => {
		const res = await fetchWithTimeout(`${apiBase}/field/${route}`, {
			method: 'POST',
			credentials: 'include',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ ...body, baseHash, fallbackFrom: list.closest('[data-nua-fallback]')?.getAttribute('data-nua-fallback') ?? undefined }),
		})
		const result: { success?: boolean; error?: string; sourceHash?: string } = await res.json().catch(() => ({}))
		if (!res.ok || !result.success) throw new Error(result.error ?? `${TEXTS.notChanged} (${res.status})`)
		setEntryHash(key, result.sourceHash)
		if (result.sourceHash) pageHashes.set(key, result.sourceHash)
		else pageHashes.delete(key)
	}
	const read = async (index: number) => {
		const value = await readValue(apiBase, `${address}.${index}`)
		if (!isRecord(value)) throw new Error(TEXTS.notRead)
		return value
	}
	const item = `${address}.${operation.index}`
	switch (operation.kind) {
		case 'move':
			return send('move-item', { address: item, index: operation.to })
		case 'remove':
			if (inverse.kind === 'insert') inverse.value = await read(operation.index)
			return send('remove-item', { address: item })
		case 'insert': {
			if (operation.copyOf !== undefined) {
				operation.value = await read(operation.copyOf)
				// Done again later, it adds what it added now.
				delete operation.copyOf
			}
			if (sectionTypesOf(signals.manifest.value, list).some(({ type }) => type === operation.type)) {
				return send('add-item', { address, index: operation.index, value: operation.value })
			}
			// A type the site no longer has can come back only as a part of the list it was in.
			const sections = await readValue(apiBase, address)
			if (!Array.isArray(sections)) throw new Error(TEXTS.notRead)
			return send('update', { address, value: [...sections.slice(0, operation.index), operation.value, ...sections.slice(operation.index)] })
		}
		case 'hide':
			return send('update', { address: `${item}.hidden`, value: operation.hidden })
		case 'set': {
			const value = await read(operation.index)
			const { values, without } = operation.changes
			const names = [...Object.keys(values), ...without]
			if (inverse.kind === 'set') {
				const had = names.filter(name => Object.hasOwn(value, name))
				inverse.changes = { values: Object.fromEntries(had.map(name => [name, value[name]])), without: names.filter(name => !had.includes(name)) }
			}
			const kept = Object.entries({ ...value, ...values }).filter(([name]) => !without.includes(name))
			return send('update', { address: item, value: Object.fromEntries(kept) })
		}
	}
}

// ============================================================================
// Showing what the server renders
// ============================================================================

/** How long a render with the last operation in it is waited for. */
const RENDER_MS = 6000
/** A dev server reports a change more than once, the first time before the page has it. */
const SETTLE_MS = 1500
/** How often a server that cannot be reached is tried. */
const UNREACHABLE_MS = 3000
/** How long after a write a change the server reports is taken for that write, and not for work on the site's code. */
const OWN_CHANGE_MS = 10000

let lastChangeAt = 0
/** Whether the server reported a change since the last write. */
let isReported = false
let wake: (() => void) | null = null

function nextTry(delay: number): Promise<void> {
	return new Promise(resolve => {
		const done = () => {
			clearTimeout(timer)
			wake = null
			resolve()
		}
		const timer = setTimeout(done, delay)
		wake = done
	})
}

/** The page as the server renders it, with the hashes of its files; null while the server cannot be reached. */
async function askForPage(): Promise<{ hashes: Map<string, string>; render: PageRender } | null> {
	// The hashes first: a change written between the two is then refused by the next write, not overwritten.
	const hashes = await readHashes()
	try {
		return { hashes, render: await fetchRender() }
	} catch (error) {
		if (error instanceof ServerUnreachable) return null
		throw error
	}
}

/** Ask for the page until it has the last operation in it, and show what is different there. */
async function refresh(): Promise<void> {
	let started = Date.now()
	try {
		for (let delay = 100;; delay = Math.min(delay * 2, 1000)) {
			const answer = await askForPage()
			// Operations done meanwhile are written first; the page is asked for after them.
			if (queue.length > 0) return void (isStale = true)
			if (!answer) {
				await nextTry(UNREACHABLE_MS)
				if (queue.length > 0) return void (isStale = true)
				started = Date.now()
				continue
			}
			const { hashes, render } = answer
			shown ??= matchShown(render, liveSections())
			if (!shown) throw new ReloadNeeded('The page is not the one the server renders')
			// Someone else changed the file. The server can answer with the page from before that for a moment.
			if (isOfOtherFile(hashes) && Date.now() - started <= SETTLE_MS) {
				await nextTry(delay)
				if (queue.length > 0) return void (isStale = true)
				continue
			}
			const isSame = isSameRender(shown.render, render)
			if (isAwaitingRender) {
				const waited = Date.now() - started
				const isDone = showsOperations(shown, render, edited)
				// The server went through the change and the page is the same: it does not show what was written.
				if (isSame && isDone && (waited > RENDER_MS || (isReported && waited > SETTLE_MS))) {
					followFiles(hashes)
					break
				}
				if (isSame || !isDone) {
					if (waited > RENDER_MS && isSame) throw new ReloadNeeded('The server did not render the change')
					if (waited <= RENDER_MS) {
						await nextTry(delay)
						if (queue.length > 0) return void (isStale = true)
						continue
					}
				}
			} else if (isSame) {
				return followFiles(hashes)
			}
			const isShown = await showRender(shown, render, () => queue.length === 0, change => {
				shown = change.shown
				followFiles(hashes)
				for (const [from, to] of change.replaced) successors.set(from, to)
				followPageUpdate(change.ids)
			})
			if (!isShown) return void (isStale = true)
			break
		}
		isAwaitingRender = false
		// A save waits for this and writes the sections it marked only then.
		if (!signals.isSaving.value) edited = new WeakSet()
		sectionsVersion.value++
		renderedVersion.value++
	} catch (error) {
		console.info('[CMS] Reloading the page:', error instanceof Error ? error.message : error)
		window.location.reload()
		// Nothing else is to happen to a page that goes away.
		await new Promise(() => {})
	}
}

/** The server reports a change of the site's files and would reload the page. */
function onExternalChange(event: Event): void {
	const revision: unknown = event instanceof CustomEvent ? event.detail?.revision : undefined
	if (typeof revision === 'string' && revision === shownRevision()) return event.preventDefault()
	const isOwn = running || signals.isSaving.value || Date.now() - lastChangeAt < OWN_CHANGE_MS
	if (!shown || !isOwn) return
	event.preventDefault()
	isStale = true
	isReported = true
	wake?.()
	run()
}

/** The elements with an edit that is not saved yet. */
function dirtyElements(): HTMLElement[] {
	return Object.values(signals.changeRegistry).flatMap(({ mapSignal }) =>
		[...mapSignal.peek().values()].flatMap(change => change.isDirty ? change.element : [])
	)
}

/** Whether the page has a list of sections. */
export const hasSections = () => document.querySelector('[data-nua-sections]') !== null

/** Get the render the loaded page is of, the hashes of its files, and the steps stored for those files. */
async function loadShown(): Promise<void> {
	const url = window.location.href
	const live = liveSections()
	const answer = await askForPage().catch(() => null)
	if (!answer || window.location.href !== url) return
	shown = matchShown(answer.render, live)
	if (!shown) return
	for (const [key, hash] of answer.hashes) pageHashes.set(key, hash)
	const stored = storedSteps()
	if (!stored) return
	// The file is another one than the last step left: the steps would undo what someone else did.
	const isKept = (step: Step) => stored.hashes[entryOf(step)] !== undefined && stored.hashes[entryOf(step)] === pageHashes.get(entryOf(step))
	// An operation done while this loaded comes after them.
	const isNew = undoSteps.value.length > 0
	setSteps([...stored.undo.filter(isKept), ...undoSteps.value], isNew ? [] : stored.redo.filter(isKept))
}

/** Keep the page's sections in step with the server while it is edited. */
export function watchSections(base: string): () => void {
	apiBase = base
	const load = () => {
		shown = null
		pageHashes.clear()
		undoSteps.value = []
		redoSteps.value = []
		lastOperation.value = null
		if (hasSections()) shownLoading = loadShown()
	}
	load()
	const stopWrites = watchEntryWrites((key, before, after) => {
		// Written over a change the page does not show: its places in the file are as old as they were.
		if (pageHashes.get(key) !== before) return
		pageHashes.set(key, after)
		storeSteps()
	})
	const stopSteps = addWrittenSteps({
		canUndo: computed(() => undoSteps.value.length > 0),
		canRedo: computed(() => redoSteps.value.length > 0),
		undo: stepBack,
		redo: stepForward,
	})
	const stopSaves = signals.isSaving.subscribe(() => {
		if (signals.totalDirtyCount.peek() === 0) return
		lastChangeAt = Date.now()
		for (const element of dirtyElements()) {
			const section = element.closest<HTMLElement>('[data-nua-section]')
			if (section) edited.add(section)
		}
	})
	window.addEventListener('nua:external-change', onExternalChange)
	document.addEventListener('astro:page-load', load)
	return () => {
		stopSteps()
		stopSaves()
		stopWrites()
		window.removeEventListener('nua:external-change', onExternalChange)
		document.removeEventListener('astro:page-load', load)
	}
}

// ============================================================================
// What the controls do
// ============================================================================

export function moveSection({ list, index, count }: PageSection, by: -1 | 1): HTMLElement | null {
	const to = index + by
	if (to < 0 || to >= count) return null
	return doStep(list, by < 0 ? TEXTS.done.up : TEXTS.done.down, { kind: 'move', index, to }, { kind: 'move', index: to, to: index })
}

export function duplicateSection({ list, index, type }: PageSection): HTMLElement | null {
	const added = doStep(list, TEXTS.done.duplicate, { kind: 'insert', index: index + 1, type, copyOf: index }, { kind: 'remove', index: index + 1 })
	bringIntoView(added)
	return added
}

export function removeSection({ list, index, type }: PageSection): void {
	doStep(list, TEXTS.done.remove, { kind: 'remove', index }, { kind: 'insert', index, type })
}

export function setSectionHidden({ list, index }: PageSection, hidden: boolean): void {
	doStep(list, hidden ? TEXTS.done.hide : TEXTS.done.show, { kind: 'hide', index, hidden }, { kind: 'hide', index, hidden: !hidden })
}

export function addSection(list: HTMLElement, index: number, label: string, value: SectionValue): HTMLElement | null {
	const added = doStep(list, TEXTS.done.add(label), { kind: 'insert', index, type: value.type, value }, { kind: 'remove', index })
	bringIntoView(added)
	return added
}

/** Write the fields a settings form changed. Says whether they were written. */
export function changeSection({ list, index }: PageSection, changes: SectionChanges): Promise<boolean> {
	return new Promise(resolve => {
		doStep(list, TEXTS.done.set, { kind: 'set', index, changes }, { kind: 'set', index, changes: { values: {}, without: [] } }, resolve)
	})
}
