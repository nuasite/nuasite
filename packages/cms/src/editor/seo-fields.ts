import type { PageSeoData, SeoSourceInfo } from '../types.ts'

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

/** The tag's current value: a meta tag's `content`, a link's `href`. */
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
