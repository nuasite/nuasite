/**
 * Putting a page together from sections: what the controls over a section (`SectionTools`) do. The page
 * marks its list with `data-nua-sections` and each section with `data-nua-section` (its type), and every
 * operation is one write of that list through the field routes, after which the page reloads.
 */

import { newRepeaterItem } from '@nuasite/cms-core/editor-write-model'
import { type FieldDefinition, parseFieldAddress, type SectionTypeDefinition } from '@nuasite/cms-types'
import { declaredField } from '../handlers/field-ops.ts'
import { fieldEntryKey, readFieldHash } from './api.ts'
import { listItemPosition, runListItemAction, writeStructure } from './editor.ts'
import { fetchWithTimeout } from './fetch.ts'
import type { CmsManifest } from './types.ts'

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
	// `hidden` stands on both, so a section with no component is told apart by its own mark.
	const hidden = element.hasAttribute('hidden') && !element.hasAttribute('data-nua-section-missing')
	return { element, list, address, index, count, type, hidden, definition }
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

/** What the page picks up after the reload an operation ends with: where to look, and how to take it back. */
export interface SectionResult {
	list: string
	/** The section to bring into view. */
	index?: number
	label: string
	before: unknown
	/** The file's hash the operation left: taking it back over a later change is refused. */
	sourceHash?: string
	/** When it was done. */
	at: number
}

const RESULT_KEY = 'cms-section-result'

/** How long after an operation a page that loads still scrolls to the section it was done on. */
const FOCUS_MS = 5000

/**
 * The result the last operation left for this page, for as long as the file is as the operation left it.
 * It outlives the reload: the dev server reloads the page once more when it sees the file change.
 */
export async function readSectionResult(apiBase: string): Promise<{ result: SectionResult; focus: boolean } | null> {
	const stored = sessionStorage.getItem(RESULT_KEY)
	if (!stored) return null
	try {
		const result: SectionResult = JSON.parse(stored)
		if (!document.querySelector(`[data-nua-list="${CSS.escape(result.list)}"]`)) return null
		if (await readFieldHash(apiBase, result.list) === result.sourceHash) return { result, focus: Date.now() - result.at < FOCUS_MS }
	} catch {
		// Not readable: nothing to take back.
	}
	forgetSectionResult()
	return null
}

export function forgetSectionResult(): void {
	sessionStorage.removeItem(RESULT_KEY)
}

type Outcome = { success: boolean; error?: string; sourceHash?: string }

async function change(apiBase: string, list: HTMLElement, label: string, index: number | undefined, write: () => Promise<Outcome>): Promise<Outcome> {
	const address = list.getAttribute('data-nua-list') ?? ''
	const before = await readValue(apiBase, address)
	const result = await write()
	if (!result.success) return result
	const left: SectionResult = { list: address, index, label, before, sourceHash: result.sourceHash, at: Date.now() }
	sessionStorage.setItem(RESULT_KEY, JSON.stringify(left))
	window.location.reload()
	return result
}

const LABELS = { up: 'Section moved up', down: 'Section moved down', duplicate: 'Section duplicated', remove: 'Section removed' }

/** Move, duplicate or remove a section. */
export function runSectionAction(apiBase: string, section: PageSection, action: keyof typeof LABELS): Promise<Outcome> {
	const focus = { up: section.index - 1, down: section.index + 1, duplicate: section.index + 1, remove: undefined }[action]
	return change(apiBase, section.list, LABELS[action], focus, () => runListItemAction(apiBase, section.element, action))
}

export function addSection(apiBase: string, list: HTMLElement, index: number, label: string, value: SectionValue): Promise<Outcome> {
	const address = list.getAttribute('data-nua-list')
	return change(apiBase, list, `${label} added`, index, () => writeStructure(apiBase, list, 'add-item', { address, index, value }))
}

export function setSectionHidden(apiBase: string, section: PageSection, hidden: boolean): Promise<Outcome> {
	const body = { address: `${section.address}.hidden`, value: hidden }
	return change(apiBase, section.list, hidden ? 'Section hidden' : 'Section shown', section.index, () => writeUpdate(apiBase, section.list, body))
}

/** Write the section's fields as the settings form leaves them. */
export function saveSection(apiBase: string, section: PageSection, value: SectionValue): Promise<Outcome> {
	return change(
		apiBase,
		section.list,
		'Section changed',
		section.index,
		() => writeUpdate(apiBase, section.list, { address: section.address, value }),
	)
}

/** Put the list back as it was before an operation, unless its file changed since. */
export async function undoSectionResult(apiBase: string, result: SectionResult): Promise<Outcome> {
	const res = await fetchWithTimeout(`${apiBase}/field/update`, {
		method: 'POST',
		credentials: 'include',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ address: result.list, value: result.before, baseHash: result.sourceHash }),
	})
	const body: Outcome = await res.json().catch(() => ({ success: false }))
	if (!res.ok || !body.success) return { success: false, error: body.error ?? `Could not undo in ${fieldEntryKey(result.list)}` }
	forgetSectionResult()
	window.location.reload()
	return body
}

function writeUpdate(apiBase: string, list: HTMLElement, body: Record<string, unknown>): Promise<Outcome> {
	return writeStructure(apiBase, list, 'update', body)
}
