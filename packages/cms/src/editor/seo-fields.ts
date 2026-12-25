import type { PageSeoData, SeoSourceInfo } from '../types.ts'
import type { ChangePayload, PendingSeoChange, SeoEditSource } from './types.ts'

/** An editable SEO tag: its source location and its value (`content`, or `href` for links). */
export type SeoField = SeoSourceInfo & { content?: string; href?: string }

/** Every SEO tag of a page that the editor can change, in the SEO editor's order. */
export function seoFields(seo: PageSeoData): SeoField[] {
	return [
		seo.title,
		seo.description,
		seo.keywords,
		seo.canonical,
		seo.themeColor,
		seo.robots,
		...(seo.openGraph ? Object.values(seo.openGraph) : []),
		...(seo.twitterCard ? Object.values(seo.twitterCard) : []),
		...(seo.favicons ?? []),
	].filter((field): field is SeoField => !!field)
}

/** The tag with this `id`, which the SEO editor and a host's `cms-set-seo` name it by. */
export function findSeoField(seo: PageSeoData | undefined, id: string): SeoField | undefined {
	if (!seo || !id) return undefined
	return seoFields(seo).find(field => field.id === id)
}

/**
 * Where the tag is written, to keep with an edit made over `originalValue`. Unknown while `seo` has another value
 * there: after a save it still names the place of the value that the save has replaced. Whitespace around the
 * value does not count, as the manifest trims the title.
 */
export function seoEditSource(seo: PageSeoData | undefined, id: string, originalValue: string): SeoEditSource | undefined {
	const field = findSeoField(seo, id)
	if (!field?.sourcePath) return undefined
	const value = seoFieldValue(field)
	if (value.trim() !== originalValue.trim()) return undefined
	return { sourcePath: field.sourcePath, sourceLine: field.sourceLine ?? 0, sourceSnippet: field.sourceSnippet ?? '', value }
}

/**
 * The change as the server takes it. One whose source was not known when the edit began, or that was made over a
 * value a save has just written, goes to where `seo` has that very value. Without one it names no file, which the
 * server refuses.
 */
export function seoChangePayload({ id, newValue, originalValue, source: known }: PendingSeoChange, seo?: PageSeoData): ChangePayload {
	const source = known ?? seoEditSource(seo, id, originalValue)
	return {
		cmsId: id,
		newValue,
		originalValue: source?.value ?? originalValue,
		sourcePath: source?.sourcePath ?? '',
		sourceLine: source?.sourceLine ?? 0,
		sourceSnippet: source?.sourceSnippet ?? '',
	}
}

/** The tag's current value:a meta tag's `content`, a link's `href`. */
export function seoFieldValue(field: SeoField): string {
	return field.content ?? field.href ?? ''
}

/** A copy of `seo` with the given values (by tag `id`) in place of the current ones. */
export function withSeoValues(seo: PageSeoData, values: ReadonlyMap<string, string>): PageSeoData {
	const copy = structuredClone(seo)
	for (const field of seoFields(copy)) {
		const value = field.id === undefined ? undefined : values.get(field.id)
		if (value === undefined) continue
		if (field.content !== undefined) field.content = value
		else field.href = value
	}
	return copy
}
