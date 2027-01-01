import { newEntryFrontmatter } from '@nuasite/cms-core/editor-write-model'
import { batch, computed, effect, type Signal, signal } from '@preact/signals'
import { applyDerivedTransform } from '../shared.ts'
import { fetchManifest, fetchPageManifest, getMarkdownContent } from './api.ts'
import type { ToastMessage, ToastType } from './components/toast/types.ts'
import { getConfig } from './config.ts'
import { buildOpenEntryMessage, buildOpenEntryMessageForFile, isEditedInHost, postToParent } from './post-message.ts'
import { findSeoField, seoChangePayload, seoEditSource, seoFieldValue } from './seo-fields.ts'
import { currentVisit, forgetPageShown } from './shown-page.ts'
import { clearMarkdownDraft, hasPendingEntryNavigation, loadMarkdownDraft, loadPendingEntryNavigation, saveMarkdownDraft } from './storage.ts'
import { STRINGS } from './strings.ts'
import type {
	AttributeEditorState,
	BlockEditorState,
	ChangePayload,
	CmsConfig,
	CmsManifest,
	CmsSettings,
	CollectionDefinition,
	CollectionEntry,
	CollectionsBrowserState,
	ColorEditorState,
	ComponentInstance,
	ConfirmDialogState,
	CreatePageState,
	DeletePageState,
	EditorState,
	FieldDefinition,
	MarkdownEditorState,
	MarkdownPageEntry,
	MediaItem,
	MediaLibraryState,
	MediaUploadContext,
	PageSeoData,
	PendingAttributeChange,
	PendingBackgroundImageChange,
	PendingChange,
	PendingColorChange,
	PendingComponentInsert,
	PendingImageChange,
	PendingSeoChange,
	RedirectsManagerState,
	SeoEditorState,
} from './types.ts'

// ============================================================================
// Map Signal Helpers - reduces boilerplate for Map-based signals
// ============================================================================

interface MapSignalHelpers<T> {
	set: (id: string, value: T) => void
	update: (id: string, updater: (value: T) => T) => void
	delete: (id: string) => void
	clear: () => void
	get: (id: string) => T | undefined
}

/**
 * Creates helper functions for a Map-based signal.
 * Reduces boilerplate for common Map operations.
 */
function createMapHelpers<T>(mapSignal: Signal<Map<string, T>>): MapSignalHelpers<T> {
	return {
		set(id: string, value: T): void {
			const newMap = new Map(mapSignal.value)
			newMap.set(id, value)
			mapSignal.value = newMap
		},
		update(id: string, updater: (value: T) => T): void {
			const current = mapSignal.value.get(id)
			if (current) {
				const newMap = new Map(mapSignal.value)
				newMap.set(id, updater(current))
				mapSignal.value = newMap
			}
		},
		delete(id: string): void {
			const newMap = new Map(mapSignal.value)
			newMap.delete(id)
			mapSignal.value = newMap
		},
		clear(): void {
			mapSignal.value = new Map()
		},
		get(id: string): T | undefined {
			return mapSignal.value.get(id)
		},
	}
}

/**
 * Creates computed signals for tracking dirty items in a Map signal.
 * Works with any type that has an `isDirty` property.
 */
function createDirtyTracking<T extends { isDirty: boolean }>(
	mapSignal: Signal<Map<string, T>>,
) {
	const dirtyCount = computed(() => {
		return Array.from(mapSignal.value.values()).filter((c) => c.isDirty).length
	})
	const dirtyItems = computed(() => {
		return Array.from(mapSignal.value.entries()).filter(([_, item]) => item.isDirty)
	})
	const hasDirty = computed(() => dirtyCount.value > 0)

	return { dirtyCount, dirtyItems, hasDirty }
}

// Initial state factories
function createInitialBlockEditorState(): BlockEditorState {
	return {
		isOpen: false,
		currentComponentId: null,
		mode: 'edit',
	}
}

function createInitialMarkdownEditorState(): MarkdownEditorState {
	return {
		isOpen: false,
		currentPage: null,
		activeElementId: null,
		mode: 'edit',
	}
}

function createInitialMediaLibraryState(): MediaLibraryState {
	return {
		isOpen: false,
		items: [],
		isLoading: false,
		selectedItem: null,
		insertCallback: null,
		uploadContext: null,
		accept: null,
	}
}

function createInitialCreatePageState(): CreatePageState {
	return {
		isOpen: false,
		isCreating: false,
		selectedCollection: null,
		mode: 'pick',
	}
}

function createInitialDeletePageState(): DeletePageState {
	return {
		isOpen: false,
		isDeleting: false,
		targetPage: null,
		redirectTo: '/',
		createRedirect: true,
	}
}

function createInitialRedirectsManagerState(): RedirectsManagerState {
	return {
		isOpen: false,
		rules: [],
		isLoading: false,
		editingIndex: null,
	}
}

function createInitialCollectionsBrowserState(): CollectionsBrowserState {
	return {
		isOpen: false,
		selectedCollection: null,
	}
}

function createInitialColorEditorState(): ColorEditorState {
	return {
		isOpen: false,
		targetElementId: null,
		targetRect: null,
	}
}

function createInitialConfirmDialogState(): ConfirmDialogState {
	return {
		isOpen: false,
		title: '',
		message: '',
		confirmLabel: 'Confirm',
		cancelLabel: 'Cancel',
		variant: 'info',
		onConfirm: null,
		onCancel: null,
	}
}

function createInitialSettings(): CmsSettings {
	return {
		showEditableHighlights: false,
	}
}

function createInitialSeoEditorState(): SeoEditorState {
	return {
		isOpen: false,
	}
}

function createInitialAttributeEditorState(): AttributeEditorState {
	return {
		isOpen: false,
		targetElementId: null,
		targetRect: null,
	}
}

// ============================================================================
// Core Editor State Signals
// ============================================================================

export const isEnabled = signal(false)
export const isEditing = signal(false)
export const isSelectMode = signal(false)
export const isSaving = signal(false)
export const showingOriginal = signal(false)
export const currentEditingId = signal<string | null>(null)
export const currentComponentId = signal<string | null>(null)

/** Selected element in select mode (any CMS element — text, image, or component) */
export interface SelectedElement {
	element: HTMLElement
	/** data-cms-id, data-cms-component-id, or data-cms-img value */
	id: string
	label: string
	type: 'text' | 'image' | 'component'
}
export const selectModeElement = signal<SelectedElement | null>(null)

export function setSelectModeElement(el: SelectedElement | null): void {
	selectModeElement.value = el
}

// Complex state - use signals wrapping the full object for atomicity
export const pendingChanges = signal<Map<string, PendingChange>>(new Map())
export const pendingComponentChanges = signal<Map<string, ComponentInstance>>(
	new Map(),
)
export const pendingInserts = signal<Map<string, PendingComponentInsert>>(
	new Map(),
)
export const pendingImageChanges = signal<Map<string, PendingImageChange>>(
	new Map(),
)
export const pendingColorChanges = signal<Map<string, PendingColorChange>>(
	new Map(),
)
export const pendingBgImageChanges = signal<Map<string, PendingBackgroundImageChange>>(
	new Map(),
)
/** Pending collection entries to create when the markdown page is saved */
export interface PendingCollectionEntry {
	collection: string
	slug: string
	title: string
	frontmatter: Record<string, unknown>
	fileExtension?: string
}
export const pendingCollectionEntries = signal<PendingCollectionEntry[]>([])

export const manifest = signal<CmsManifest>({
	entries: {},
	components: {},
	componentDefinitions: {},
})

// Computed signal to get the current page's collection entry (if any)
export const currentPageCollection = computed((): CollectionEntry | null => {
	const collections = manifest.value.collections
	if (!collections || Object.keys(collections).length === 0) return null
	// Return the first (and typically only) collection entry for the current page
	const entries = Object.values(collections)
	return entries.length > 0 ? entries[0]! : null
})

// Create helpers for Map signals (internal use)
const _pendingChangesHelpers = createMapHelpers(pendingChanges)
const _pendingComponentChangesHelpers = createMapHelpers(pendingComponentChanges)
const _pendingInsertsHelpers = createMapHelpers(pendingInserts)
const _pendingImageChangesHelpers = createMapHelpers(pendingImageChanges)
const _pendingColorChangesHelpers = createMapHelpers(pendingColorChanges)
const _pendingBgImageChangesHelpers = createMapHelpers(pendingBgImageChanges)

// ============================================================================
// Block Editor State Signals
// ============================================================================

export const blockEditorState = signal<BlockEditorState>(
	createInitialBlockEditorState(),
)

// Convenience computed signals for block editor
export const isBlockEditorOpen = computed(() => blockEditorState.value.isOpen)
export const blockEditorMode = computed(() => blockEditorState.value.mode)

// ============================================================================
// Markdown Editor State Signals
// ============================================================================

export const markdownEditorState = signal<MarkdownEditorState>(
	createInitialMarkdownEditorState(),
)

// Convenience computed signals for markdown editor
export const isMarkdownEditorOpen = computed(
	() => markdownEditorState.value.isOpen,
)
export const currentMarkdownPage = computed(
	() => markdownEditorState.value.currentPage,
)
export const isMarkdownPreview = signal(false)

const DRAFT_PERSIST_DEBOUNCE_MS = 500
let draftPersistTimer: ReturnType<typeof setTimeout> | null = null
let lastPersistedSnapshot: string | null = null

function getPersistablePage(): MarkdownPageEntry | null {
	const state = markdownEditorState.value
	const page = state.currentPage
	if (!state.isOpen || !page || !page.isDirty || state.mode !== 'edit' || !page.filePath) return null
	return page
}

function persistCurrentDraftIfDirty(): void {
	const page = getPersistablePage()
	if (!page) return
	// NUL separates the parts because it cannot occur in a path, in JSON.stringify output, or
	// in editor content — a printable separator would let a shift across the boundary (content
	// gaining what the path lost) produce the same snapshot and skip a save. Keep it spelled as
	// the \u0000 escape: a literal NUL byte makes the whole file read as binary, and grep then
	// silently matches nothing in it.
	const snapshot = `${page.filePath}\u0000${JSON.stringify(page.frontmatter)}\u0000${page.content}`
	if (snapshot === lastPersistedSnapshot) return
	lastPersistedSnapshot = snapshot
	saveMarkdownDraft(page.filePath, page.frontmatter, page.content)
}

function flushPendingDraft(): void {
	if (draftPersistTimer) {
		clearTimeout(draftPersistTimer)
		draftPersistTimer = null
	}
	persistCurrentDraftIfDirty()
}

effect(() => {
	if (!getPersistablePage()) return
	if (draftPersistTimer) clearTimeout(draftPersistTimer)
	draftPersistTimer = setTimeout(() => {
		draftPersistTimer = null
		persistCurrentDraftIfDirty()
	}, DRAFT_PERSIST_DEBOUNCE_MS)
})

// `pagehide` fires reliably on tab close, reload, and back/forward nav, unlike `beforeunload` which is throttled.
if (typeof window !== 'undefined') {
	window.addEventListener('pagehide', flushPendingDraft)
}

// ============================================================================
// MDX Component Block State Signals
// ============================================================================

export const mdxComponentPickerOpen = signal(false)

// ============================================================================
// Reference Picker State Signals
// ============================================================================

export interface ReferencePickerState {
	isOpen: boolean
	/** CMS ID of the clicked element */
	cmsId: string | null
	/** Reference field name in the owning entry (e.g., 'author') */
	fieldName: string | null
	/** Collection to pick from (e.g., 'authors') */
	collection: string | null
	/** Current reference value (slug) */
	currentValue: string | null
	/** File path of the owning entry to update */
	ownerPath: string | null
	/** Whether this is an array reference (multi-select) */
	isArray: boolean
	/** Current array values for array references */
	currentValues: string[]
	/** Position for the floating panel */
	cursorPos: { x: number; y: number } | null
}

function createInitialReferencePickerState(): ReferencePickerState {
	return {
		isOpen: false,
		cmsId: null,
		fieldName: null,
		collection: null,
		currentValue: null,
		ownerPath: null,
		isArray: false,
		currentValues: [],
		cursorPos: null,
	}
}

export const referencePickerState = signal<ReferencePickerState>(createInitialReferencePickerState())

export function openReferencePicker(opts: Omit<ReferencePickerState, 'isOpen'>): void {
	referencePickerState.value = { isOpen: true, ...opts }
}

export function closeReferencePicker(): void {
	referencePickerState.value = createInitialReferencePickerState()
}

// ============================================================================
// Media Library State Signals
// ============================================================================

export const mediaLibraryState = signal<MediaLibraryState>(
	createInitialMediaLibraryState(),
)

// Convenience computed signals for media library
export const isMediaLibraryOpen = computed(() => mediaLibraryState.value.isOpen)

// Background-image overlay panel open state (lifted from local useState so the
// toolbar can hide itself when this right-side panel is showing).
export const isBgImageOverlayOpen = signal(false)

// ============================================================================
// Create Page State Signals
// ============================================================================

export const createPageState = signal<CreatePageState>(
	createInitialCreatePageState(),
)

// Convenience computed signals for create page
export const isCreatePageOpen = computed(() => createPageState.value.isOpen)
export const isCreatingPage = computed(() => createPageState.value.isCreating)
export const selectedCollection = computed(() => createPageState.value.selectedCollection)
export const createPageMode = computed(() => createPageState.value.mode)

// ============================================================================
// Delete Page State Signals
// ============================================================================

export const deletePageState = signal<DeletePageState>(
	createInitialDeletePageState(),
)
export const isDeletePageOpen = computed(() => deletePageState.value.isOpen)

// ============================================================================
// Redirects Manager State Signals
// ============================================================================

export const redirectsManagerState = signal<RedirectsManagerState>(
	createInitialRedirectsManagerState(),
)
export const isRedirectsManagerOpen = computed(() => redirectsManagerState.value.isOpen)

// ============================================================================
// Collections Browser State Signals
// ============================================================================

export const collectionsBrowserState = signal<CollectionsBrowserState>(
	createInitialCollectionsBrowserState(),
)

// Convenience computed signals for collections browser
export const isCollectionsBrowserOpen = computed(() => collectionsBrowserState.value.isOpen)
export const selectedBrowserCollection = computed(() => collectionsBrowserState.value.selectedCollection)

// ============================================================================
// Redirect Countdown State
// ============================================================================

export interface RedirectCountdownState {
	url: string
	label: string
	secondsLeft: number
}

export const redirectCountdown = signal<RedirectCountdownState | null>(null)

let redirectTimer: ReturnType<typeof setInterval> | null = null

export function startRedirectCountdown(url: string, label: string, seconds = 10): void {
	stopRedirectCountdown()
	redirectCountdown.value = { url, label, secondsLeft: seconds }
	redirectTimer = setInterval(() => {
		const current = redirectCountdown.value
		if (!current) {
			stopRedirectCountdown()
			return
		}
		if (current.secondsLeft <= 1) {
			const targetUrl = current.url
			stopRedirectCountdown()
			window.location.href = targetUrl
		} else {
			redirectCountdown.value = { ...current, secondsLeft: current.secondsLeft - 1 }
		}
	}, 1000)
}

export function stopRedirectCountdown(): void {
	if (redirectTimer) {
		clearInterval(redirectTimer)
		redirectTimer = null
	}
	redirectCountdown.value = null
}

// ============================================================================
// Color Editor State Signals
// ============================================================================

export const colorEditorState = signal<ColorEditorState>(
	createInitialColorEditorState(),
)

// Convenience computed signals for color editor
export const isColorEditorOpen = computed(() => colorEditorState.value.isOpen)
export const colorEditorTargetId = computed(() => colorEditorState.value.targetElementId)

// ============================================================================
// Confirm Dialog State Signals
// ============================================================================

export const confirmDialogState = signal<ConfirmDialogState>(
	createInitialConfirmDialogState(),
)

// Convenience computed signals for confirm dialog
export const isConfirmDialogOpen = computed(() => confirmDialogState.value.isOpen)

// ============================================================================
// Settings State Signals
// ============================================================================

export const settings = signal<CmsSettings>(createInitialSettings())

// Convenience computed signals for settings
export const showEditableHighlights = computed(() => settings.value.showEditableHighlights)

// ============================================================================
// SEO Editor State Signals
// ============================================================================

export const seoEditorState = signal<SeoEditorState>(createInitialSeoEditorState())
export const pendingSeoChanges = signal<Map<string, PendingSeoChange>>(new Map())

// Convenience computed signals for SEO editor
export const isSeoEditorOpen = computed(() => seoEditorState.value.isOpen)

// Create helpers for pending SEO changes
const _pendingSeoChangesHelpers = createMapHelpers(pendingSeoChanges)

// ============================================================================
// Attribute Editor State Signals
// ============================================================================

export const attributeEditorState = signal<AttributeEditorState>(createInitialAttributeEditorState())
export const pendingAttributeChanges = signal<Map<string, PendingAttributeChange>>(new Map())

// Convenience computed signals for attribute editor
export const isAttributeEditorOpen = computed(() => attributeEditorState.value.isOpen)
export const attributeEditorTargetId = computed(() => attributeEditorState.value.targetElementId)

/** The link of a list edited as a whole whose URL is being edited: it has no entry of its own. */
export const listLinkEditor = signal<{ link: HTMLElement; rect: DOMRect } | null>(null)

// Create helpers for pending attribute changes
const _pendingAttributeChangesHelpers = createMapHelpers(pendingAttributeChanges)

// ============================================================================
// Swatch/Attribute Button Hover State Signals
// ============================================================================

/** True when user is hovering over color swatches */
export const isHoveringSwatches = signal(false)

/** True when user is hovering over attribute edit button */
export const isHoveringAttributeButton = signal(false)

/** Computed: true when hovering over any outline UI element (swatches, attr button) */
export const isHoveringOutlineUI = computed(() => isHoveringSwatches.value || isHoveringAttributeButton.value)

export function setHoveringSwatches(hovering: boolean): void {
	isHoveringSwatches.value = hovering
}

export function setHoveringAttributeButton(hovering: boolean): void {
	isHoveringAttributeButton.value = hovering
}

// ============================================================================
// Config Signal
// ============================================================================

export const config = signal<CmsConfig>(getConfig())

/** Whether the widget may edit the page at all (`features.inlineEditing`, on unless set to `false`) */
export const isInlineEditingEnabled = computed(() => config.value.features?.inlineEditing !== false)

/** Whether the host edits collection entries, so opening one hands it over (`features.openEntriesInParent`) */
export const opensEntriesInParent = computed(() => config.value.features?.openEntriesInParent === true)

// What the toolbar's menu offers, and what a host may open with the `host-actions` messages.

/** New Page: wherever the page offers inline editing. */
export const canCreatePage = computed(() => isInlineEditingEnabled.value)

/**
 * Delete Page removes a page file under src/pages. An entry's page has none of its own (it is
 * rendered by a dynamic route), so there it would only fail, and an entry is deleted where it is
 * edited: in the host, when the host edits entries.
 */
export const canDeletePage = computed(() => isInlineEditingEnabled.value && !(opensEntriesInParent.value && currentPageCollection.value))

/** The SEO editor: with inline editing, on a page whose manifest has SEO data. */
export const hasSeoEditor = computed(() => isInlineEditingEnabled.value && !!(manifest.value as { seo?: unknown }).seo)

/** The settings of a section and the list of sections to add (`SectionTools`). */
export const isSectionPanelOpen = signal(false)
export const isSectionPickerOpen = signal(false)
/** Where the controls over the selected section are on the screen, so that the controls of a list item keep clear of them. */
export const sectionControls = signal<Box[]>([])

/** A rectangle on the screen. */
export interface Box {
	top: number
	right: number
	bottom: number
	left: number
}

/**
 * Whether an editor or side panel is open that a dialog opened by the host would cover, with its
 * unsaved work (the markdown editor renders above the modals).
 */
export const isEditorPanelOpen = computed(() =>
	isMarkdownEditorOpen.value || isMarkdownPreview.value || isColorEditorOpen.value || isAttributeEditorOpen.value
	|| isBgImageOverlayOpen.value || isSectionPanelOpen.value
)

/**
 * Whether one of the editor's modal dialogs is open. In the page its backdrop keeps the toolbar out
 * of reach, but a host's menu sits outside the frame: opening a dialog again would reset its form
 * (and a running delete), and opening another would stack it on top.
 */
export const isEditorDialogOpen = computed(() =>
	isCreatePageOpen.value || isDeletePageOpen.value || isSeoEditorOpen.value || isRedirectsManagerOpen.value
	|| isCollectionsBrowserOpen.value || isMediaLibraryOpen.value || isConfirmDialogOpen.value
	|| isSectionPickerOpen.value
)

/** Whether the host's actions are refused now: an editor, panel or dialog is open over the page. */
export const isEditorOverlayOpen = computed(() => isEditorPanelOpen.value || isEditorDialogOpen.value)

// ============================================================================
// Toast State
// ============================================================================

export const toasts = signal<ToastMessage[]>([])

// Counter for unique toast IDs (more reliable than Date.now())
let toastIdCounter = 0

// ============================================================================
// Computed Values - Dirty Tracking
// ============================================================================

/** All change categories that participate in dirty tracking.
 *  Adding a new category forces a TypeScript error until it's added to changeRegistry. */
type ChangeCategory = 'text' | 'image' | 'color' | 'bgImage' | 'seo' | 'attribute'

interface ChangeRegistryEntry {
	mapSignal: Signal<Map<string, any>>
	dirtyCount: ReturnType<typeof computed<number>>
	hasDirty: ReturnType<typeof computed<boolean>>
}

// Use factory for dirty tracking to reduce duplication
const _pendingChangesDirty = createDirtyTracking(pendingChanges)
const _pendingImageChangesDirty = createDirtyTracking(pendingImageChanges)
const _pendingColorChangesDirty = createDirtyTracking(pendingColorChanges)
const _pendingBgImageChangesDirty = createDirtyTracking(pendingBgImageChanges)
const _pendingSeoChangesDirty = createDirtyTracking(pendingSeoChanges)
const _pendingAttributeChangesDirty = createDirtyTracking(pendingAttributeChanges)

export const changeRegistry: Record<ChangeCategory, ChangeRegistryEntry> = {
	text: { mapSignal: pendingChanges, dirtyCount: _pendingChangesDirty.dirtyCount, hasDirty: _pendingChangesDirty.hasDirty },
	image: { mapSignal: pendingImageChanges, dirtyCount: _pendingImageChangesDirty.dirtyCount, hasDirty: _pendingImageChangesDirty.hasDirty },
	color: { mapSignal: pendingColorChanges, dirtyCount: _pendingColorChangesDirty.dirtyCount, hasDirty: _pendingColorChangesDirty.hasDirty },
	bgImage: { mapSignal: pendingBgImageChanges, dirtyCount: _pendingBgImageChangesDirty.dirtyCount, hasDirty: _pendingBgImageChangesDirty.hasDirty },
	seo: { mapSignal: pendingSeoChanges, dirtyCount: _pendingSeoChangesDirty.dirtyCount, hasDirty: _pendingSeoChangesDirty.hasDirty },
	attribute: {
		mapSignal: pendingAttributeChanges,
		dirtyCount: _pendingAttributeChangesDirty.dirtyCount,
		hasDirty: _pendingAttributeChangesDirty.hasDirty,
	},
}

export const dirtyChangesCount = _pendingChangesDirty.dirtyCount
export const dirtyChanges = _pendingChangesDirty.dirtyItems
export const hasDirtyChanges = _pendingChangesDirty.hasDirty

export const dirtyImageChangesCount = _pendingImageChangesDirty.dirtyCount
export const dirtyImageChanges = _pendingImageChangesDirty.dirtyItems
export const hasDirtyImageChanges = _pendingImageChangesDirty.hasDirty

export const dirtyColorChangesCount = _pendingColorChangesDirty.dirtyCount
export const dirtyColorChanges = _pendingColorChangesDirty.dirtyItems
export const hasDirtyColorChanges = _pendingColorChangesDirty.hasDirty

export const dirtyBgImageChangesCount = _pendingBgImageChangesDirty.dirtyCount
export const dirtyBgImageChanges = _pendingBgImageChangesDirty.dirtyItems
export const hasDirtyBgImageChanges = _pendingBgImageChangesDirty.hasDirty

export const dirtySeoChangesCount = _pendingSeoChangesDirty.dirtyCount
export const dirtySeoChanges = _pendingSeoChangesDirty.dirtyItems
export const hasDirtySeoChanges = _pendingSeoChangesDirty.hasDirty

export const dirtyAttributeChangesCount = _pendingAttributeChangesDirty.dirtyCount
export const dirtyAttributeChanges = _pendingAttributeChangesDirty.dirtyItems
export const hasDirtyAttributeChanges = _pendingAttributeChangesDirty.hasDirty

const _registryEntries = Object.values(changeRegistry)

export const totalDirtyCount = computed(() => _registryEntries.reduce((sum, entry) => sum + entry.dirtyCount.value, 0))

export const hasAnyDirtyChanges = computed(() => _registryEntries.some((entry) => entry.hasDirty.value))

// Navigation index for cycling through dirty elements
export const changeNavigationIndex = signal<number>(0)

// Combined list of all dirty elements for navigation
export const allDirtyElements = computed(() => {
	const elements: Array<{ cmsId: string; element: HTMLElement; type: 'text' | 'image' | 'color' }> = []

	dirtyChanges.value.forEach(([cmsId, change]) => {
		elements.push({ cmsId, element: change.element, type: 'text' })
	})
	dirtyImageChanges.value.forEach(([cmsId, change]) => {
		elements.push({ cmsId, element: change.element, type: 'image' })
	})
	dirtyColorChanges.value.forEach(([cmsId, change]) => {
		elements.push({ cmsId, element: change.element, type: 'color' })
	})

	return elements
})

// ============================================================================
// State Mutation Functions
// ============================================================================

// Editor state mutations
/** Load the manifest of the page in the document. That of a page left meanwhile is not set: its IDs name other elements here. */
export async function loadManifest(): Promise<void> {
	const visit = currentVisit()
	const loaded = await fetchManifest()
	if (visit === currentVisit()) setManifest(loaded)
}

/** The visit of the page whose SEO values were sent last. */
let seoSentOnVisit: number | null = null

/**
 * SEO changes as the server takes them. Only edit mode loads the manifest again after a save, so it is loaded anew
 * when it does not have the value a change was made over, and always once SEO values of this page were sent: a save
 * also changes the snippet of the other values on its line. All places are then the new manifest's.
 */
export async function placeSeoChanges(changes: readonly PendingSeoChange[]): Promise<ChangePayload[]> {
	if (changes.length === 0) return []
	// Not read again after the wait: the manifest can be another page's by then, with the same IDs.
	let { seo } = manifest.value as { seo?: PageSeoData }
	const visit = currentVisit()
	const isOld = seoSentOnVisit === visit
	seoSentOnVisit = visit
	if (isOld || changes.some(({ id, originalValue, source }) => !source && !seoEditSource(seo, id, originalValue))) {
		try {
			const loaded: CmsManifest & { seo?: PageSeoData } = await fetchPageManifest()
			seo = loaded.seo
			if (visit === currentVisit()) setManifest(loaded)
			return changes.map(change => seoChangePayload({ ...change, source: undefined }, seo))
		} catch (err) {
			console.error('[CMS] Failed to load the manifest for SEO changes:', err)
		}
	}
	return changes.map(change => seoChangePayload(change, seo))
}

function seoValueIn(source: CmsManifest, id: string): string | undefined {
	const field = findSeoField((source as { seo?: PageSeoData }).seo, id)
	return field && seoFieldValue(field)
}

/** Whether the manifest still has the value from before the save of this one, so the saved value has to be remembered. */
function isSavedSince({ id, savedOver }: PendingSeoChange, source: CmsManifest): boolean {
	return savedOver !== undefined && seoValueIn(source, id)?.trim() === savedOver.trim()
}

export function setManifest(newManifest: CmsManifest): void {
	batch(() => {
		// A saved SEO value is kept only until the source says another one than before the save.
		for (const change of pendingSeoChanges.value.values()) {
			const value = seoValueIn(newManifest, change.id)
			if (change.isDirty || value === undefined) continue
			if (value !== seoValueIn(manifest.value, change.id) || !isSavedSince(change, newManifest)) deletePendingSeoChange(change.id)
		}
		manifest.value = newManifest
	})
}

/** Drop the unsaved SEO values. Those saved last stay while the manifest does not have them. */
export function discardSeoChanges(): void {
	const saved = [...pendingSeoChanges.value].filter(([, change]) => isSavedSince(change, manifest.value))
	pendingSeoChanges.value = new Map(
		saved.map(([id, change]) => [id, { ...change, newValue: change.originalValue, source: undefined, isDirty: false }]),
	)
}

export function setEnabled(enabled: boolean): void {
	isEnabled.value = enabled
}

export function setEditing(editing: boolean): void {
	isEditing.value = editing
}

export function setShowingOriginal(showing: boolean): void {
	showingOriginal.value = showing
}

export function setCurrentEditingId(id: string | null): void {
	currentEditingId.value = id
}

export function setCurrentComponentId(componentId: string | null): void {
	batch(() => {
		currentComponentId.value = componentId
		blockEditorState.value = {
			...blockEditorState.value,
			currentComponentId: componentId,
		}
	})
}

// Pending changes mutations - using helpers
export const setPendingChange = _pendingChangesHelpers.set
export const updatePendingChange = _pendingChangesHelpers.update
export const deletePendingChange = _pendingChangesHelpers.delete
export const clearPendingChanges = _pendingChangesHelpers.clear
export const getPendingChange = _pendingChangesHelpers.get

// Component changes mutations - using helpers
export const setPendingComponentChange = _pendingComponentChangesHelpers.set
export const deletePendingComponentChange = _pendingComponentChangesHelpers.delete
export const clearPendingComponentChanges = _pendingComponentChangesHelpers.clear

// Insert mutations - using helpers
export const setPendingInsert = _pendingInsertsHelpers.set
export const deletePendingInsert = _pendingInsertsHelpers.delete
export const clearPendingInserts = _pendingInsertsHelpers.clear

// Image changes mutations - using helpers
export const setPendingImageChange = _pendingImageChangesHelpers.set
export const updatePendingImageChange = _pendingImageChangesHelpers.update
export const deletePendingImageChange = _pendingImageChangesHelpers.delete
export const clearPendingImageChanges = _pendingImageChangesHelpers.clear
export const getPendingImageChange = _pendingImageChangesHelpers.get

// Color changes mutations - using helpers
export const setPendingColorChange = _pendingColorChangesHelpers.set
export const updatePendingColorChange = _pendingColorChangesHelpers.update
export const deletePendingColorChange = _pendingColorChangesHelpers.delete
export const clearPendingColorChanges = _pendingColorChangesHelpers.clear
export const getPendingColorChange = _pendingColorChangesHelpers.get

// Background image changes mutations - using helpers
export const setPendingBgImageChange = _pendingBgImageChangesHelpers.set
export const updatePendingBgImageChange = _pendingBgImageChangesHelpers.update
export const deletePendingBgImageChange = _pendingBgImageChangesHelpers.delete
export const clearPendingBgImageChanges = _pendingBgImageChangesHelpers.clear
export const getPendingBgImageChange = _pendingBgImageChangesHelpers.get

// SEO changes mutations - using helpers
export const setPendingSeoChange = _pendingSeoChangesHelpers.set
export const updatePendingSeoChange = _pendingSeoChangesHelpers.update
export const deletePendingSeoChange = _pendingSeoChangesHelpers.delete
export const clearPendingSeoChanges = _pendingSeoChangesHelpers.clear
export const getPendingSeoChange = _pendingSeoChangesHelpers.get

/** Mark SEO changes as saved with the values that were sent. A value changed since then stays unsaved, over the sent one. */
export function markSeoChangesSaved(sent: readonly PendingSeoChange[]): void {
	batch(() => {
		for (const { id, originalValue, newValue } of sent) {
			updatePendingSeoChange(id, change => ({
				...change,
				originalValue: newValue,
				savedOver: originalValue,
				source: undefined,
				isDirty: change.newValue !== newValue,
			}))
		}
	})
}

// Attribute changes mutations - using helpers
export const setPendingAttributeChange = _pendingAttributeChangesHelpers.set
export const updatePendingAttributeChange = _pendingAttributeChangesHelpers.update
export const deletePendingAttributeChange = _pendingAttributeChangesHelpers.delete
export const clearPendingAttributeChanges = _pendingAttributeChangesHelpers.clear
export const getPendingAttributeChange = _pendingAttributeChangesHelpers.get

// ============================================================================
// Block Editor State Mutations
// ============================================================================

export function setBlockEditorOpen(open: boolean): void {
	blockEditorState.value = { ...blockEditorState.value, isOpen: open }
}

export function setBlockEditorMode(mode: 'edit' | 'add' | 'picker'): void {
	blockEditorState.value = { ...blockEditorState.value, mode }
}

export function resetBlockEditorState(): void {
	blockEditorState.value = createInitialBlockEditorState()
}

// ============================================================================
// Markdown Editor State Mutations
// ============================================================================

export function setMarkdownEditorOpen(open: boolean): void {
	markdownEditorState.value = { ...markdownEditorState.value, isOpen: open }
}

export function setMarkdownPage(page: MarkdownPageEntry | null): void {
	markdownEditorState.value = { ...markdownEditorState.value, currentPage: page }
}

export function updateMarkdownContent(content: string): void {
	if (markdownEditorState.value.currentPage) {
		markdownEditorState.value = {
			...markdownEditorState.value,
			currentPage: {
				...markdownEditorState.value.currentPage,
				content,
				isDirty: true,
			},
		}
	}
}

export function setMarkdownActiveElement(elementId: string | null): void {
	markdownEditorState.value = {
		...markdownEditorState.value,
		activeElementId: elementId,
	}
}

export function updateMarkdownFrontmatter(updates: Partial<import('./types.ts').BlogFrontmatter>): void {
	if (markdownEditorState.value.currentPage) {
		// Auto-sync derived fields (e.g. categoryHref from category)
		const derivedUpdates = computeDerivedUpdates(updates)

		markdownEditorState.value = {
			...markdownEditorState.value,
			currentPage: {
				...markdownEditorState.value.currentPage,
				frontmatter: {
					...markdownEditorState.value.currentPage.frontmatter,
					...updates,
					...derivedUpdates,
				},
				isDirty: true,
			},
		}
	}
}

/**
 * Derived values for the fields whose source the user just edited — instant feedback while
 * typing. **The server is authoritative**: `cms-core`'s `applyDerivedFields` recomputes the
 * same fields on every write, from the merged frontmatter, whichever client sent it.
 *
 * This copy cannot disagree with it. It runs the same transform (`applyDerivedTransform`,
 * mirrored in `../shared`) over the same source value, so for every field whose source
 * appears in `updates` it yields exactly what the server will write — the merged frontmatter
 * the server computes from carries that very value. It simply computes *fewer* fields: one
 * whose source is untouched keeps its stored value here, and the server refreshes it on save.
 *
 * `hidden` is not consulted, matching the server: a declared derived field with an explicit
 * `hidden: false` is visible but still computed. An empty or whitespace-only source is skipped
 * for the same reason the server skips it (`computeDerivedFieldUpdates`): clearing the source
 * field must not drop a `/` into the form.
 */
function computeDerivedUpdates(updates: Record<string, unknown>): Record<string, unknown> {
	const fields = markdownEditorState.value.collectionDefinition?.fields
	if (!fields) return {}

	const result: Record<string, unknown> = {}
	for (const field of fields) {
		if (!field.derivedFrom) continue
		const sourceValue = updates[field.derivedFrom]
		if (typeof sourceValue !== 'string' || sourceValue.trim() === '') continue
		result[field.name] = applyDerivedTransform(sourceValue, field.derivedTransform)
	}
	return result
}

export function updateMarkdownPageMeta(patch: Partial<Pick<MarkdownPageEntry, 'slug' | 'filePath'>>): void {
	if (markdownEditorState.value.currentPage) {
		markdownEditorState.value = {
			...markdownEditorState.value,
			currentPage: {
				...markdownEditorState.value.currentPage,
				...patch,
				isDirty: true,
			},
		}
	}
}

export function resetMarkdownEditorState(): void {
	markdownEditorState.value = createInitialMarkdownEditorState()
	pendingCollectionEntries.value = []
}

/**
 * Parse a frontmatter value from string to its appropriate type.
 * The manifest stores all values as strings, so we need to convert them back.
 */
function parseFrontmatterValue(value: string): unknown {
	// Handle booleans
	if (value === 'true') return true
	if (value === 'false') return false

	// Handle numbers
	const num = Number(value)
	if (!Number.isNaN(num) && value.trim() !== '') {
		return num
	}

	// Handle arrays (simple comma-separated for now)
	if (value.startsWith('[') && value.endsWith(']')) {
		try {
			return JSON.parse(value)
		} catch {
			// Not valid JSON, return as string
		}
	}

	// Return as string (already the default)
	return value
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (a === null || b === null || typeof a !== typeof b || typeof a !== 'object') return false
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false
		return a.every((v, i) => deepEqual(v, b[i]))
	}
	const aObj = a as Record<string, unknown>
	const bObj = b as Record<string, unknown>
	// A cleared field is `undefined` in a draft, and is not in the file at all.
	const heldKeys = (obj: Record<string, unknown>) => Object.keys(obj).filter(k => obj[k] !== undefined)
	const aKeys = heldKeys(aObj)
	if (aKeys.length !== heldKeys(bObj).length) return false
	return aKeys.every((k) => deepEqual(aObj[k], bObj[k]))
}

function formatDraftAge(savedAt: number): string {
	const elapsedMs = Date.now() - savedAt
	const minutes = Math.floor(elapsedMs / 60_000)
	if (minutes < 1) return 'just now'
	if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
	const hours = Math.floor(minutes / 60)
	if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
	return new Date(savedAt).toLocaleString()
}

/**
 * If a sessionStorage draft exists for `filePath` and differs from the freshly fetched
 * content, ask the user whether to restore it. Returns the (possibly overridden) frontmatter
 * and content. The `isDirty` flag indicates whether the result came from a recovered draft.
 */
async function maybeRecoverDraft(
	filePath: string,
	fetchedFrontmatter: Record<string, unknown>,
	fetchedContent: string,
): Promise<{ frontmatter: Record<string, unknown>; content: string; isDirty: boolean }> {
	const draft = loadMarkdownDraft(filePath)
	if (!draft) return { frontmatter: fetchedFrontmatter, content: fetchedContent, isDirty: false }

	const sameContent = draft.content === fetchedContent
	const sameFrontmatter = deepEqual(draft.frontmatter, fetchedFrontmatter)
	if (sameContent && sameFrontmatter) {
		clearMarkdownDraft(filePath)
		return { frontmatter: fetchedFrontmatter, content: fetchedContent, isDirty: false }
	}

	const recover = await showConfirmDialog({
		title: 'Recover unsaved changes?',
		message: `An unsaved draft from ${formatDraftAge(draft.savedAt)} exists for this entry. Recover it, or discard?`,
		confirmLabel: 'Recover draft',
		cancelLabel: 'Discard',
		variant: 'warning',
	})

	if (recover) {
		return { frontmatter: draft.frontmatter, content: draft.content, isDirty: true }
	}
	clearMarkdownDraft(filePath)
	return { frontmatter: fetchedFrontmatter, content: fetchedContent, isDirty: false }
}

/**
 * Open the current page's collection entry: in the host's entry editor when the host edits
 * entries (`openEntriesInParent`), otherwise in the in-page markdown editor. Resolves `false`
 * when there is no entry to open here, or the widget may not edit.
 */
export async function openCurrentPageEntry(): Promise<boolean> {
	const entry = currentPageCollection.value
	if (entry && handOverPageEntry(entry, () => true)) return true
	if (!isInlineEditingEnabled.value) return false
	return openMarkdownEditorForCurrentPage()
}

/**
 * Open the markdown editor for the current page's collection entry.
 * Refreshes the manifest first to ensure we have the latest content.
 */
export function openMarkdownEditorForCurrentPage(): Promise<boolean> {
	return openPageEntryInMarkdownEditor(() => true)
}

/**
 * Reopen the current page's entry after a reload, for a markdown draft or an entry navigation
 * left in this session. When the host edits the entry it is handed over only for its own draft or
 * a navigation to it: a draft of another file is no reason to open the host's editor.
 */
export function restoreCurrentPageEntry(): Promise<boolean> {
	return openPageEntryInMarkdownEditor(entry => hasPendingEntryNavigation() || loadMarkdownDraft(entry.sourcePath) !== null)
}

/**
 * When the host edits this entry, hand it over instead of opening it here — posted only when
 * `wanted` — and drop the draft and entry navigation that would reopen it on the next load: the
 * markdown editor never shows this entry again, and the host's editor does not read them.
 * Returns whether the host edits the entry.
 */
function handOverPageEntry(entry: CollectionEntry, wanted: (entry: CollectionEntry) => boolean): boolean {
	if (!opensEntriesInParent.value) return false
	const handover = buildOpenEntryMessage(entry, manifest.value, window.location.pathname)
	if (!handover) return false
	if (wanted(entry)) postToParent(handover)
	clearMarkdownDraft(entry.sourcePath)
	loadPendingEntryNavigation()
	return true
}

/**
 * The markdown editor holds an entry the host now edits (`openEntriesInParent` arrived after it
 * opened): hand the entry to the host and close the editor.
 */
export function handOverMarkdownEditor(): void {
	const { isOpen, mode, currentPage } = markdownEditorState.value
	if (!isOpen || mode !== 'edit' || !currentPage?.filePath) return
	const handover = buildOpenEntryMessageForFile(manifest.value, currentPage.filePath, window.location.pathname)
	if (!handover) return
	postToParent(handover)
	clearMarkdownDraft(currentPage.filePath)
	loadPendingEntryNavigation()
	resetMarkdownEditorState()
}

/** Whether new entries of this collection are left to the host, which edits its entries. */
export function createsEntriesInHost(definition: CollectionDefinition): boolean {
	return opensEntriesInParent.value && isEditedInHost(definition)
}

/** Resolves when no save of the page runs. */
async function pageSaveEnd(): Promise<void> {
	while (isSaving.value) {
		await new Promise<void>(resolve => {
			const stop = isSaving.subscribe(saving => {
				if (saving) return
				stop()
				resolve()
			})
		})
	}
}

/**
 * The entry's file as no running save of the page is about to change it: the Markdown editor sends the whole
 * entry back, so with one read before the save wrote it, it would undo the save.
 */
export async function readSavedEntry(apiBase: string, filePath: string): ReturnType<typeof getMarkdownContent> {
	let isOld = false
	const stop = isSaving.subscribe(saving => {
		if (saving) isOld = true
	})
	try {
		for (;;) {
			await pageSaveEnd()
			isOld = false
			const entry = await getMarkdownContent(apiBase, filePath)
			if (!isOld) return entry
		}
	} finally {
		stop()
	}
}

async function openPageEntryInMarkdownEditor(wanted: (entry: CollectionEntry) => boolean): Promise<boolean> {
	if (isSaving.value) await pageSaveEnd()
	// Refresh manifest to get the latest content
	try {
		await loadManifest()
	} catch (err) {
		console.error('[CMS] Failed to refresh manifest:', err)
		// Continue with current manifest if refresh fails
	}

	const collection = currentPageCollection.value
	if (!collection) {
		return false
	}

	// Fetch the actual markdown content via the API to get properly parsed frontmatter.
	// The manifest's naive YAML parsing corrupts block scalars (e.g. `description: >-`).
	let frontmatter: Record<string, unknown>
	let content: string
	try {
		const result = await readSavedEntry(config.value.apiBase, collection.sourcePath)
		if (result) {
			frontmatter = result.frontmatter as Record<string, unknown>
			content = result.content
		} else {
			throw new Error('API returned null')
		}
	} catch {
		// Fall back to manifest data if the API call fails
		frontmatter = {}
		for (const [key, data] of Object.entries(collection.frontmatter)) {
			frontmatter[key] = parseFrontmatterValue(data.value)
		}
		content = collection.body
	}

	// Look up collection definition for schema-aware field rendering
	const collectionDefinition = manifest.value.collectionDefinitions?.[collection.collectionName]

	// The host's features arrive after `cms-ready`, so it may take over entry editing while this
	// loads, before or while the draft prompt is up.
	if (handOverPageEntry(collection, wanted)) return true
	// An editor opened while this loaded can hold unsaved text: it stays.
	if (isMarkdownEditorOpen.value) return true
	const recovered = await maybeRecoverDraft(collection.sourcePath, frontmatter, content)
	if (handOverPageEntry(collection, wanted)) return true
	if (isMarkdownEditorOpen.value) return true
	if (!isInlineEditingEnabled.value) return false

	markdownEditorState.value = {
		isOpen: true,
		currentPage: {
			filePath: collection.sourcePath,
			slug: collection.collectionSlug,
			frontmatter: recovered.frontmatter as import('./types.ts').BlogFrontmatter,
			content: recovered.content,
			isDirty: recovered.isDirty,
		},
		activeElementId: collection.wrapperId ?? null,
		mode: 'edit',
		collectionDefinition,
	}
	return true
}

/**
 * Open the markdown editor in "create" mode for a new page in the given collection.
 * Builds initial frontmatter from the collection's field definitions.
 */
export function openMarkdownEditorForNewPage(
	collectionName: string,
	collectionDefinition: CollectionDefinition,
): void {
	// No message hands the host a new entry; its entry editor creates them.
	if (createsEntriesInHost(collectionDefinition)) return
	// Built in cms-core so `nua check`, which predicts this write, cannot drift from it.
	// It skips `title` (the header field owns it) and hidden fields (nothing can fill them in).
	const initialFrontmatter = newEntryFrontmatter(collectionDefinition.fields)

	markdownEditorState.value = {
		isOpen: true,
		currentPage: {
			filePath: '',
			slug: '',
			frontmatter: { title: '', ...initialFrontmatter },
			content: '',
			isDirty: false,
		},
		activeElementId: null,
		mode: 'create',
		collectionDefinition,
		createOptions: {
			collectionName,
			collectionDefinition,
		},
	}
}

// ============================================================================
// Media Library State Mutations
// ============================================================================

export function setMediaLibraryOpen(open: boolean): void {
	mediaLibraryState.value = { ...mediaLibraryState.value, isOpen: open }
}

export function setMediaLibrarySelectedItem(item: MediaItem | null): void {
	mediaLibraryState.value = { ...mediaLibraryState.value, selectedItem: item }
}

export function setMediaLibraryInsertCallback(
	callback: ((url: string, alt: string) => void) | null,
): void {
	mediaLibraryState.value = { ...mediaLibraryState.value, insertCallback: callback }
}

export function openMediaLibraryWithCallback(
	callback: (url: string, alt: string) => void,
	uploadContext?: MediaUploadContext,
	accept?: string,
): void {
	mediaLibraryState.value = {
		...mediaLibraryState.value,
		isOpen: true,
		insertCallback: callback,
		uploadContext: uploadContext ?? null,
		accept: accept ?? null,
	}
}

export function resetMediaLibraryState(): void {
	mediaLibraryState.value = createInitialMediaLibraryState()
}

// ============================================================================
// Create Page State Mutations
// ============================================================================

export function setCreatePageOpen(open: boolean): void {
	createPageState.value = { ...createPageState.value, isOpen: open, mode: 'pick' }
}

export function setCreatePageMode(mode: CreatePageState['mode']): void {
	createPageState.value = { ...createPageState.value, mode }
}

export function setCreatingPage(creating: boolean): void {
	createPageState.value = { ...createPageState.value, isCreating: creating }
}

export function setSelectedCollection(collection: string | null): void {
	createPageState.value = { ...createPageState.value, selectedCollection: collection }
}

export function resetCreatePageState(): void {
	createPageState.value = createInitialCreatePageState()
}

// ============================================================================
// Delete Page State Mutations
// ============================================================================

export function openDeletePageDialog(page: { pathname: string; title?: string }): void {
	deletePageState.value = {
		...createInitialDeletePageState(),
		isOpen: true,
		targetPage: page,
	}
}

export function setDeletePageRedirectTo(redirectTo: string): void {
	deletePageState.value = { ...deletePageState.value, redirectTo }
}

export function setDeletePageCreateRedirect(createRedirect: boolean): void {
	deletePageState.value = { ...deletePageState.value, createRedirect }
}

export function setDeletingPage(isDeleting: boolean): void {
	deletePageState.value = { ...deletePageState.value, isDeleting }
}

export function resetDeletePageState(): void {
	deletePageState.value = createInitialDeletePageState()
}

// ============================================================================
// Redirects Manager State Mutations
// ============================================================================

export function openRedirectsManager(): void {
	redirectsManagerState.value = { ...createInitialRedirectsManagerState(), isOpen: true, isLoading: true }
}

export function setRedirectsManagerRules(rules: RedirectsManagerState['rules']): void {
	redirectsManagerState.value = { ...redirectsManagerState.value, rules, isLoading: false }
}

export function setRedirectsManagerEditing(index: number | null): void {
	redirectsManagerState.value = { ...redirectsManagerState.value, editingIndex: index }
}

export function closeRedirectsManager(): void {
	redirectsManagerState.value = createInitialRedirectsManagerState()
}

// ============================================================================
// Collections Browser State Mutations
// ============================================================================

export function openCollectionsBrowser(): void {
	collectionsBrowserState.value = { isOpen: true, selectedCollection: null }
}

export function selectBrowserCollection(name: string | null): void {
	collectionsBrowserState.value = { ...collectionsBrowserState.value, selectedCollection: name }
}

export function closeCollectionsBrowser(): void {
	collectionsBrowserState.value = createInitialCollectionsBrowserState()
}

let lastEntryOpening = 0

/**
 * Open the markdown editor for an existing collection entry.
 * Fetches markdown content via the API and opens in edit mode.
 */
export async function openMarkdownEditorForEntry(
	collectionName: string,
	slug: string,
	sourcePath: string,
	collectionDefinition: CollectionDefinition,
): Promise<void> {
	const handover = opensEntriesInParent.value ? buildOpenEntryMessageForFile(manifest.value, sourcePath, window.location.pathname) : undefined
	if (handover) {
		postToParent(handover)
		return
	}

	// Not before a running save of the page ends: nothing may be typed over an entry that is not loaded yet.
	// The last entry asked for opens then, unless an editor was opened meanwhile: it can hold unsaved text.
	const opening = ++lastEntryOpening
	if (isSaving.value) {
		await pageSaveEnd()
		if (opening !== lastEntryOpening || isMarkdownEditorOpen.value) return
	}

	// Open the editor immediately with placeholder content so the modal
	// transition feels seamless — content streams in once fetched.
	markdownEditorState.value = {
		isOpen: true,
		currentPage: {
			filePath: sourcePath,
			slug,
			frontmatter: {},
			content: '',
			isDirty: false,
		},
		activeElementId: null,
		mode: 'edit',
		collectionDefinition,
	}

	// Guard against late responses: if the user closed the modal or navigated
	// to a different entry while the fetch was in-flight, drop the result.
	const isStillTargeted = () => markdownEditorState.value.currentPage?.filePath === sourcePath

	let frontmatter: Record<string, unknown>
	let content: string

	try {
		const result = await readSavedEntry(config.value.apiBase, sourcePath)
		if (!isStillTargeted()) return
		if (!result) {
			resetMarkdownEditorState()
			showToast(`Could not load entry: ${slug}`, 'error')
			return
		}
		frontmatter = result.frontmatter
		content = result.content
	} catch (err) {
		console.error('[CMS] Failed to fetch markdown content for entry:', err)
		if (!isStillTargeted()) return
		resetMarkdownEditorState()
		showToast(`Could not load entry: ${slug}`, 'error')
		return
	}

	const recovered = await maybeRecoverDraft(sourcePath, frontmatter, content)
	if (!isStillTargeted()) return

	markdownEditorState.value = {
		...markdownEditorState.value,
		currentPage: {
			filePath: sourcePath,
			slug,
			frontmatter: recovered.frontmatter,
			content: recovered.content,
			isDirty: recovered.isDirty,
		},
	}
}

// ============================================================================
// Color Editor State Mutations
// ============================================================================

export function setColorEditorOpen(open: boolean): void {
	colorEditorState.value = { ...colorEditorState.value, isOpen: open }
}

export function setColorEditorTarget(elementId: string | null, rect: DOMRect | null): void {
	colorEditorState.value = {
		...colorEditorState.value,
		targetElementId: elementId,
		targetRect: rect,
	}
}

export function openColorEditor(elementId: string, rect: DOMRect): void {
	// Close attribute editor when opening color editor
	attributeEditorState.value = createInitialAttributeEditorState()

	colorEditorState.value = {
		isOpen: true,
		targetElementId: elementId,
		targetRect: rect,
	}
}

export function closeColorEditor(): void {
	colorEditorState.value = createInitialColorEditorState()
}

export function resetColorEditorState(): void {
	colorEditorState.value = createInitialColorEditorState()
}

// ============================================================================
// Confirm Dialog State Mutations
// ============================================================================

export interface ShowConfirmOptions {
	title?: string
	message: string
	confirmLabel?: string
	cancelLabel?: string
	variant?: 'danger' | 'warning' | 'info'
}

export function showConfirmDialog(
	options: ShowConfirmOptions,
): Promise<boolean> {
	return new Promise((resolve) => {
		confirmDialogState.value = {
			isOpen: true,
			title: options.title ?? STRINGS.dialog.defaults.title,
			message: options.message,
			confirmLabel: options.confirmLabel ?? STRINGS.dialog.defaults.confirm,
			cancelLabel: options.cancelLabel ?? STRINGS.dialog.defaults.cancel,
			variant: options.variant ?? 'info',
			onConfirm: () => {
				closeConfirmDialog()
				resolve(true)
			},
			onCancel: () => {
				closeConfirmDialog()
				resolve(false)
			},
		}
	})
}

export function closeConfirmDialog(): void {
	confirmDialogState.value = createInitialConfirmDialogState()
}

// ============================================================================
// Settings State Mutations
// ============================================================================

export function setShowEditableHighlights(show: boolean): void {
	settings.value = { ...settings.value, showEditableHighlights: show }
}

export function toggleShowEditableHighlights(): void {
	settings.value = { ...settings.value, showEditableHighlights: !settings.value.showEditableHighlights }
}

export function updateSettings(update: Partial<CmsSettings>): void {
	settings.value = { ...settings.value, ...update }
}

export function resetSettings(): void {
	settings.value = createInitialSettings()
}

// ============================================================================
// SEO Editor State Mutations
// ============================================================================

export function setSeoEditorOpen(open: boolean): void {
	seoEditorState.value = { ...seoEditorState.value, isOpen: open }
}

export function openSeoEditor(): void {
	seoEditorState.value = { isOpen: true }
}

export function closeSeoEditor(): void {
	seoEditorState.value = createInitialSeoEditorState()
}

export function resetSeoEditorState(): void {
	seoEditorState.value = createInitialSeoEditorState()
	pendingSeoChanges.value = new Map()
}

// ============================================================================
// Attribute Editor State Mutations
// ============================================================================

export function setAttributeEditorOpen(open: boolean): void {
	attributeEditorState.value = { ...attributeEditorState.value, isOpen: open }
}

export function setAttributeEditorTarget(elementId: string | null, rect: DOMRect | null): void {
	attributeEditorState.value = {
		...attributeEditorState.value,
		targetElementId: elementId,
		targetRect: rect,
	}
}

export function openAttributeEditor(elementId: string, rect: DOMRect): void {
	// Close color editor when opening attribute editor
	colorEditorState.value = createInitialColorEditorState()

	// Ensure pending attribute change exists for this element
	if (!pendingAttributeChanges.value.has(elementId)) {
		const manifestEntry = manifest.value.entries[elementId]
		if (manifestEntry?.attributes && Object.keys(manifestEntry.attributes).length > 0) {
			// Deep copy the flat attributes map
			const originalAttributes: Record<string, import('./types.ts').Attribute> = {}
			const newAttributes: Record<string, import('./types.ts').Attribute> = {}
			for (const [key, attr] of Object.entries(manifestEntry.attributes)) {
				originalAttributes[key] = { ...attr }
				newAttributes[key] = { ...attr }
			}

			// Find the element in the DOM
			const element = document.querySelector(`[data-cms-id="${elementId}"]`) as HTMLElement | null

			if (element) {
				const newMap = new Map(pendingAttributeChanges.value)
				newMap.set(elementId, {
					element,
					cmsId: elementId,
					originalAttributes,
					newAttributes,
					isDirty: false,
				})
				pendingAttributeChanges.value = newMap
			}
		}
	}

	attributeEditorState.value = {
		isOpen: true,
		targetElementId: elementId,
		targetRect: rect,
	}
}

export function closeAttributeEditor(): void {
	attributeEditorState.value = createInitialAttributeEditorState()
}

export function resetAttributeEditorState(): void {
	attributeEditorState.value = createInitialAttributeEditorState()
	pendingAttributeChanges.value = new Map()
}

// ============================================================================
// Toast Mutations
// ============================================================================

export function showToast(message: string, type: ToastType = 'info', copyText = ''): string {
	const id = `toast-${++toastIdCounter}`
	toasts.value = [...toasts.value, { id, message, type, ...(copyText && { copyText }) }]
	return id
}

export function removeToast(id: string): void {
	toasts.value = toasts.value.filter((t) => t.id !== id)
}

// ============================================================================
// Config Mutations
// ============================================================================

export function setConfig(newConfig: CmsConfig): void {
	config.value = newConfig
}

export function setFeatures(features: CmsConfig['features']): void {
	const current = config.value.features
	const next = { ...current, ...features }
	// Bail out when nothing actually changes, to avoid re-triggering effects. Every flag is
	// compared, so a flag added later cannot be dropped here by being left off a list.
	const before = new Map(Object.entries({ ...current }))
	if (Object.entries(next).every(([flag, value]) => before.get(flag) === value)) return
	config.value = { ...config.value, features: next }
}

// ============================================================================
// Change Navigation Mutations
// ============================================================================

export function navigateToNextChange(): void {
	const elements = allDirtyElements.value
	if (elements.length === 0) return

	const nextIndex = (changeNavigationIndex.value + 1) % elements.length
	changeNavigationIndex.value = nextIndex

	const target = elements[nextIndex]
	if (!target?.element) return

	target.element.scrollIntoView({ behavior: 'smooth', block: 'center' })

	if (target.type === 'text') {
		target.element.focus()
	}
	setCurrentEditingId(target.cmsId)
}

export function resetChangeNavigationIndex(): void {
	changeNavigationIndex.value = 0
}

// ============================================================================
// Legacy Compatibility Layer
// ============================================================================

/**
 * Get a snapshot of the current state for legacy code paths.
 * Prefer using individual signals directly when possible.
 */
export function getStateSnapshot(): EditorState {
	return {
		isEnabled: isEnabled.value,
		isEditing: isEditing.value,
		showingOriginal: showingOriginal.value,
		currentEditingId: currentEditingId.value,
		currentComponentId: currentComponentId.value,
		pendingChanges: pendingChanges.value,
		pendingComponentChanges: pendingComponentChanges.value,
		pendingInserts: pendingInserts.value,
		manifest: manifest.value,
		blockEditor: blockEditorState.value,
	}
}

/**
 * Batch multiple state updates for performance.
 * Use this when updating multiple signals at once.
 */
export { batch }

/**
 * Reset all state to initial values.
 */
export function resetAllState(): void {
	batch(() => {
		isEnabled.value = false
		isEditing.value = false
		forgetPageShown()
		seoSentOnVisit = null
		showingOriginal.value = false
		currentEditingId.value = null
		currentComponentId.value = null
		for (const entry of Object.values(changeRegistry)) {
			entry.mapSignal.value = new Map()
		}
		// Non-dirty-tracked maps still cleared individually
		pendingComponentChanges.value = new Map()
		pendingInserts.value = new Map()
		manifest.value = { entries: {}, components: {}, componentDefinitions: {} }
		blockEditorState.value = createInitialBlockEditorState()
		markdownEditorState.value = createInitialMarkdownEditorState()
		mediaLibraryState.value = createInitialMediaLibraryState()
		createPageState.value = createInitialCreatePageState()
		deletePageState.value = createInitialDeletePageState()
		redirectsManagerState.value = createInitialRedirectsManagerState()
		collectionsBrowserState.value = createInitialCollectionsBrowserState()
		colorEditorState.value = createInitialColorEditorState()
		confirmDialogState.value = createInitialConfirmDialogState()
		seoEditorState.value = createInitialSeoEditorState()
		attributeEditorState.value = createInitialAttributeEditorState()
		listLinkEditor.value = null
		toasts.value = []
	})
}
