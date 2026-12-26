/**
 * Page operations and SEO for a host that draws its own forms (`host-pages`, `host-seo`): the editor
 * does the work through the site's dev server, as its own dialogs do, and answers with the result.
 * The host never names a file: a page is deleted only when it is the one in the frame, a copy is made
 * only of one of the site's pages, and an SEO change only of a tag the page has.
 */
import { slugify } from '../shared.ts'
import type {
	CmsHostFormErrorCode,
	CmsInboundMessage,
	CmsLayoutsMessage,
	CmsPageResultMessage,
	CmsSeoResultMessage,
	CmsSlugCheckedMessage,
	PageSeoData,
} from '../types.ts'
import { saveBatchChanges } from './api.ts'
import { waitForPageReady } from './components/create-page-modal.tsx'
import { checkSlugExistsOrThrow, createPage, deletePage, duplicatePage, getLayoutsOrThrow } from './markdown-api.ts'
import { findSeoField, seoFieldValue, withSeoValues } from './seo-fields.ts'
import { currentVisit } from './shown-page.ts'
import * as signals from './signals.ts'
import type { PendingSeoChange } from './types.ts'

export type HostFormReply = CmsLayoutsMessage | CmsSlugCheckedMessage | CmsPageResultMessage | CmsSeoResultMessage

const HOST_FORM_MESSAGES = new Set([
	'cms-get-layouts',
	'cms-check-slug',
	'cms-create-page',
	'cms-duplicate-page',
	'cms-delete-page',
	'cms-set-seo',
])

/** Whether a message is one of the host-form requests this module answers. */
export function isHostFormMessage(msg: CmsInboundMessage): boolean {
	return HOST_FORM_MESSAGES.has(msg.type)
}

/** A page operation or an SEO save the host started and the editor has not answered yet. */
let requestInFlight = false

/**
 * Whether a page operation or an SEO save from the host runs. The host's `cms-save`, `cms-discard`
 * and mode changes wait for it as for a save, so a save does not write the file being changed.
 */
export const isHostFormRunning = (): boolean => requestInFlight

const MAX_TEXT = 2000

const isText = (value: unknown, max = MAX_TEXT): value is string => typeof value === 'string' && value.length <= max

const hasControlCharacter = (value: string): boolean => [...value].some(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)

/**
 * A path on this site (`/news`), not another origin: not `//evil.example` or `https:`, and not
 * `/\evil.example` either, which a browser reads as `//evil.example`. No spaces or control characters.
 */
function isSitePath(value: unknown): value is string {
	if (!isText(value, 500) || !value.startsWith('/') || value.startsWith('//')) return false
	if (/[\\\s]/.test(value) || hasControlCharacter(value)) return false
	try {
		return new URL(value, window.location.origin).origin === window.location.origin
	} catch {
		return false
	}
}

const withoutTrailingSlash = (path: string): string => path.length > 1 ? path.replace(/\/+$/, '') : path

/**
 * Whether the frame still shows the page a host's form was opened for. The frame can move on between
 * the user's confirmation and the request (a link, a redirect), and the host may hear of it too late.
 */
const isFramePage = (pathname: string): boolean => withoutTrailingSlash(pathname) === withoutTrailingSlash(window.location.pathname)

const messageOf = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** An editor dialog or panel may hold unsaved input for this page, or a save runs: a host's write waits. */
const editorIsBusy = (): boolean => requestInFlight || signals.isSaving.value || signals.isEditorOverlayOpen.value

/** `src/layouts/<name>.astro`, as `cms-layouts` lists them. */
const isLayoutPath = (value: unknown): value is string => isText(value, 300) && /^src\/layouts\/[\w./-]+\.astro$/.test(value) && !value.includes('..')

const requestIdOf = (msg: { requestId?: unknown }): { requestId?: string } =>
	typeof msg.requestId === 'string' && msg.requestId.length <= 200 ? { requestId: msg.requestId } : {}

/** Tell the server's English reasons apart, so a host can word them itself. */
function codeOf(error: string | undefined): CmsHostFormErrorCode {
	if (!error) return 'failed'
	if (/already exists/i.test(error)) return 'exists'
	if (/not found/i.test(error)) return 'not-found'
	if (/valid slug/i.test(error)) return 'invalid'
	return 'failed'
}

type PageAction = CmsPageResultMessage['action']

const pageFailure = (action: PageAction, requestId: { requestId?: string }, code: CmsHostFormErrorCode, error?: string): CmsPageResultMessage => ({
	type: 'cms-page-result',
	action,
	...requestId,
	success: false,
	code,
	...(error ? { error } : {}),
})

const seoFailure = (requestId: { requestId?: string }, code: CmsHostFormErrorCode, errors?: string[]): CmsSeoResultMessage => ({
	type: 'cms-seo-result',
	...requestId,
	success: false,
	updated: 0,
	code,
	...(errors?.length ? { errors } : {}),
})

/** Answer one host-form request. Returns null for a message this module does not handle. */
export async function handleHostFormMessage(msg: CmsInboundMessage): Promise<HostFormReply | null> {
	const config = signals.config.value
	const requestId = requestIdOf(msg as { requestId?: unknown })

	switch (msg.type) {
		case 'cms-get-layouts': {
			try {
				const { layouts } = await getLayoutsOrThrow(config)
				return { type: 'cms-layouts', ...requestId, layouts }
			} catch (err) {
				return { type: 'cms-layouts', ...requestId, layouts: [], code: 'failed', error: messageOf(err) }
			}
		}

		case 'cms-check-slug': {
			if (!isText(msg.slug, 300)) return { type: 'cms-slug-checked', ...requestId, slug: '', normalized: '', exists: false }
			const normalized = slugify(msg.slug)
			if (!normalized) return { type: 'cms-slug-checked', ...requestId, slug: msg.slug, normalized, exists: false }
			try {
				const { exists } = await checkSlugExistsOrThrow(config, normalized)
				return { type: 'cms-slug-checked', ...requestId, slug: msg.slug, normalized, exists }
			} catch (err) {
				// Not "free": the host must not offer an address the server could not check.
				return { type: 'cms-slug-checked', ...requestId, slug: msg.slug, normalized, exists: false, code: 'failed', error: messageOf(err) }
			}
		}

		case 'cms-create-page':
		case 'cms-duplicate-page':
		case 'cms-delete-page': {
			const action: PageAction = msg.type === 'cms-create-page' ? 'create' : msg.type === 'cms-duplicate-page' ? 'duplicate' : 'delete'
			const allowed = action === 'delete' ? signals.canDeletePage.value : signals.canCreatePage.value
			if (!allowed) return pageFailure(action, requestId, 'unavailable')
			if (editorIsBusy()) return pageFailure(action, requestId, 'busy')
			requestInFlight = true
			try {
				return await runPageOperation(msg, action, requestId)
			} catch (err) {
				return pageFailure(action, requestId, 'failed', messageOf(err))
			} finally {
				requestInFlight = false
			}
		}

		case 'cms-set-seo': {
			if (!signals.hasSeoEditor.value) return seoFailure(requestId, 'unavailable')
			// An SEO change pending from the editor's dialog still holds the old value as its original:
			// writing under it would leave that change and its undo step pointing at text that is gone.
			if (editorIsBusy() || signals.hasDirtySeoChanges.value) return seoFailure(requestId, 'busy')
			if (!isText(msg.pathname, 500)) return seoFailure(requestId, 'invalid', ['pathname is required'])
			if (!isFramePage(msg.pathname)) return seoFailure(requestId, 'page-changed', [`the frame is no longer on ${msg.pathname}`])
			requestInFlight = true
			try {
				return await saveSeo(msg.changes, requestId)
			} catch (err) {
				return seoFailure(requestId, 'failed', [messageOf(err)])
			} finally {
				requestInFlight = false
			}
		}

		default:
			return null
	}
}

async function runPageOperation(msg: CmsInboundMessage, action: PageAction, requestId: { requestId?: string }): Promise<CmsPageResultMessage> {
	const config = signals.config.value

	if (msg.type === 'cms-create-page') {
		if (!isText(msg.title, 300) || !msg.title.trim()) return pageFailure(action, requestId, 'invalid', 'title is required')
		if (msg.slug !== undefined && !isText(msg.slug, 300)) return pageFailure(action, requestId, 'invalid', 'slug must be a string')
		// `null` is an explicit "no layout"; a path must be one the site lists.
		if (msg.layoutPath !== undefined && msg.layoutPath !== null) {
			if (!isLayoutPath(msg.layoutPath)) return pageFailure(action, requestId, 'invalid', 'unknown layout')
			// A missing layout would make a page that fails to render, and a 500 counts as ready below.
			const { layouts } = await getLayoutsOrThrow(config)
			if (!layouts.some(layout => layout.path === msg.layoutPath)) return pageFailure(action, requestId, 'invalid', 'unknown layout')
		}
		const result = await createPage(config, { title: msg.title.trim(), slug: msg.slug?.trim() ?? '', layoutPath: msg.layoutPath })
		if (!result.success || !result.url) return pageFailure(action, requestId, codeOf(result.error), result.error)
		// As the New Page dialog: answer once the new page responds, so the host does not land on a 404.
		await waitForPageReady(result.url)
		return { type: 'cms-page-result', action, ...requestId, success: true, url: result.url }
	}

	if (msg.type === 'cms-duplicate-page') {
		if (!isText(msg.slug, 300) || !msg.slug.trim()) return pageFailure(action, requestId, 'invalid', 'slug is required')
		if (msg.title !== undefined && !isText(msg.title, 300)) return pageFailure(action, requestId, 'invalid', 'title must be a string')
		const source = msg.source ?? window.location.pathname
		const known = source === window.location.pathname || (signals.manifest.value.pages ?? []).some(page => page.pathname === source)
		if (!isSitePath(source) || !known) return pageFailure(action, requestId, 'not-found', "source is not one of the site's pages")
		const result = await duplicatePage(config, {
			sourcePagePath: source,
			slug: msg.slug.trim(),
			title: msg.title?.trim() || undefined,
			createRedirect: msg.createRedirect === true,
		})
		if (!result.success || !result.url) return pageFailure(action, requestId, codeOf(result.error), result.error)
		await waitForPageReady(result.url)
		return { type: 'cms-page-result', action, ...requestId, success: true, url: result.url }
	}

	if (msg.type === 'cms-delete-page') {
		if (!isText(msg.pathname, 500)) return pageFailure(action, requestId, 'invalid', 'pathname is required')
		if (!isFramePage(msg.pathname)) return pageFailure(action, requestId, 'page-changed', `the frame is no longer on ${msg.pathname}`)
		if (msg.redirectTo !== undefined && !isSitePath(msg.redirectTo)) {
			return pageFailure(action, requestId, 'invalid', 'redirectTo must be a path on this site')
		}
		// Always the page in the frame: the host cannot name another file.
		const result = await deletePage(config, {
			pagePath: window.location.pathname,
			createRedirect: msg.redirectTo !== undefined,
			redirectTo: msg.redirectTo,
		})
		if (!result.success) return pageFailure(action, requestId, codeOf(result.error), result.error)
		return { type: 'cms-page-result', action, ...requestId, success: true, url: msg.redirectTo ?? '/' }
	}

	return pageFailure(action, requestId, 'invalid')
}

async function saveSeo(rawChanges: unknown, requestId: { requestId?: string }): Promise<CmsSeoResultMessage> {
	const seo = (signals.manifest.value as { seo?: PageSeoData }).seo
	if (!seo) return seoFailure(requestId, 'unavailable')
	if (!Array.isArray(rawChanges) || rawChanges.length === 0 || rawChanges.length > 50) {
		return seoFailure(requestId, 'invalid', ['changes must be a non-empty list'])
	}

	const changes: PendingSeoChange[] = []
	// None is unsaved here, but the manifest may not have the values saved last.
	const values = new Map([...signals.pendingSeoChanges.value].map(([id, change]) => [id, change.originalValue]))
	for (const change of rawChanges as Array<{ id?: unknown; value?: unknown }>) {
		if (!isText(change?.id, 200) || !isText(change?.value)) return seoFailure(requestId, 'invalid', ['each change needs a string id and value'])
		const field = findSeoField(seo, change.id)
		if (!field?.id) return seoFailure(requestId, 'not-found', [`no SEO tag ${change.id} on this page`])
		// A tag whose value is computed (`<title>{title}</title>` in a layout) has no source text to replace.
		if (!field.sourcePath) return seoFailure(requestId, 'unavailable', [`the SEO tag ${change.id} is computed, not written in a source file`])
		const originalValue = values.get(field.id) ?? seoFieldValue(field)
		if (change.value === originalValue) continue
		values.set(field.id, change.value)
		changes.push({ id: field.id, originalValue, newValue: change.value, isDirty: false })
	}

	if (changes.length === 0) return { type: 'cms-seo-result', ...requestId, success: true, updated: 0, seo: withSeoValues(seo, values) }

	const visit = currentVisit()
	const meta = { source: 'host-seo', url: window.location.href }
	const result = await saveBatchChanges(signals.config.value.apiBase, { changes: await signals.placeSeoChanges(changes), meta })
	const errors = result.errors?.map(e => e.error)
	if (errors?.length) return seoFailure(requestId, 'failed', errors)
	// On another page by now, the IDs name its tags.
	if (visit === currentVisit()) {
		for (const change of changes) signals.setPendingSeoChange(change.id, { ...change, originalValue: change.newValue, savedOver: change.originalValue })
	}
	return { type: 'cms-seo-result', ...requestId, success: true, updated: result.updated, seo: withSeoValues(seo, values) }
}
