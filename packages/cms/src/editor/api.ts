import { PAGE_REVISION_META } from '../page-revision.ts'
import { API } from './constants.ts'
import { fetchWithTimeout } from './fetch.ts'
import { shownPagePath } from './shown-page.ts'
import { setAvailableTextStyles } from './text-styling.ts'
import type {
	CmsManifest,
	ComponentInsertOperation,
	SaveBatchRequest,
	SaveBatchResponse,
	UpdateMarkdownPageRequest,
	UpdateMarkdownPageResponse,
} from './types.ts'

/**
 * Response from fetching markdown content
 */
export interface GetMarkdownContentResponse {
	content: string
	frontmatter: Record<string, unknown>
	filePath: string
}

/**
 * Get the manifest URL for the current page
 * For example: /about -> /about.json
 *              / -> /index.json
 *              /blog/post -> /blog/post.json
 */
export function getPageManifestUrl(pathname: string): string {
	// Normalize path: remove trailing slash, default to 'index' for root
	let path = pathname
	if (path.length > 1 && path.endsWith('/')) {
		path = path.slice(0, -1)
	}
	if (path === '/' || path === '') {
		return '/index.json'
	}
	// Remove leading slash for the manifest path
	const cleanPath = path.replace(/^\//, '')
	return `/${cleanPath}.json`
}

/**
 * Fetch manifest by combining page-specific and global manifests:
 * 1. Per-page manifest (/{page}.json) - contains entries, components for this page
 * 2. Global manifest (/cms-manifest.json) - contains componentDefinitions, availableColors
 */
export async function fetchManifest(locateEntryId?: string, requirePage = false): Promise<CmsManifest> {
	const pageManifestUrl = getPageManifestUrl(shownPagePath())
	const globalManifestUrl = '/cms-manifest.json'

	// Fetch both manifests in parallel with cache-busting to bypass CDN/edge caches
	const cacheBuster = `_t=${Date.now()}`
	const pageParams = new URLSearchParams(cacheBuster)
	// `locate` asks the server to search the project for that entry's source first (see EditorService.pageManifest)
	if (locateEntryId !== undefined) pageParams.set('locate', locateEntryId)
	// Tells the host which render of this path the page is, so it can refuse another render's manifest
	const pageRevision = document.querySelector(`meta[name="${PAGE_REVISION_META}"]`)?.getAttribute('content')
	if (pageRevision) pageParams.set('revision', pageRevision)
	const [pageResult, globalResult] = await Promise.allSettled([
		fetchWithTimeout(`${pageManifestUrl}?${pageParams}`, { cache: 'no-store' }).then(res => res.ok ? res.json() : null),
		fetchWithTimeout(`${globalManifestUrl}?${cacheBuster}`, { cache: 'no-store' }).then(res => res.ok ? res.json() : null),
	])

	const pageManifest = pageResult.status === 'fulfilled' ? pageResult.value : null
	const globalManifest = globalResult.status === 'fulfilled' ? globalResult.value : null

	// Need at least one manifest to work with
	if (!pageManifest && !globalManifest) {
		throw new Error('Failed to load manifest from all sources')
	}
	if (requirePage && !pageManifest) throw new Error('Failed to load the manifest of the page')

	// Get text styles from global manifest
	const availableTextStyles = globalManifest?.availableTextStyles ?? pageManifest?.availableTextStyles

	// Set text styles for inline style resolution
	setAvailableTextStyles(availableTextStyles)

	// Handle collection (singular) from page manifest - convert to collections format
	let collections = pageManifest?.collections ?? {}
	if (pageManifest?.collection) {
		const entry = pageManifest.collection
		const key = `${entry.collectionName}/${entry.collectionSlug}`
		collections = { ...collections, [key]: entry }
	}

	// Merge manifests: page-specific data + global settings
	return {
		entries: pageManifest?.entries ?? {},
		components: pageManifest?.components ?? {},
		componentDefinitions: globalManifest?.componentDefinitions ?? pageManifest?.componentDefinitions ?? {},
		collectionDefinitions: globalManifest?.collectionDefinitions ?? {},
		collections,
		availableColors: globalManifest?.availableColors ?? pageManifest?.availableColors,
		availableTextStyles,
		pages: globalManifest?.pages ?? pageManifest?.pages,
		metadata: pageManifest?.metadata,
		// SEO data from page-specific manifest
		seo: pageManifest?.seo,
		// MDX component allowlist from global manifest
		mdxComponents: globalManifest?.mdxComponents,
	} as CmsManifest
}

/** Like `fetchManifest`, for a page being edited: without the page's own manifest it fails instead of listing no entries. */
export async function fetchPageManifest(locateEntryId?: string): Promise<CmsManifest> {
	return fetchManifest(locateEntryId, true)
}

export async function saveBatchChanges(
	apiBase: string,
	request: SaveBatchRequest,
): Promise<SaveBatchResponse> {
	const res = await fetchWithTimeout(`${apiBase}/update`, {
		method: 'POST',
		credentials: 'include',
		headers: {
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(request),
	})

	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Save failed (${res.status}): ${text || res.statusText}`)
	}

	return res.json().catch(() => ({ updated: 0 }))
}

/** An edit of an element marked with a field address, written through the field route instead of a source snippet. */
export interface FieldEdit {
	cmsId: string
	address: string
	value: unknown
	/** The locale the page showed the value from (`data-nua-field`'s or its list's `data-nua-fallback`). */
	fallbackFrom?: string
}

/** The entry an address names, `<collection>/<id>`: what a file hash belongs to. */
export function fieldEntryKey(address: string): string {
	return address.slice(0, address.indexOf('#'))
}

/** The hash of the entry file an address lies in, as the field route reads it; `undefined` when it cannot be read. */
export async function readFieldHash(apiBase: string, address: string): Promise<string | undefined> {
	const res = await fetchWithTimeout(`${apiBase}/field?address=${encodeURIComponent(address)}`, { credentials: 'include' }).catch(() => undefined)
	const body: { sourceHash?: string } | undefined = res?.ok ? await res.json().catch(() => undefined) : undefined
	return body?.sourceHash
}

/**
 * Write field edits one by one; one the server refuses fails only itself, like a change in `update`.
 * `hashes` holds the file hash each entry was loaded against, by {@link fieldEntryKey}: it is sent as
 * `baseHash`, so an edit over a change made elsewhere is refused, and each write replaces it with the
 * hash it left, so the next edit of the same entry is not refused for the one before it. An edit of
 * an entry with no hash is not sent.
 */
export async function saveFieldEdits(apiBase: string, edits: FieldEdit[], hashes: Map<string, string>): Promise<SaveBatchResponse> {
	let updated = 0
	const errors: Array<{ cmsId: string; error: string }> = []
	for (const edit of edits) {
		const key = fieldEntryKey(edit.address)
		const baseHash = hashes.get(key)
		// Without the hash the page was loaded against, a change made elsewhere would be overwritten unseen.
		if (baseHash === undefined) {
			errors.push({ cmsId: edit.cmsId, error: `Could not read ${key} when the page loaded; reload and edit again` })
			continue
		}
		const res = await fetchWithTimeout(`${apiBase}/field/update`, {
			method: 'POST',
			credentials: 'include',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ address: edit.address, value: edit.value, fallbackFrom: edit.fallbackFrom, baseHash }),
		})
		const body: { success?: boolean; error?: string; sourceHash?: string } = await res.json().catch(() => ({}))
		if (res.ok && body.success) {
			updated++
			if (body.sourceHash) hashes.set(key, body.sourceHash)
		} else {
			errors.push({ cmsId: edit.cmsId, error: body.error ?? `Save failed (${res.status})` })
		}
	}
	return errors.length > 0 ? { updated, errors } : { updated }
}

export interface InsertComponentResponse {
	success: boolean
	message?: string
	sourceFile?: string
	commit?: string | null
	commitMessage?: string
	error?: string
}

export async function insertComponent(
	apiBase: string,
	operation: ComponentInsertOperation,
): Promise<InsertComponentResponse> {
	const res = await fetchWithTimeout(`${apiBase}/insert-component`, {
		method: 'POST',
		credentials: 'include',
		headers: {
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			position: operation.position,
			referenceComponentId: operation.referenceComponentId,
			componentName: operation.componentName,
			props: operation.props,
			meta: {
				source: 'inline-editor',
				url: window.location.href,
			},
		}),
	})

	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Insert component failed (${res.status}): ${text || res.statusText}`)
	}

	return res.json()
}

export interface RemoveComponentResponse {
	success: boolean
	message?: string
	sourceFile?: string
	commit?: string | null
	commitMessage?: string
	error?: string
}

export interface AddArrayItemResponse {
	success: boolean
	message?: string
	sourceFile?: string
	error?: string
}

export async function addArrayItem(
	apiBase: string,
	referenceComponentId: string,
	position: 'before' | 'after',
	props: Record<string, unknown>,
): Promise<AddArrayItemResponse> {
	const res = await fetchWithTimeout(`${apiBase}/add-array-item`, {
		method: 'POST',
		credentials: 'include',
		headers: {
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			referenceComponentId,
			position,
			props,
			meta: {
				source: 'inline-editor',
				url: window.location.href,
			},
		}),
	})

	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Add array item failed (${res.status}): ${text || res.statusText}`)
	}

	return res.json()
}

export interface RemoveArrayItemResponse {
	success: boolean
	message?: string
	sourceFile?: string
	error?: string
}

export async function removeArrayItem(
	apiBase: string,
	componentId: string,
): Promise<RemoveArrayItemResponse> {
	const res = await fetchWithTimeout(`${apiBase}/remove-array-item`, {
		method: 'POST',
		credentials: 'include',
		headers: {
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			componentId,
			meta: {
				source: 'inline-editor',
				url: window.location.href,
			},
		}),
	})

	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Remove array item failed (${res.status}): ${text || res.statusText}`)
	}

	return res.json()
}

export async function removeComponent(
	apiBase: string,
	componentId: string,
): Promise<RemoveComponentResponse> {
	const res = await fetchWithTimeout(`${apiBase}/remove-component`, {
		method: 'POST',
		credentials: 'include',
		headers: {
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			componentId,
			meta: {
				source: 'inline-editor',
				url: window.location.href,
			},
		}),
	})

	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Remove component failed (${res.status}): ${text || res.statusText}`)
	}

	return res.json()
}

/**
 * Fetch markdown content from a file
 */
export async function getMarkdownContent(
	apiBase: string,
	filePath: string,
): Promise<GetMarkdownContentResponse | null> {
	const res = await fetchWithTimeout(
		`${apiBase}/markdown/content?filePath=${encodeURIComponent(filePath)}`,
		{
			method: 'GET',
			credentials: 'include',
		},
	)

	if (!res.ok) {
		if (res.status === 404) {
			return null
		}
		const text = await res.text().catch(() => '')
		throw new Error(`Failed to fetch markdown content (${res.status}): ${text || res.statusText}`)
	}

	return res.json()
}

/** The keys of the fields the user cleared: a form leaves them in the frontmatter as `undefined`. */
function clearedKeys(frontmatter: Record<string, unknown>): string[] {
	return Object.keys(frontmatter).filter(key => frontmatter[key] === undefined)
}

/**
 * The cleared fields that the page server would keep in the file, with the values it has there.
 *
 * Servers before 0.73.0-beta.13 ignore `unset`, answer a save with success all the same, and have no other request that
 * removes a key safely. What tells them apart is a malformed `unset` for a file that does not exist: a server that knows
 * it refuses it, an older one looks for the file. Neither writes anything.
 *
 * An empty text in the file, which the editor of 0.72.6 wrote for a cleared date, select or reference, is as good as
 * cleared: it stays there.
 */
export async function readUnremovableFields(
	apiBase: string,
	filePath: string,
	frontmatter: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const cleared = clearedKeys(frontmatter)
	if (cleared.length === 0) return {}

	const res = await fetchWithTimeout(`${apiBase}/markdown/update`, {
		method: 'POST',
		credentials: 'include',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ filePath: filePath.replace(/[^/]*$/, '__nua-unset-check__.md'), unset: true }),
	})
	const answer: { success?: boolean; error?: string } = await res.json().catch(() => ({}))
	if (res.status === 400 && answer.error?.includes('"unset"')) return {}
	if (!res.ok || answer.success !== false) throw new Error(`Could not find out whether a field can be cleared (${res.status})`)

	const saved = (await getMarkdownContent(apiBase, filePath))?.frontmatter ?? {}
	return Object.fromEntries(cleared.filter(key => (saved[key] ?? '') !== '').map(key => [key, saved[key]]))
}

/**
 * Update markdown page content. A frontmatter key set to `undefined` (a cleared field) is removed from the file; one that
 * is left out stays as it is.
 */
export async function updateMarkdownPage(
	apiBase: string,
	request: UpdateMarkdownPageRequest,
): Promise<UpdateMarkdownPageResponse> {
	// JSON drops an `undefined`, and the server keeps a key it is not sent, so removed keys are named on their own.
	const unset = clearedKeys(request.frontmatter ?? {})
	const res = await fetchWithTimeout(`${apiBase}/markdown/update`, {
		method: 'POST',
		credentials: 'include',
		headers: {
			'Content-Type': 'application/json',
		},
		body: JSON.stringify(unset.length === 0 ? request : { ...request, unset }),
	})

	if (!res.ok) {
		const text = await res.text().catch(() => '')
		throw new Error(`Failed to update markdown page (${res.status}): ${text || res.statusText}`)
	}

	return res.json()
}
