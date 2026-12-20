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
import { checkSlugExists, createPage, deletePage, duplicatePage, getLayouts } from './markdown-api.ts'
import { findSeoField, seoFieldValue, withSeoValues } from './seo-fields.ts'
import * as signals from './signals.ts'
import type { ChangePayload } from './types.ts'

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

const MAX_TEXT = 2000

const isText = (value: unknown, max = MAX_TEXT): value is string => typeof value === 'string' && value.length <= max

/** A path on this site (`/news`), not another origin (`//evil.example`, `https:`). */
const isSitePath = (value: unknown): value is string => isText(value, 500) && value.startsWith('/') && !value.startsWith('//')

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
			const { layouts } = await getLayouts(config)
			return { type: 'cms-layouts', ...requestId, layouts }
		}

		case 'cms-check-slug': {
			if (!isText(msg.slug, 300)) return { type: 'cms-slug-checked', ...requestId, slug: '', normalized: '', exists: false }
			const normalized = slugify(msg.slug)
			const { exists } = normalized ? await checkSlugExists(config, normalized) : { exists: false }
			return { type: 'cms-slug-checked', ...requestId, slug: msg.slug, normalized, exists }
		}

		case 'cms-create-page':
		case 'cms-duplicate-page':
		case 'cms-delete-page': {
			const action: PageAction = msg.type === 'cms-create-page' ? 'create' : msg.type === 'cms-duplicate-page' ? 'duplicate' : 'delete'
			const allowed = action === 'delete' ? signals.canDeletePage.value : signals.canCreatePage.value
			if (!allowed) return pageFailure(action, requestId, 'unavailable')
			if (requestInFlight || signals.isSaving.value) return pageFailure(action, requestId, 'busy')
			requestInFlight = true
			try {
				return await runPageOperation(msg, action, requestId)
			} catch (err) {
				return pageFailure(action, requestId, 'failed', err instanceof Error ? err.message : String(err))
			} finally {
				requestInFlight = false
			}
		}

		case 'cms-set-seo': {
			if (!signals.hasSeoEditor.value) return seoFailure(requestId, 'unavailable')
			if (requestInFlight || signals.isSaving.value) return seoFailure(requestId, 'busy')
			requestInFlight = true
			try {
				return await saveSeo(msg.changes, requestId)
			} catch (err) {
				return seoFailure(requestId, 'failed', [err instanceof Error ? err.message : String(err)])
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
		if (msg.layoutPath !== undefined && !isLayoutPath(msg.layoutPath)) return pageFailure(action, requestId, 'invalid', 'unknown layout')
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
		if (!isSitePath(source) || !known) return pageFailure(action, requestId, 'not-found', 'source is not one of the site\'s pages')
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

	const changes: ChangePayload[] = []
	const values = new Map<string, string>()
	for (const change of rawChanges as Array<{ id?: unknown; value?: unknown }>) {
		if (!isText(change?.id, 200) || !isText(change?.value)) return seoFailure(requestId, 'invalid', ['each change needs a string id and value'])
		const field = findSeoField(seo, change.id)
		if (!field?.id) return seoFailure(requestId, 'not-found', [`no SEO tag ${change.id} on this page`])
		// A tag whose value is computed (`<title>{title}</title>` in a layout) has no source text to replace.
		if (!field.sourcePath) return seoFailure(requestId, 'unavailable', [`the SEO tag ${change.id} is computed, not written in a source file`])
		const originalValue = seoFieldValue(field)
		if (change.value === originalValue) continue
		values.set(field.id, change.value)
		changes.push({
			cmsId: field.id,
			newValue: change.value,
			originalValue,
			sourcePath: field.sourcePath ?? '',
			sourceLine: field.sourceLine ?? 0,
			sourceSnippet: field.sourceSnippet ?? '',
		})
	}

	if (changes.length === 0) return { type: 'cms-seo-result', ...requestId, success: true, updated: 0, seo }

	const result = await saveBatchChanges(signals.config.value.apiBase, {
		changes,
		meta: { source: 'host-seo', url: window.location.href },
	})
	const errors = result.errors?.map(e => e.error)
	if (errors?.length) return seoFailure(requestId, 'failed', errors)
	return { type: 'cms-seo-result', ...requestId, success: true, updated: result.updated, seo: withSeoValues(seo, values) }
}
