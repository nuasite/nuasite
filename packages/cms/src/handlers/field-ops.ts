/**
 * Edits addressed by a field address (`<collection>/<id>#<path>`), what an element marked with
 * `data-nua-field`, `data-nua-list` or `data-nua-item` carries. The address names the entry, so
 * the file comes from the collection scan and nothing is looked up by matching text: an address
 * the scan does not know, or a path its fields do not declare, is refused, never written as a
 * stray key.
 */

import type { CmsCore } from '@nuasite/cms-core'
import { type CollectionDefinition, type FieldDefinition, parseFieldAddress } from '@nuasite/cms-types'

type Segment = string | number

/** What a field route answers: the JSON body and its status. */
export interface FieldResponse {
	status: number
	body: { success: boolean; error?: string; value?: unknown; sourceHash?: string }
}

export interface FieldWriteBody {
	/** The value's address; for `add-item` the list's, for `remove-item` and `move-item` the item's. */
	address: string
	/** The new value (`update`), or the item to add (`add-item`). */
	value?: unknown
	/** Where `add-item` inserts (the end of the list when absent), or where `move-item` puts the item. */
	index?: number
	/** The entry file's hash the edit was made against: a file that changed since is not written. */
	baseHash?: string
	/**
	 * The locale the page showed this value from, when the requested locale lacked it
	 * (`data-nua-fallback`). A list on the way to the value that the locale does not hold is
	 * then first copied whole from that locale, so editing one item keeps the others.
	 */
	fallbackFrom?: string
}

export type FieldWriteOperation = 'update' | 'add-item' | 'remove-item' | 'move-item'

const fail = (status: number, error: string): FieldResponse => ({ status, body: { success: false, error } })

function segmentsOf(path: string): Segment[] {
	return path.split('.').map(segment => /^\d+$/.test(segment) ? Number(segment) : segment)
}

/** What every section holds beside its type's own fields: whether an editor has hidden it. */
const SECTION_HIDDEN: FieldDefinition = { name: 'hidden', type: 'boolean', required: false }

/** The section type of an `n.sections` item that names it, when the site still declares it. */
function sectionTypeOf(field: FieldDefinition, type: unknown) {
	return field.sections?.find(section => section.type === type)
}

/**
 * The field a path names, and whether it names an item of that (array) field; `null` when the fields do not declare it.
 * The fields of a section depend on its type, which `typeAt` gives for the path of the section (`sections.0`).
 */
export function declaredField(
	fields: FieldDefinition[],
	path: string,
	typeAt?: (itemPath: string) => unknown,
): { field: FieldDefinition; item: boolean } | null {
	let node: { field: FieldDefinition; item: boolean } | null = null
	let scope: FieldDefinition[] | null = fields
	for (const [position, segment] of segmentsOf(path).entries()) {
		if (typeof segment === 'number') {
			if (!node || node.item || node.field.type !== 'array') return null
			node = { field: node.field, item: true }
			if (node.field.sections) {
				const type = typeAt?.(path.split('.').slice(0, position + 1).join('.'))
				scope = [...(sectionTypeOf(node.field, type)?.fields ?? []), SECTION_HIDDEN]
			} else {
				scope = node.field.itemType === 'object' ? (node.field.fields ?? []) : null
			}
		} else {
			const found: FieldDefinition | undefined = scope?.find(field => field.name === segment)
			if (!found) return null
			node = { field: found, item: false }
			scope = found.type === 'object' ? (found.fields ?? []) : null
		}
	}
	return node
}

const isContainer = (value: unknown): value is Record<string | number, unknown> => typeof value === 'object' && value !== null

function valueAt(data: unknown, segments: Segment[]): unknown {
	let current = data
	for (const segment of segments) {
		if (!isContainer(current)) return undefined
		current = current[segment]
	}
	return current
}

/**
 * The container `segments` name inside `data`, made on the way where missing. A missing list of
 * a translated value is copied from the fallback locale's same list when there is one.
 */
function containerAt(
	data: Record<string, unknown>,
	segments: Segment[],
	fallbackFrom: string | undefined,
): Record<string | number, unknown> | string {
	let current: Record<string | number, unknown> = data
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i]!
		// A list item on the way must exist: an edit never makes a list longer by writing past its end.
		if (Array.isArray(current) && (typeof segment !== 'number' || segment >= current.length)) {
			return `No item ${segment} in ${segments.slice(0, i).join('.')}`
		}
		let next = current[segment]
		if (!isContainer(next)) {
			if (next !== undefined && next !== null) return `${segments.slice(0, i + 1).join('.')} is not an object or a list`
			const wantsList = typeof segments[i + 1] === 'number'
			const fallback = wantsList ? fallbackValue(data, segments.slice(0, i + 1), fallbackFrom) : undefined
			next = Array.isArray(fallback) ? structuredClone(fallback) : wantsList ? [] : {}
			current[segment] = next
		}
		current = next as Record<string | number, unknown>
	}
	return current
}

/** The same path under the fallback locale's translations, when `prefix` lies under the requested locale's. */
function fallbackValue(data: unknown, prefix: Segment[], fallbackFrom: string | undefined): unknown {
	if (fallbackFrom === undefined || prefix[0] !== 'translations' || prefix.length < 3) return undefined
	return valueAt(data, ['translations', fallbackFrom, ...prefix.slice(2)])
}

/** The scanned collection of that name; only the scan's own keys count, never `constructor` and the like. */
export function scannedCollection(definitions: Record<string, CollectionDefinition> | undefined, name: string): CollectionDefinition | undefined {
	return definitions && Object.hasOwn(definitions, name) ? definitions[name] : undefined
}

/** The body of a field write, or why it is refused: an address always, a value for `update` and `add-item`, an index for `move-item`. */
function checkedBody(operation: FieldWriteOperation, body: unknown): FieldWriteBody | FieldResponse {
	if (!isContainer(body) || Array.isArray(body) || typeof body.address !== 'string') return fail(400, 'address is required')
	if ((operation === 'update' || operation === 'add-item') && !('value' in body)) return fail(400, 'value is required')
	if (operation === 'move-item' && !Number.isInteger(body.index)) return fail(400, 'index is required')
	if (body.baseHash !== undefined && typeof body.baseHash !== 'string') return fail(400, 'baseHash must be a string')
	if (body.fallbackFrom !== undefined && typeof body.fallbackFrom !== 'string') return fail(400, 'fallbackFrom must be a string')
	return body as unknown as FieldWriteBody
}

/** Why a value may not be written as a section or as the whole list of them; `null` when it may, or when the field holds no sections. */
function refusedSection(field: FieldDefinition, asItem: boolean, value: unknown, current: unknown): string | null {
	if (!field.sections) return null
	const named = (section: unknown): section is { type: string } =>
		isContainer(section) && !Array.isArray(section) && typeof section.type === 'string'
	// The whole list is written to take an operation back, so it may bring back a section of a type since removed from the code.
	if (!asItem) return Array.isArray(value) && value.every(named) ? null : `${field.name} is a list of sections, each with a type`
	if (!named(value)) return 'A section needs a type'
	if (sectionTypeOf(field, value.type) || (isContainer(current) && current.type === value.type)) return null
	return `The site has no section type "${value.type}"`
}

/** The entry an address names, as the scan knows it. */
function resolve(address: string, definitions: Record<string, CollectionDefinition>) {
	const parsed = parseFieldAddress(address)
	if (!parsed) return fail(400, `Not a field address: ${address}`)
	const definition = scannedCollection(definitions, parsed.collection)
	if (!definition) return fail(404, `No collection "${parsed.collection}" in the scan`)
	if (!definition.entries?.some(entry => entry.slug === parsed.id)) return fail(404, `No entry "${parsed.id}" in collection "${parsed.collection}"`)
	return { ...parsed, fields: definition.fields, segments: segmentsOf(parsed.path) }
}

/** The declared field a resolved address names in the entry it holds, or why there is none. */
function declaredIn(target: { collection: string; path: string; fields: FieldDefinition[] }, data: unknown) {
	const declared = declaredField(target.fields, target.path, itemPath => valueAt(data, [...segmentsOf(itemPath), 'type']))
	return declared ?? fail(400, `Collection "${target.collection}" declares no field "${target.path}"`)
}

/** The value at an address and the hash of its entry's file, for an edit to send back as `baseHash`. */
export async function readField(address: string, core: CmsCore, definitions: Record<string, CollectionDefinition>): Promise<FieldResponse> {
	const target = resolve(address, definitions)
	if ('status' in target) return target
	const entry = await core.getEntry(target.collection, target.id)
	if (!entry) return fail(404, `Entry file not found: ${target.collection}/${target.id}`)
	const declared = declaredIn(target, entry.frontmatter)
	if ('status' in declared) return declared
	return { status: 200, body: { success: true, value: valueAt(entry.frontmatter, target.segments), sourceHash: entry.sourceHash } }
}

/** Write one field edit: the whole top-level value it lies in goes to `updateEntry`, so the rest of the entry is left as it is. */
export async function writeField(
	operation: FieldWriteOperation,
	request: unknown,
	core: CmsCore,
	definitions: Record<string, CollectionDefinition>,
): Promise<FieldResponse> {
	const body = checkedBody(operation, request)
	if ('status' in body) return body
	const target = resolve(body.address, definitions)
	if ('status' in target) return target

	const entry = await core.getEntry(target.collection, target.id)
	if (!entry) return fail(404, `Entry file not found: ${target.collection}/${target.id}`)
	const declared = declaredIn(target, entry.frontmatter)
	if ('status' in declared) return declared
	const { field, item } = declared
	if (operation === 'add-item' && (item || field.type !== 'array')) return fail(400, `${body.address} is not a list`)
	if ((operation === 'remove-item' || operation === 'move-item') && !item) return fail(400, `${body.address} is not a list item`)
	if (body.baseHash !== undefined && body.baseHash !== entry.sourceHash) {
		return fail(409, `${target.collection}/${target.id} changed since it was loaded; reload and edit again`)
	}

	const data = structuredClone(entry.frontmatter)
	const { segments } = target
	const top = segments[0]
	if (typeof top !== 'string') return fail(400, `Not a field address: ${body.address}`)
	if (operation === 'add-item' || operation === 'update') {
		const refused = refusedSection(field, item || operation === 'add-item', body.value, operation === 'update' ? valueAt(data, segments) : undefined)
		if (refused !== null) return fail(400, refused)
	}

	if (operation === 'add-item') {
		const list = containerAt(data, segments, body.fallbackFrom)
		if (typeof list === 'string') return fail(400, list)
		if (!Array.isArray(list)) return fail(400, `${target.path} is not a list`)
		const index = body.index === undefined ? list.length : body.index
		if (!Number.isInteger(index) || index < 0 || index > list.length) return fail(400, `No position ${index} in ${target.path}`)
		list.splice(index, 0, body.value)
	} else {
		const last = segments[segments.length - 1]!
		const parent = containerAt(data, segments.slice(0, -1), body.fallbackFrom)
		if (typeof parent === 'string') return fail(400, parent)
		if (typeof last === 'number') {
			if (!Array.isArray(parent) || last >= parent.length) return fail(400, `No item ${last} in ${segments.slice(0, -1).join('.')}`)
			if (operation === 'remove-item') parent.splice(last, 1)
			else if (operation === 'move-item') {
				const to = body.index!
				if (to < 0 || to >= parent.length) return fail(400, `No position ${to} in ${segments.slice(0, -1).join('.')}`)
				parent.splice(to, 0, ...parent.splice(last, 1))
			} else parent[last] = body.value
		} else if (field === SECTION_HIDDEN && body.value !== true) {
			// A shown section says nothing about it, so hiding and showing again leaves the file as it was.
			delete parent[last]
		} else {
			parent[last] = body.value
		}
	}

	// Sections take their comments along when they move; any other list is written as it always was.
	const keepListItems = target.fields.some(declaredAtTop => declaredAtTop.name === top && declaredAtTop.sections !== undefined)
	const result = await core.updateEntry({ collection: target.collection, slug: target.id, frontmatter: { [top]: data[top] }, keepListItems })
	if (!result.success) return fail(400, result.error ?? 'The entry was not written')
	const written = await core.getEntry(target.collection, target.id)
	return { status: 200, body: { success: true, sourceHash: written?.sourceHash } }
}
