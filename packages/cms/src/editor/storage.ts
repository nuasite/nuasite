import { STORAGE_KEYS } from './constants.ts'
import { originOf } from './edit-origins.ts'
import { shownPagePath } from './shown-page.ts'
import type {
	CmsSettings,
	EditPlace,
	PendingAttributeChange,
	PendingBackgroundImageChange,
	PendingChange,
	PendingColorChange,
	PendingImageChange,
	SavedAttributeEdits,
	SavedBackgroundImageEdits,
	SavedColorEdits,
	SavedEdits,
	SavedImageEdits,
	StoredForSource,
} from './types.ts'

// ============================================================================
// JSON-based storage helpers — all browser-storage access in this module
// goes through these so the try/catch + console.warn pattern lives in one place.
// ============================================================================

function readJson<T>(storage: Storage, key: string, fallback: T, label: string): T {
	try {
		const raw = storage.getItem(key)
		return raw === null ? fallback : (JSON.parse(raw) as T)
	} catch (e) {
		console.warn(`[CMS] ${label}:`, e)
		return fallback
	}
}

/** Returns whether the value was written: the storage can be full. */
function writeJson(storage: Storage, key: string, value: unknown, label: string): boolean {
	try {
		storage.setItem(key, JSON.stringify(value))
		return true
	} catch (e) {
		console.warn(`[CMS] ${label}:`, e)
		return false
	}
}

function removeKey(storage: Storage, key: string, label: string): void {
	try {
		storage.removeItem(key)
	} catch (e) {
		console.warn(`[CMS] ${label}:`, e)
	}
}

/**
 * The key a page's unsaved edits are stored under. Element IDs start again on every page, so edits kept
 * under one key would come back on another page, on whatever element has the same ID there.
 */
export function pageKey(key: string): string {
	return `${key}:${shownPagePath()}`
}

function collectDirtyEdits<C, E>(
	pendingChanges: Map<string, C>,
	pickFields: (change: C) => E,
	isDirty: (change: C) => boolean,
): Record<string, E & StoredForSource> {
	const edits: Record<string, E & StoredForSource> = {}
	pendingChanges.forEach((change, cmsId) => {
		if (!isDirty(change)) return
		const sourcePath = originOf(cmsId)?.entry.sourcePath
		const place = editPlaces.get(cmsId)
		edits[cmsId] = { ...pickFields(change), ...(sourcePath && { sourcePath }), ...(place && { place }) }
	})
	return edits
}

/** The places of the page's elements, stored with each edit (see `stored-edits.ts`). */
let editPlaces: ReadonlyMap<string, EditPlace> = new Map()

export function setEditPlaces(places: ReadonlyMap<string, EditPlace>): void {
	editPlaces = places
}

// ============================================================================
// Text Edits
// ============================================================================

export function saveEditsToStorage(pendingChanges: Map<string, PendingChange>): void {
	const edits = collectDirtyEdits(pendingChanges, (c) => ({
		originalText: c.originalText,
		newText: c.newText,
		currentHTML: c.currentHTML,
		hasStyledContent: c.hasStyledContent,
	}), (c) => c.isDirty)
	writeJson(sessionStorage, pageKey(STORAGE_KEYS.PENDING_EDITS), edits, 'Failed to save edits to storage')
}

export function loadEditsFromStorage(): SavedEdits {
	return readJson<SavedEdits>(sessionStorage, pageKey(STORAGE_KEYS.PENDING_EDITS), {}, 'Failed to load edits from storage')
}

export function clearEditsFromStorage(): void {
	removeKey(sessionStorage, pageKey(STORAGE_KEYS.PENDING_EDITS), 'Failed to clear edits from storage')
}

// ============================================================================
// Image Edits
// ============================================================================

export function saveImageEditsToStorage(pendingImageChanges: Map<string, PendingImageChange>): void {
	const edits = collectDirtyEdits(pendingImageChanges, (c) => ({
		originalSrc: c.originalSrc,
		newSrc: c.newSrc,
		originalAlt: c.originalAlt,
		newAlt: c.newAlt,
		originalSrcSet: c.originalSrcSet,
	}), (c) => c.isDirty)
	writeJson(sessionStorage, pageKey(STORAGE_KEYS.PENDING_IMAGE_EDITS), edits, 'Failed to save image edits to storage')
}

export function loadImageEditsFromStorage(): SavedImageEdits {
	return readJson<SavedImageEdits>(
		sessionStorage,
		pageKey(STORAGE_KEYS.PENDING_IMAGE_EDITS),
		{},
		'Failed to load image edits from storage',
	)
}

export function clearImageEditsFromStorage(): void {
	removeKey(sessionStorage, pageKey(STORAGE_KEYS.PENDING_IMAGE_EDITS), 'Failed to clear image edits from storage')
}

// ============================================================================
// Color Edits
// ============================================================================

export function saveColorEditsToStorage(pendingColorChanges: Map<string, PendingColorChange>): void {
	const edits = collectDirtyEdits(pendingColorChanges, (c) => ({
		originalClasses: c.originalClasses,
		newClasses: c.newClasses,
	}), (c) => c.isDirty)
	writeJson(sessionStorage, pageKey(STORAGE_KEYS.PENDING_COLOR_EDITS), edits, 'Failed to save color edits to storage')
}

export function loadColorEditsFromStorage(): SavedColorEdits {
	return readJson<SavedColorEdits>(
		sessionStorage,
		pageKey(STORAGE_KEYS.PENDING_COLOR_EDITS),
		{},
		'Failed to load color edits from storage',
	)
}

export function clearColorEditsFromStorage(): void {
	removeKey(sessionStorage, pageKey(STORAGE_KEYS.PENDING_COLOR_EDITS), 'Failed to clear color edits from storage')
}

// ============================================================================
// Attribute Edits
// ============================================================================

export function saveAttributeEditsToStorage(pendingAttributeChanges: Map<string, PendingAttributeChange>): void {
	const edits = collectDirtyEdits(pendingAttributeChanges, (c) => ({
		originalAttributes: c.originalAttributes,
		newAttributes: c.newAttributes,
	}), (c) => c.isDirty)
	writeJson(sessionStorage, pageKey(STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS), edits, 'Failed to save attribute edits to storage')
}

export function loadAttributeEditsFromStorage(): SavedAttributeEdits {
	return readJson<SavedAttributeEdits>(
		sessionStorage,
		pageKey(STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS),
		{},
		'Failed to load attribute edits from storage',
	)
}

export function clearAttributeEditsFromStorage(): void {
	removeKey(sessionStorage, pageKey(STORAGE_KEYS.PENDING_ATTRIBUTE_EDITS), 'Failed to clear attribute edits from storage')
}

// ============================================================================
// Background Image Edits
// ============================================================================

export function saveBgImageEditsToStorage(pendingBgImageChanges: Map<string, PendingBackgroundImageChange>): void {
	const edits = collectDirtyEdits(pendingBgImageChanges, (c) => ({
		originalBgImageClass: c.originalBgImageClass,
		newBgImageClass: c.newBgImageClass,
		originalBgSize: c.originalBgSize,
		newBgSize: c.newBgSize,
		originalBgPosition: c.originalBgPosition,
		newBgPosition: c.newBgPosition,
		originalBgRepeat: c.originalBgRepeat,
		newBgRepeat: c.newBgRepeat,
	}), (c) => c.isDirty)
	writeJson(sessionStorage, pageKey(STORAGE_KEYS.PENDING_BG_IMAGE_EDITS), edits, 'Failed to save bg image edits to storage')
}

export function loadBgImageEditsFromStorage(): SavedBackgroundImageEdits {
	return readJson<SavedBackgroundImageEdits>(
		sessionStorage,
		pageKey(STORAGE_KEYS.PENDING_BG_IMAGE_EDITS),
		{},
		'Failed to load bg image edits from storage',
	)
}

export function clearBgImageEditsFromStorage(): void {
	removeKey(sessionStorage, pageKey(STORAGE_KEYS.PENDING_BG_IMAGE_EDITS), 'Failed to clear bg image edits from storage')
}

/** Forget the stored text and image edits of these elements, keeping the rest. */
export function removeStoredEdits(cmsIds: ReadonlySet<string>): void {
	removeStoredEditsOf(STORAGE_KEYS.PENDING_EDITS, cmsIds)
	removeStoredEditsOf(STORAGE_KEYS.PENDING_IMAGE_EDITS, cmsIds)
}

/** Store these edits as all the page has under one storage key. Returns whether they were written. */
export function writeStoredEdits(storageKey: string, edits: Record<string, StoredForSource>): boolean {
	return writeJson(sessionStorage, pageKey(storageKey), edits, 'Failed to save edits to storage')
}

/** Forget the edits one storage key of the page holds of these elements. */
function removeStoredEditsOf(storageKey: string, cmsIds: ReadonlySet<string>): void {
	const edits = readJson<Record<string, unknown>>(sessionStorage, pageKey(storageKey), {}, 'Failed to load edits from storage')
	const kept = Object.fromEntries(Object.entries(edits).filter(([cmsId]) => !cmsIds.has(cmsId)))
	writeJson(sessionStorage, pageKey(storageKey), kept, 'Failed to save edits to storage')
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/**
 * The edits an editor before 0.73 stored: its keys do not say of which page (see `earlier-edits.ts`). One without
 * these texts and sets of values is damaged and kept apart: it would stop every start of the editor. What cannot be
 * read as edits at all is one damaged edit without an ID.
 */
export function readEarlierEdits<E extends object>(
	storageKey: string,
	text: readonly string[],
	values: readonly string[] = [],
): { whole: E; damaged: Record<string, unknown> } {
	const isWhole = (edit: unknown) =>
		isRecord(edit) && text.every(name => typeof edit[name] === 'string')
		&& values.every(name => {
			const set = edit[name]
			return isRecord(set) && Object.values(set).every(value => isRecord(value) && typeof value.value === 'string')
		})
	const edits = Object.entries(readEarlierRecord(storageKey))
	return {
		whole: Object.fromEntries(edits.filter(([, edit]) => isWhole(edit))) as E,
		damaged: Object.fromEntries(edits.filter(([, edit]) => edit !== null && !isWhole(edit))),
	}
}

function readEarlierRecord(storageKey: string): Record<string, unknown> {
	let raw: string | null = null
	try {
		raw = sessionStorage.getItem(storageKey)
		const edits: unknown = JSON.parse(raw ?? 'null')
		return isRecord(edits) ? edits : edits === null ? {} : { '': edits }
	} catch (e) {
		console.warn('[CMS] Failed to load edits of an earlier editor:', e)
		return raw ? { '': raw } : {}
	}
}

/** Leave only these edits under the key of an earlier editor. Without any, the key is removed. */
export function writeEarlierEdits(storageKey: string, edits: object): void {
	if (Object.keys(edits).length > 0) writeJson(sessionStorage, storageKey, edits, 'Failed to keep edits of an earlier editor')
	else removeKey(sessionStorage, storageKey, 'Failed to clear edits of an earlier editor')
}

// ============================================================================
// Settings
// ============================================================================

export function saveSettingsToStorage(settings: CmsSettings): void {
	writeJson(localStorage, STORAGE_KEYS.SETTINGS, settings, 'Failed to save settings to storage')
}

export function loadSettingsFromStorage(): CmsSettings | null {
	return readJson<CmsSettings | null>(localStorage, STORAGE_KEYS.SETTINGS, null, 'Failed to load settings from storage')
}

export function clearSettingsFromStorage(): void {
	removeKey(localStorage, STORAGE_KEYS.SETTINGS, 'Failed to clear settings from storage')
}

// ============================================================================
// Pending Entry Navigation (for navigating to a collection entry page and auto-opening editor)
// ============================================================================

export interface PendingEntryNavigation {
	collectionName: string
	slug: string
	sourcePath: string
	pathname: string
}

export function savePendingEntryNavigation(entry: PendingEntryNavigation): void {
	writeJson(sessionStorage, STORAGE_KEYS.PENDING_ENTRY_NAVIGATION, entry, 'Failed to save pending entry navigation')
}

export function hasPendingEntryNavigation(): boolean {
	const entry = readJson<PendingEntryNavigation | null>(
		sessionStorage,
		STORAGE_KEYS.PENDING_ENTRY_NAVIGATION,
		null,
		'Failed to load pending entry navigation',
	)
	return !!entry && window.location.pathname === entry.pathname
}

export function loadPendingEntryNavigation(): PendingEntryNavigation | null {
	const entry = readJson<PendingEntryNavigation | null>(
		sessionStorage,
		STORAGE_KEYS.PENDING_ENTRY_NAVIGATION,
		null,
		'Failed to load pending entry navigation',
	)
	if (!entry || window.location.pathname !== entry.pathname) return null
	removeKey(sessionStorage, STORAGE_KEYS.PENDING_ENTRY_NAVIGATION, 'Failed to clear pending entry navigation')
	return entry
}

// ============================================================================
// Editing State (persist edit mode across HMR/refresh)
// ============================================================================

export function saveEditingState(isEditing: boolean): void {
	if (isEditing) {
		writeJson(sessionStorage, STORAGE_KEYS.IS_EDITING, true, 'Failed to save editing state')
	} else {
		removeKey(sessionStorage, STORAGE_KEYS.IS_EDITING, 'Failed to clear editing state')
	}
}

export function loadEditingState(): boolean {
	return readJson<boolean>(sessionStorage, STORAGE_KEYS.IS_EDITING, false, 'Failed to load editing state')
}

// ============================================================================
// Markdown Drafts (per-file, sessionStorage)
// ============================================================================

export interface MarkdownDraft {
	frontmatter: Record<string, unknown>
	content: string
	savedAt: number
}

interface StoredMarkdownDraft extends MarkdownDraft {
	/** The paths in the frontmatter that hold `undefined`. */
	cleared?: string[][]
}

function clearedPaths(value: unknown, path: string[] = []): string[][] {
	if (value === undefined) return [path]
	return isRecord(value) ? Object.entries(value).flatMap(([key, held]) => clearedPaths(held, [...path, key])) : []
}

function markdownDraftKey(filePath: string): string {
	return `${STORAGE_KEYS.MARKDOWN_DRAFT_PREFIX}${filePath}`
}

export function saveMarkdownDraft(
	filePath: string,
	frontmatter: Record<string, unknown>,
	content: string,
): void {
	if (!filePath) return
	// JSON drops the `undefined` of a cleared field, and a recovered draft would then leave the old value in the file.
	const cleared = clearedPaths(frontmatter)
	const draft: StoredMarkdownDraft = { frontmatter, content, savedAt: Date.now(), ...(cleared.length > 0 ? { cleared } : {}) }
	writeJson(sessionStorage, markdownDraftKey(filePath), draft, 'Failed to save markdown draft')
}

export function loadMarkdownDraft(filePath: string): MarkdownDraft | null {
	if (!filePath) return null
	const stored = readJson<StoredMarkdownDraft | null>(sessionStorage, markdownDraftKey(filePath), null, 'Failed to load markdown draft')
	if (!stored?.cleared) return stored
	const { cleared, ...draft } = stored
	for (const path of cleared) {
		const holder = path.slice(0, -1).reduce<unknown>((value, key) => isRecord(value) ? value[key] : undefined, draft.frontmatter)
		if (isRecord(holder)) holder[path.at(-1)!] = undefined
	}
	return draft
}

export function clearMarkdownDraft(filePath: string): void {
	if (!filePath) return
	removeKey(sessionStorage, markdownDraftKey(filePath), 'Failed to clear markdown draft')
}

/** True when at least one markdown draft is present in sessionStorage. */
export function hasAnyMarkdownDraft(): boolean {
	try {
		for (let i = 0; i < sessionStorage.length; i++) {
			const key = sessionStorage.key(i)
			if (key?.startsWith(STORAGE_KEYS.MARKDOWN_DRAFT_PREFIX)) return true
		}
		return false
	} catch {
		return false
	}
}

// ============================================================================
// Clear All
// ============================================================================

export function clearAllEditsFromStorage(): void {
	clearEditsFromStorage()
	clearImageEditsFromStorage()
	clearColorEditsFromStorage()
	clearAttributeEditsFromStorage()
	clearBgImageEditsFromStorage()
}
