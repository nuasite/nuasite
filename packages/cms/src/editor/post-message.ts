import type {
	CmsCapability,
	CmsEditorState,
	CmsManifest,
	CmsOpenEntryMessage,
	CmsPageNavigatedMessage,
	CmsPostMessage,
	CmsReadyMessage,
	CmsSelectedElement,
	CmsStateChangedMessage,
	CollectionDefinition,
	CollectionEntry,
	CollectionEntryInfo,
	ManifestEntry,
	PageSeoData,
} from '../types.ts'
import type { ComponentInstance } from '../types.ts'

/** What this editor takes from a host, sent in `cms-hello` and `cms-ready`. */
export const HOST_CAPABILITIES: readonly CmsCapability[] = ['host-controls', 'theme', 'host-actions', 'host-pages', 'host-seo']

/**
 * The origins a host may embed the editor from, as exact origins (`https://dashboard.example`).
 * `'self'` stands for the site's own origin. Anything that is not an http(s) origin, `'*'`
 * included, is dropped: the list fails closed.
 */
export function resolveHostOrigins(origins: readonly unknown[] | undefined, selfOrigin: string): string[] {
	const resolved = new Set<string>()
	for (const origin of origins ?? []) {
		if (origin === 'self') {
			resolved.add(selfOrigin)
			continue
		}
		if (typeof origin !== 'string') continue
		try {
			const url = new URL(origin)
			if ((url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin.replace(/\/$/, '')) resolved.add(url.origin)
		} catch {
			// Not a URL: not an origin either.
		}
	}
	return [...resolved]
}

/**
 * Host origins named on the editor script's own URL: `cms-editor.js?hostOrigins=https%3A%2F%2Fa.example,self`.
 * A platform that serves the editor to sites (`NUA_CMS_EDITOR_SRC`) sets them there, so they reach
 * the editor whatever version of the integration the site runs, which may predate `hostOrigins`.
 * The URL is in the site's own page, so a page that frames the site cannot change it.
 */
export function scriptHostOrigins(scriptUrl: string): string[] {
	try {
		const list = new URL(scriptUrl).searchParams.get('hostOrigins')
		return list?.split(',').map(origin => origin.trim()).filter(origin => origin !== '') ?? []
	} catch {
		return []
	}
}

function hostOrigins(): string[] {
	if (typeof window === 'undefined' || window.parent === window) return []
	const configured = window.NuaCmsConfig?.hostOrigins ?? []
	// The editor is bundled into one file (`codeSplitting: false` in vite.config.editor.ts), so this
	// module's URL is the script the page loaded, query included.
	return resolveHostOrigins([...configured, ...scriptHostOrigins(import.meta.url)], window.location.origin)
}

/**
 * The editor talks to a host only when it is framed and `hostOrigins` names the host's origin.
 * Without the setting it takes no message and sends none, so a page that frames the site cannot
 * drive or read the editor.
 */
export function hasHost(): boolean {
	return hostOrigins().length > 0
}

/** Whether a message comes from the embedding window, on one of the configured host origins. */
export function isFromHost(ev: MessageEvent): boolean {
	return ev.source === window.parent && hostOrigins().includes(ev.origin)
}

/**
 * Whether the editor has a host: `pending` while it is framed with origins listed and no message
 * from a listed origin has come yet, `confirmed` once one has (it passed `isFromHost`), `none` when
 * it is not framed, lists no origin, or no host spoke within `HOST_WAIT_MS`.
 */
export type HostState = 'pending' | 'confirmed' | 'none'

/** How long a framed editor waits for its host before it shows its own toolbar. */
export const HOST_WAIT_MS = 1500

/**
 * The floating toolbar shows unless a confirmed host hid it (`toolbar: false`). While the host is
 * pending it waits, so a toolbar the host hides does not flash; without a host it always shows,
 * whatever `features.toolbar` says, so an editor is never left with no way into edit mode.
 */
export function showsToolbar(host: HostState, toolbar: boolean | undefined): boolean {
	if (host === 'pending') return false
	if (host === 'none') return true
	return toolbar !== false
}

/** Send a message to the host. A no-op unless the editor is framed and `hostOrigins` is set. */
export function postToParent(msg: CmsPostMessage): void {
	// Posted once per allowed origin: the browser delivers it only if the parent is on that origin.
	for (const origin of hostOrigins()) window.parent.postMessage(msg, origin)
}

/** Build a CmsSelectedElement from manifest data and outline state */
export function buildSelectedElement(opts: {
	cmsId: string | null
	isComponent: boolean
	componentName?: string
	componentId?: string
	tagName?: string
	rect: { x: number; y: number; width: number; height: number } | null
	entry?: ManifestEntry
	instance?: ComponentInstance
}): CmsSelectedElement {
	const { cmsId, isComponent, componentName, componentId, tagName, rect, entry, instance } = opts
	return {
		cmsId,
		isComponent,
		componentName: componentName ?? instance?.componentName,
		componentId,
		tagName: tagName ?? entry?.tag,
		rect,
		...(entry && {
			text: entry.text,
			html: entry.html,
			sourcePath: entry.sourcePath,
			sourceLine: entry.sourceLine,
			sourceSnippet: entry.sourceSnippet,
			sourceHash: entry.sourceHash,
			stableId: entry.stableId,
			contentPath: entry.contentPath,
			parentComponentId: entry.parentComponentId,
			childCmsIds: entry.childCmsIds,
			imageMetadata: entry.imageMetadata,
			backgroundImage: entry.backgroundImage,
			colorClasses: entry.colorClasses,
			attributes: entry.attributes,
			constraints: entry.constraints,
			allowStyling: entry.allowStyling,
			textResolved: entry.textResolved,
			collectionName: entry.collectionName,
			collectionSlug: entry.collectionSlug,
		}),
		...(instance && {
			component: {
				name: instance.componentName,
				file: instance.file,
				sourcePath: instance.sourcePath,
				sourceLine: instance.sourceLine,
				props: instance.props,
				slots: instance.slots,
			},
		}),
	}
}

/** Build a CmsReadyMessage from the loaded manifest */
export function buildReadyMessage(manifest: CmsManifest, pathname: string): CmsReadyMessage {
	const seo = (manifest as any).seo as PageSeoData | undefined
	const pageTitle = seo?.title?.content ?? manifest.pages?.find(p => p.pathname === pathname)?.title

	return {
		type: 'cms-ready',
		data: {
			pathname,
			pageTitle,
			seo,
			pages: manifest.pages,
			collectionDefinitions: manifest.collectionDefinitions,
			componentDefinitions: manifest.componentDefinitions,
			availableColors: manifest.availableColors,
			availableTextStyles: manifest.availableTextStyles,
			metadata: manifest.metadata,
			capabilities: [...HOST_CAPABILITIES],
		},
	}
}

/** Build a CmsPageNavigatedMessage */
export function buildPageNavigatedMessage(manifest: CmsManifest, pathname: string): CmsPageNavigatedMessage {
	const seo = (manifest as any).seo as PageSeoData | undefined
	const pageTitle = seo?.title?.content ?? manifest.pages?.find(p => p.pathname === pathname)?.title

	return {
		type: 'cms-page-navigated',
		page: {
			pathname,
			title: pageTitle,
		},
	}
}

/** Build a CmsEditorState snapshot from current signal values */
export function buildEditorState(opts: {
	isEditing: boolean
	dirtyCount: CmsEditorState['dirtyCount']
	canUndo: boolean
	canRedo: boolean
	isSelecting?: boolean
	highlightsVisible?: boolean
	canCreatePage?: boolean
	canDeletePage?: boolean
	hasSeo?: boolean
	isDialogOpen?: boolean
}): CmsEditorState {
	return {
		isEditing: opts.isEditing,
		hasChanges: opts.dirtyCount.total > 0,
		dirtyCount: opts.dirtyCount,
		canUndo: opts.canUndo,
		canRedo: opts.canRedo,
		isSelecting: opts.isSelecting ?? false,
		highlightsVisible: opts.highlightsVisible ?? false,
		canCreatePage: opts.canCreatePage ?? false,
		canDeletePage: opts.canDeletePage ?? false,
		hasSeo: opts.hasSeo ?? false,
		isDialogOpen: opts.isDialogOpen ?? false,
	}
}

/** Build a CmsStateChangedMessage */
export function buildStateChangedMessage(state: CmsEditorState): CmsStateChangedMessage {
	return {
		type: 'cms-state-changed',
		state,
	}
}

/** Compare paths as the scan and the markers may spell them: with either separator, with or without a leading `./` */
const normalizeSourcePath = (sourcePath: string): string => sourcePath.replace(/\\/g, '/').replace(/^\.\//, '')

/** Entries the host edits under `openEntriesInParent`: content collections. Data and hidden collections stay in the page. */
export function isEditedInHost(definition: CollectionDefinition): boolean {
	return definition.type !== 'data' && !definition.hidden
}

/**
 * The collection entry whose file this is, as the collection scan lists it. A directory can hold
 * more than one collection (a nested collection shares its parent's base), so the file is matched,
 * not its directory.
 */
function findScannedEntry(manifest: CmsManifest, file: string): { definition: CollectionDefinition; entry: CollectionEntryInfo } | undefined {
	const sourcePath = normalizeSourcePath(file)
	for (const definition of Object.values(manifest.collectionDefinitions ?? {})) {
		const entry = definition.entries?.find(e => normalizeSourcePath(e.sourcePath) === sourcePath)
		if (entry) return { definition, entry }
	}
	return undefined
}

function toOpenEntryMessage(definition: CollectionDefinition, entry: CollectionEntryInfo, pathname: string): CmsOpenEntryMessage {
	return { type: 'cms-open-entry', entry: { collection: definition.name, slug: entry.slug, sourcePath: entry.sourcePath, pathname } }
}

/**
 * Build a CmsOpenEntryMessage for the collection entry whose file this is — the file a field on
 * the page was read from, or a markdown body's content file. Undefined when the file is no entry
 * the host edits (an .astro component, a JSON/YAML file, an entry of a data or hidden collection):
 * its fields stay editable in the page.
 *
 * The collection scan names the collection and slug the way the host's collection API (the
 * sidecar, which runs the same scan) does.
 */
export function buildOpenEntryMessageForFile(manifest: CmsManifest, file: string, pathname: string): CmsOpenEntryMessage | undefined {
	const scanned = findScannedEntry(manifest, file)
	return scanned && isEditedInHost(scanned.definition) ? toOpenEntryMessage(scanned.definition, scanned.entry, pathname) : undefined
}

/**
 * Build a CmsOpenEntryMessage for the collection entry a page renders, or undefined when the scan
 * lists it in a collection the host does not edit.
 *
 * The page's entry is matched to its file by URL: its collection is the content directory and its
 * slug the URL's tail. The scan's entry for the same file is sent when there is one (see
 * {@link buildOpenEntryMessageForFile}), the page entry's own names otherwise.
 */
export function buildOpenEntryMessage(entry: CollectionEntry, manifest: CmsManifest, pathname: string): CmsOpenEntryMessage | undefined {
	const scanned = findScannedEntry(manifest, entry.sourcePath)
	if (scanned) return isEditedInHost(scanned.definition) ? toOpenEntryMessage(scanned.definition, scanned.entry, pathname) : undefined
	return { type: 'cms-open-entry', entry: { collection: entry.collectionName, slug: entry.collectionSlug, sourcePath: entry.sourcePath, pathname } }
}
