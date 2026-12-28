import { type CollectionNavSection, resolveCollectionNav } from '@nuasite/cms-types'
import { declaredField } from '../handlers/field-ops.ts'
import type { MediaUploadContext } from '../types.ts'
import type { CmsManifest, CollectionDefinition, ComponentDefinition, ComponentInstance, FieldDefinition, ManifestEntry } from './types.ts'

type GetManifestEntry = (manifest: CmsManifest, id: string) => ManifestEntry | undefined
export const getManifestEntry: GetManifestEntry = (manifest, id) => manifest.entries[id]

type HasManifestEntry = (manifest: CmsManifest, id: string) => boolean
export const hasManifestEntry: HasManifestEntry = (manifest, id) => id in manifest.entries

type GetComponentInstances = (manifest: CmsManifest) => Record<string, ComponentInstance>
export const getComponentInstances: GetComponentInstances = manifest => manifest.components ?? {}

type GetComponentInstance = (manifest: CmsManifest, id: string) => ComponentInstance | undefined
export const getComponentInstance: GetComponentInstance = (manifest, id) => manifest.components?.[id]

type GetComponentDefinitions = (manifest: CmsManifest) => Record<string, ComponentDefinition>
export const getComponentDefinitions: GetComponentDefinitions = manifest => manifest.componentDefinitions ?? {}

type GetComponentDefinition = (manifest: CmsManifest, name: string) => ComponentDefinition | undefined
export const getComponentDefinition: GetComponentDefinition = (manifest, name) => getComponentDefinitions(manifest)[name]

/** Whether the block editor has anything to offer for a component: a property to see, or a certain place to add or remove at. */
export function offersBlockEditor(manifest: CmsManifest, componentId: string): boolean {
	const instance = getComponentInstance(manifest, componentId)
	const definition = instance && getComponentDefinition(manifest, instance.componentName)
	return !!definition && (definition.props.length > 0 || instance.placement !== undefined)
}

type GetManifestEntryCount = (manifest: CmsManifest) => number
export const getManifestEntryCount: GetManifestEntryCount = (manifest: CmsManifest) => Object.keys(manifest.entries).length

type GetAvailableComponentNames = (manifest: CmsManifest) => string[]
export const getAvailableComponentNames: GetAvailableComponentNames = manifest => Object.keys(getComponentDefinitions(manifest))

export function getCollectionField(
	manifest: CmsManifest,
	collectionName: string | undefined,
	fieldName: string | undefined,
): FieldDefinition | undefined {
	if (!collectionName || !fieldName) return undefined
	return manifest.collectionDefinitions?.[collectionName]?.fields.find(f => f.name === fieldName)
}

/**
 * The declared type of the field an element marked with `data-nua-field` shows, from the scanned
 * schema: the item type for an item of a list (`tags.0`). `undefined` for an unmarked element or
 * a path the schema does not declare.
 */
export function getMarkedFieldType(manifest: CmsManifest, entry: ManifestEntry | undefined): string | undefined {
	if (!entry?.fieldAddress || !entry.collectionName || entry.fieldPath === undefined) return undefined
	const fields = manifest.collectionDefinitions?.[entry.collectionName]?.fields
	const list = entry.fieldAddress.slice(0, entry.fieldAddress.indexOf('#') + 1)
	// Which type a section is stands on the element the page renders it in.
	const sectionType = (itemPath: string) =>
		document.querySelector(`[data-nua-item="${CSS.escape(list + itemPath)}"]`)?.getAttribute('data-nua-section')
	const declared = fields ? declaredField(fields, entry.fieldPath, sectionType) : null
	if (!declared) return undefined
	return declared.item ? declared.field.itemType : declared.field.type
}

/**
 * The manifest's collections as a collection browser lists them — hidden ones left out,
 * ordered, nested and sectioned by the rule every browser shares (`resolveCollectionNav`).
 *
 * `locale` is the project's language (`CmsConfig.locale`), never the page's: on a bilingual
 * site `<html lang>` changes as the editor moves between pages, and the list may not reorder
 * with it.
 */
export function getCollectionNav(collectionDefinitions: Record<string, CollectionDefinition>, locale: string | undefined): CollectionNavSection[] {
	return resolveCollectionNav(Object.values(collectionDefinitions), { locale })
}

/**
 * The same arrangement as one flat list, for the places that list collections without
 * section headings (the toolbar menu, the "New Page" picker). `nested` marks a collection
 * listed under its parent; a `group` still decides where its collections sit.
 */
export function getCollectionNavList(
	collectionDefinitions: Record<string, CollectionDefinition>,
	locale: string | undefined,
): Array<{ collection: CollectionDefinition; nested: boolean }> {
	return getCollectionNav(collectionDefinitions, locale).flatMap(section =>
		section.items.flatMap(({ collection, children }) => [
			{ collection, nested: false },
			...children.map(child => ({ collection: child, nested: true })),
		])
	)
}

/**
 * Build the upload context that routes a media upload to an Astro `image()`
 * field's entry-relative location. Returns undefined when the field isn't
 * astroImage or any piece of the (collection, slug, field) triple is missing.
 */
export function buildAstroUploadContext(
	field: FieldDefinition | undefined,
	collection: string | undefined,
	slug: string | undefined,
): MediaUploadContext | undefined {
	if (!field?.astroImage || !collection || !slug) return undefined
	return { collection, entry: slug, field: field.name }
}

/** Look up the upload context for a CMS-marked element via its manifest entry. */
export function getAstroUploadContextForCmsId(
	manifest: CmsManifest,
	cmsId: string | null,
): MediaUploadContext | undefined {
	if (!cmsId) return undefined
	const entry = getManifestEntry(manifest, cmsId)
	if (!entry) return undefined
	const field = getCollectionField(manifest, entry.collectionName, entry.collectionFieldName)
	return buildAstroUploadContext(field, entry.collectionName, entry.collectionSlug)
}

export function getCollectionEntryOptions(manifest: CmsManifest, collectionName?: string): Array<{ value: string; label: string }> {
	if (!collectionName) return []
	const def = manifest.collectionDefinitions?.[collectionName]
	if (!def?.entries) return []
	return def.entries.map(e => ({
		value: e.slug,
		label: e.title ?? e.slug,
	}))
}
