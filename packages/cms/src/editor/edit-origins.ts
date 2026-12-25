/**
 * What each element of the page was when it was set up for editing: its manifest entry of that render, and
 * the page. A save is built from this and never from the current manifest by ID: the ID may name another
 * element there. The server writes only where the source still is what the origin says.
 */

import { type PageElement, textOfHtml } from './page-update.ts'
import { shownPagePath } from './shown-page.ts'
import type { ChangeOrigin, CmsManifest, ManifestEntry } from './types.ts'

export interface EditOrigin {
	/** Path of the page. */
	page: string
	entry: ManifestEntry
}

export type EditOrigins = ReadonlyMap<string, EditOrigin>

let origins: EditOrigins = new Map()

export function originOf(id: string): EditOrigin | undefined {
	return origins.get(id)
}

export function clearOrigins(): void {
	origins = new Map()
}

/** The origins the page has now, under the IDs its elements have in a new render. */
export function movedOrigins(newId: (id: string) => string | undefined): EditOrigins {
	const moved = new Map<string, EditOrigin>()
	for (const [id, origin] of origins) {
		const next = newId(id)
		if (next !== undefined) moved.set(next, origin)
	}
	return moved
}

/** What a change says of its element, for the server. */
export function changeOrigin({ page, entry }: EditOrigin): ChangeOrigin {
	const { tag, text, variableName, allowStyling } = entry
	return { page, tag, text, variableName, allowStyling }
}

/**
 * Take the origins of the page's elements from a manifest. `before` holds those the elements had until now, by
 * their IDs in this render. One is renewed only by an entry that has the text the server rendered in the
 * element: a manifest of another render would name another place, or a text someone else has changed since.
 */
export function takeOrigins(page: readonly PageElement[], manifest: CmsManifest, before: EditOrigins): void {
	const next = new Map<string, EditOrigin>()
	for (const element of page) {
		const entry = manifest.entries[element.id]
		const old = before.get(element.id)
		const fit = entry ? fitOf(entry, element, page, manifest) : 'other'
		const isRenewed = fit === 'same' || (fit === 'unknown' && !old)
		// Text someone changed since the page was rendered is not what the edit began on: the server finds the rendered one, or refuses.
		const read = entry && fit === 'unknown' ? { ...entry, text: element.content.text } : entry
		const origin = read && isRenewed ? { page: shownPagePath(), entry: read } : old
		// The file hash a marked field is saved against is read anew with the manifest, so an old address must not outlive it.
		if (origin && (isRenewed || !origin.entry.fieldAddress)) next.set(element.id, origin)
	}
	origins = next
}

/**
 * Whether an entry was made for this element: `other` when it has the text or image of another one of the
 * page. `unknown` is a text found nowhere on the page: a script of the page or someone in the source changed it.
 */
function fitOf(entry: ManifestEntry, element: PageElement, page: readonly PageElement[], manifest: CmsManifest): 'same' | 'other' | 'unknown' {
	const { fieldAddress } = entry
	if (fieldAddress) return element.el.getAttribute('data-nua-field') === fieldAddress ? 'same' : 'other'
	if (entry.propAddress !== undefined && element.el.getAttribute('data-nua-prop') !== entry.propAddress) return 'other'
	const text = textOfEntry(entry, manifest)
	const texts = [textOfHtml(text), text].map(withoutSpace)
	const src = entry.imageMetadata?.src
	if (!src && !texts[1]) return 'same'
	const fits = ({ content }: PageElement) => src ? content.src === src : texts.includes(withoutSpace(content.text))
	if (fits(element)) return 'same'
	return page.some(other => other.el.tagName === element.el.tagName && fits(other)) ? 'other' : 'unknown'
}

const withoutSpace = (text: string) => text.replace(/\s+/g, '')

function textOfEntry(entry: ManifestEntry, manifest: CmsManifest, depth = 0): string {
	if (depth > 10) return ''
	return (entry.text ?? '').replace(/\{\{cms:([^}]+)\}\}/g, (_, id: string) => {
		const child = manifest.entries[id]
		return child ? textOfEntry(child, manifest, depth + 1) : ''
	})
}
