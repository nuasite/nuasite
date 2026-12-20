import type { CmsOpenEntryMessage } from '../types.ts'
import { fetchManifest, type FieldEdit, fieldEntryKey, getMarkdownContent, readFieldHash, saveBatchChanges, saveFieldEdits } from './api.ts'
import { CSS, TIMING } from './constants.ts'
import {
	cleanupHighlightSystem,
	disableAllInteractiveElements,
	enableAllInteractiveElements,
	findInnermostCmsElement,
	getAllCmsElements,
	getCaretRangeFromPoint,
	getChildCmsElements,
	getEditableHtmlFromElement,
	getEditableTextFromElement,
	initHighlightSystem,
	isEditorClickFor,
	logDebug,
	makeElementEditable,
	makeElementNonEditable,
} from './dom.ts'
import { entryHandoverFor, findOwnerEntry } from './entry-handover.ts'
import { fetchWithTimeout } from './fetch.ts'
import { clearHistory, forgetHistory, isApplyingUndoRedo, recordChange, recordTextChange } from './history.ts'
import { getManifestEntryCount, getMarkedFieldType, hasManifestEntry } from './manifest.ts'
import { postToParent } from './post-message.ts'
import * as signals from './signals.ts'
import {
	clearAllEditsFromStorage,
	loadAttributeEditsFromStorage,
	loadBgImageEditsFromStorage,
	loadColorEditsFromStorage,
	loadEditsFromStorage,
	loadImageEditsFromStorage,
	loadPendingEntryNavigation,
	removeStoredEdits,
	saveAttributeEditsToStorage,
	saveBgImageEditsToStorage,
	saveColorEditsToStorage,
	saveEditingState,
	saveEditsToStorage,
	saveImageEditsToStorage,
} from './storage.ts'
import { STRINGS } from './strings.ts'
import type { Attribute } from './types.ts'
import type {
	AttributeChangePayload,
	ChangePayload,
	CmsConfig,
	CmsManifest,
	ManifestEntry,
	SavedAttributeEdit,
	SavedAttributeEdits,
	SavedBackgroundImageEdits,
	SavedColorEdits,
	SavedEdits,
	SavedImageEdits,
} from './types.ts'

// CSS attribute for markdown content elements
const MARKDOWN_ATTRIBUTE = 'data-cms-markdown'
// CSS attribute for image elements
const IMAGE_ATTRIBUTE = 'data-cms-img'
// CSS attribute for background image elements
const BG_IMAGE_ATTRIBUTE = 'data-cms-bg-img'

/**
 * Inline HTML elements that indicate styled/formatted content.
 * When an element contains these, we need to preserve the HTML structure.
 */
const INLINE_STYLE_ELEMENTS = [
	'strong',
	'b',
	'em',
	'i',
	'u',
	's',
	'strike',
	'del',
	'ins',
	'mark',
	'small',
	'sub',
	'sup',
	'abbr',
	'cite',
	'code',
	'kbd',
	'samp',
	'var',
	'time',
	'dfn',
	'q',
]

// Collapse burst spam (repeated shortcut / paste) into a single toast; long enough to
// merge a burst, short enough that the next deliberate action still explains itself.
const FORMATTING_BLOCKED_TOAST_COOLDOWN_MS = 3000
let lastFormattingBlockedToastAt = 0
let lastLockedToastAt = 0
let lastUnsupportedPasteToastAt = 0

// Signals listener cleanup on stopEditMode. Aborting removes every listener
// attached with { signal } in the current edit session in one shot.
let editModeAbortController: AbortController | null = null

function notifyFormattingBlocked(): void {
	const now = Date.now()
	if (now - lastFormattingBlockedToastAt < FORMATTING_BLOCKED_TOAST_COOLDOWN_MS) {
		return
	}
	lastFormattingBlockedToastAt = now
	signals.showToast(STRINGS.editor.formattingBlocked, 'info')
}

function notifyUnsupportedPaste(): void {
	const now = Date.now()
	if (now - lastUnsupportedPasteToastAt < FORMATTING_BLOCKED_TOAST_COOLDOWN_MS) {
		return
	}
	lastUnsupportedPasteToastAt = now
	signals.showToast(STRINGS.editor.unsupportedPaste, 'info')
}

export function notifyLockedElement(): void {
	const now = Date.now()
	if (now - lastLockedToastAt < FORMATTING_BLOCKED_TOAST_COOLDOWN_MS) {
		return
	}
	lastLockedToastAt = now
	signals.showToast(STRINGS.editor.lockedElement, 'info')
}

/** CMS IDs being located, per edit session (its signal), so repeated clicks share one search. */
const locatingEntries = new WeakMap<AbortSignal, Set<string>>()

/**
 * A locked element has no source location yet. Clicking it asks the server to search the project
 * for one (the page load leaves that search out, see `EditorService.pageManifest`); once found, the
 * element is wired for editing in place, so open dialogs and other edits stay as they are.
 */
function handleLockedClick(event: Event, session: EditSession): void {
	const target = event.currentTarget
	// Its listener outlives a rewire, which removes the lock.
	if (target instanceof HTMLElement && !target.hasAttribute(CSS.LOCKED_ATTRIBUTE)) return
	// A locked text in a link gets this click past the link's guard (see disableAllInteractiveElements),
	// so it keeps the link from navigating and the page's handlers from running.
	event.preventDefault()
	event.stopPropagation()
	const id = target instanceof HTMLElement ? target.getAttribute(CSS.ID_ATTRIBUTE) : null
	const locating = locatingEntries.get(session.signal) ?? new Set<string>()
	locatingEntries.set(session.signal, locating)
	if (id && !locating.has(id)) {
		locating.add(id)
		void locateLockedEntry(id, session)
			.catch(() => {})
			.finally(() => locating.delete(id))
	}
	notifyLockedElement()
}

async function locateLockedEntry(id: string, session: EditSession): Promise<void> {
	// Phase 2 may have placed it since the session fetched its manifest; search only when it has not.
	if (!signals.manifest.value.entries[id]?.sourcePath) {
		const fresh = await fetchManifest(id)
		if (session.signal.aborted) return
		signals.setManifest(fresh)
	}
	const manifest = signals.manifest.value
	if (session.signal.aborted || !manifest.entries[id]?.sourcePath) return

	// Looked up again: an HMR update may have replaced the element while the search ran.
	const el = document.querySelector(`[${CSS.ID_ATTRIBUTE}="${id}"]`)
	if (!(el instanceof HTMLElement) || !el.hasAttribute(CSS.LOCKED_ATTRIBUTE)) return
	el.removeAttribute(CSS.LOCKED_ATTRIBUTE)
	wireElement(el, { ...session, manifest })
	el.focus()
}

/** Test-only: reset toast throttle state between test cases. */
export function _resetToastThrottles(): void {
	lastFormattingBlockedToastAt = 0
	lastLockedToastAt = 0
	lastUnsupportedPasteToastAt = 0
}

// Inline CMS fields are single-line text runs — typed Enter is blocked in `beforeinput`, so
// pasted/dropped line breaks must collapse the same way instead of smuggling newlines past it.
// Matches the source writer's normalization: whitespace around a break collapses into one space.
// U+2028/U+2029 are line terminators too (ECMAScript and Unicode both treat them as such) and
// reach the clipboard from PDFs and older Mac apps, so a CRLF-only pattern would let them past.
const LINE_BREAK_RUN = /[ \t]*[\r\n\u2028\u2029]+[ \t]*/g

export function collapseToSingleLine(text: string): string {
	return text.replace(LINE_BREAK_RUN, ' ')
}

// Uses the Selection/Range API rather than the deprecated document.execCommand('insertText').
export function insertPlainTextAtRange(range: Range, text: string): boolean {
	const singleLine = collapseToSingleLine(text)
	if (!singleLine) return false
	range.deleteContents()
	const textNode = document.createTextNode(singleLine)
	range.insertNode(textNode)
	range.setStartAfter(textNode)
	range.setEndAfter(textNode)
	const selection = window.getSelection()
	if (selection) {
		selection.removeAllRanges()
		selection.addRange(range)
	}
	return true
}

function applyPlainTextInsert(el: HTMLElement, text: string, html: string, range: Range | null, notifyStripped: boolean): void {
	const inserted = range && text ? insertPlainTextAtRange(range, text) : false
	// Dispatch even when only HTML was stripped (no plain text to insert) so downstream
	// state resynchronizes with the intercepted event.
	if (inserted || html) {
		el.dispatchEvent(new Event('input', { bubbles: true }))
	}
	// Only elements that forbid styling treat dropped markup as an error worth surfacing —
	// on styleable elements nearly every clipboard carries a text/html flavor, so a toast
	// here would fire on every ordinary paste.
	if (html && notifyStripped) notifyFormattingBlocked()
}

/**
 * Check if an element contains styled/formatted content (inline text styling).
 * This includes:
 * - Spans with data-cms-styled attribute (Tailwind styled)
 * - Inline HTML elements (strong, b, em, i, etc.)
 */
function hasStyledContent(el: HTMLElement): boolean {
	// Check for spans with explicit styling attribute
	if (el.querySelector('[data-cms-styled]') !== null) {
		return true
	}

	// Check for inline HTML style elements
	const selector = INLINE_STYLE_ELEMENTS.join(', ')
	return el.querySelector(selector) !== null
}

/**
 * Start edit mode - enables inline editing on all CMS elements.
 * Uses signals for state management.
 */
export async function startEditMode(
	config: CmsConfig,
	onStateChange?: () => void,
): Promise<void> {
	signals.setEditing(true)
	saveEditingState(true)
	disableAllInteractiveElements()
	initHighlightSystem()
	onStateChange?.()

	editModeAbortController?.abort()
	editModeAbortController = new AbortController()
	const editModeSignal = editModeAbortController.signal

	const savedEdits = loadEditsFromStorage()
	const savedImageEdits = loadImageEditsFromStorage()
	const savedColorEdits = loadColorEditsFromStorage()
	const savedAttributeEdits = loadAttributeEditsFromStorage()

	// Paint saved edits before awaiting the manifest so slow fetches don't show stale text.
	// The captured pre-paint state is read by the wiring loop later as the pendingChange origin —
	// without it the source writer would search the source file for the already-edited text.
	const preEagerPaintDomState = new Map<string, { html: string; text: string }>()
	for (const [cmsId, edit] of Object.entries(savedEdits)) {
		const el = document.querySelector(`[${CSS.ID_ATTRIBUTE}="${cmsId}"]`) as HTMLElement | null
		if (!el) continue
		// An entry field the host edits is not painted; the wiring loop drops its edit.
		if (entryHandoverFor(el)) continue
		preEagerPaintDomState.set(cmsId, {
			html: el.innerHTML,
			text: getEditableTextFromElement(el),
		})
		if (el.innerHTML !== edit.currentHTML) {
			el.innerHTML = edit.currentHTML
		}
	}

	try {
		const manifest = await fetchManifest()
		signals.setManifest(manifest)
		const entryCount = getManifestEntryCount(manifest)
		logDebug(config.debug, 'Loaded manifest with', entryCount, 'entries')
		fieldBaseHashesLoading = loadFieldBaseHashes(config.apiBase, manifest)
	} catch (err) {
		console.error('[CMS] Failed to load manifest:', err)
		return
	}
	const session: EditSession = {
		config,
		manifest: signals.manifest.value,
		signal: editModeSignal,
		onStateChange,
		savedEdits,
		savedImageEdits,
		savedColorEdits,
		savedAttributeEdits,
		savedBgImageEdits: loadBgImageEditsFromStorage(),
		preEagerPaintDomState,
		handedOver: new Set<string>(),
	}
	const handedOver = session.handedOver
	getAllCmsElements().forEach(el => wireElement(el, session))

	if (handedOver.size > 0) {
		removeStoredEdits(handedOver)
		forgetHistory(handedOver)
	}

	// Check for pending entry navigation (from collections browser cross-page navigation)
	const pendingEntry = loadPendingEntryNavigation()
	if (pendingEntry) {
		const collectionDef = signals.manifest.value.collectionDefinitions?.[pendingEntry.collectionName]
		if (collectionDef) {
			signals.openMarkdownEditorForEntry(
				pendingEntry.collectionName,
				pendingEntry.slug,
				pendingEntry.sourcePath,
				collectionDef,
			)
		}
	}
}

/** The file hash each entry with marked fields on the page was loaded against, by `<collection>/<id>`; see `saveFieldEdits`. */
const fieldBaseHashes = new Map<string, string>()
/** The read of {@link fieldBaseHashes} the page started; a save waits for it, so an edit is not sent before its hash is known. */
let fieldBaseHashesLoading: Promise<void> = Promise.resolve()

/**
 * Entries whose list a control on this page moved, duplicated or removed an item of. The page's item
 * addresses are the old indices until it reloads, so no write for such an entry is sent before that:
 * it would land on whatever item now sits at the index.
 */
const restructuredEntries = new Set<string>()

/** Read the file hash of every entry the page's marked fields and marked lists lie in, once per entry. */
export async function loadFieldBaseHashes(apiBase: string, manifest: CmsManifest): Promise<void> {
	fieldBaseHashes.clear()
	const addressByEntry = new Map<string, string>()
	for (const entry of Object.values(manifest.entries)) {
		if (entry.fieldAddress) addressByEntry.set(fieldEntryKey(entry.fieldAddress), entry.fieldAddress)
	}
	// A list's markers are not manifest entries; a list may be the only thing of its entry on the page.
	for (const list of document.querySelectorAll('[data-nua-list]')) {
		const address = list.getAttribute('data-nua-list')
		if (address?.includes('#') && !addressByEntry.has(fieldEntryKey(address))) addressByEntry.set(fieldEntryKey(address), address)
	}
	await Promise.all(
		[...addressByEntry].filter(([key]) => !restructuredEntries.has(key)).map(async ([key, address]) => {
			const hash = await readFieldHash(apiBase, address)
			if (hash) fieldBaseHashes.set(key, hash)
		}),
	)
}

export type ListItemAction = 'up' | 'down' | 'duplicate' | 'remove'

/**
 * Where a `data-nua-item` element sits: its address, its list's address, its index and the list's length.
 * The index is the file's (from the address), the length what the page renders, so the controls expect
 * the whole list rendered in order; on a slice the server still refuses a move past the list's end.
 */
export function listItemPosition(
	item: HTMLElement,
): { address: string; list: HTMLElement; listAddress: string; index: number; count: number } | null {
	const address = item.getAttribute('data-nua-item')
	const list = item.parentElement?.closest<HTMLElement>('[data-nua-list]')
	const listAddress = list?.getAttribute('data-nua-list')
	if (!address || !list || !listAddress || !address.startsWith(`${listAddress}.`)) return null
	const index = Number(address.slice(listAddress.length + 1))
	if (!Number.isInteger(index) || index < 0) return null
	const own = new RegExp(`^${listAddress.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.\\d+$`)
	const count = [...list.querySelectorAll('[data-nua-item]')].filter(el => own.test(el.getAttribute('data-nua-item') ?? '')).length
	return { address, list, listAddress, index, count }
}

/**
 * Move, duplicate or remove the list item an element marked with `data-nua-item` shows, through
 * the field routes. The index is the page's, so the write carries the hash the page was loaded
 * against: a list changed since is a conflict, never a write to the neighbouring item. Without that
 * hash nothing is written. After a write the page's indices are stale until it reloads, so every
 * later write for the entry is refused until then (the caller reloads the page).
 */
export async function runListItemAction(apiBase: string, item: HTMLElement, action: ListItemAction): Promise<{ success: boolean; error?: string }> {
	const position = listItemPosition(item)
	if (!position) return { success: false, error: 'Not an item of a marked list' }
	const { address, list, listAddress, index, count } = position
	const fallbackFrom = list.closest('[data-nua-fallback]')?.getAttribute('data-nua-fallback') ?? undefined
	await fieldBaseHashesLoading
	const key = fieldEntryKey(listAddress)
	if (restructuredEntries.has(key)) return { success: false, error: 'The list changed; reload the page first' }
	const baseHash = fieldBaseHashes.get(key)
	if (baseHash === undefined) return { success: false, error: `Could not read ${key} when the page loaded; reload and try again` }

	let route: string
	let body: Record<string, unknown>
	if (action === 'up' || action === 'down') {
		const to = action === 'up' ? index - 1 : index + 1
		if (to < 0 || to >= count) return { success: false, error: 'The item is already at that end of the list' }
		route = 'move-item'
		body = { address, index: to }
	} else if (action === 'remove') {
		route = 'remove-item'
		body = { address }
	} else {
		const res = await fetchWithTimeout(`${apiBase}/field?address=${encodeURIComponent(address)}`, { credentials: 'include' })
		const read: { value?: unknown } = res.ok ? await res.json().catch(() => ({})) : {}
		if (!res.ok || read.value === undefined) return { success: false, error: `Could not read ${address}` }
		route = 'add-item'
		body = { address: listAddress, index: index + 1, value: read.value }
	}

	const res = await fetchWithTimeout(`${apiBase}/field/${route}`, {
		method: 'POST',
		credentials: 'include',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ ...body, baseHash, fallbackFrom }),
	})
	const result: { success?: boolean; error?: string; sourceHash?: string } = await res.json().catch(() => ({}))
	if (!res.ok || !result.success) return { success: false, error: result.error ?? `Failed (${res.status})` }
	// Not the new hash: under it the page's old indices would pass as current. A text save of the
	// entry finds no hash either and is refused (`saveFieldEdits`).
	fieldBaseHashes.delete(key)
	restructuredEntries.add(key)
	return { success: true }
}

/** One edit mode session, as wiring an element for editing reads it. */
interface EditSession {
	config: CmsConfig
	manifest: CmsManifest
	/** Aborted when the session ends; every listener wired for it goes with it. */
	signal: AbortSignal
	onStateChange: (() => void) | undefined
	savedEdits: SavedEdits
	savedImageEdits: SavedImageEdits
	savedColorEdits: SavedColorEdits
	savedAttributeEdits: SavedAttributeEdits
	savedBgImageEdits: SavedBackgroundImageEdits
	/** Element content from before the stored edits were painted over it, by CMS ID. */
	preEagerPaintDomState: Map<string, { html: string; text: string }>
	/** Elements handed to the host, whose stored edits the session drops. */
	handedOver: Set<string>
}

/** Make one CMS element editable the way its manifest entry allows, for the session. */
function wireElement(el: HTMLElement, session: EditSession): void {
	const {
		config,
		manifest: currentManifest,
		signal: editModeSignal,
		onStateChange,
		savedEdits,
		savedImageEdits,
		savedColorEdits,
		savedAttributeEdits,
		savedBgImageEdits,
		preEagerPaintDomState,
		handedOver,
	} = session
	const cmsId = el.getAttribute(CSS.ID_ATTRIBUTE)
	if (!cmsId) return

	// Skip component elements - they should not be contentEditable
	// Components are marked with data-cms-component-id and are block-level editable
	if (el.hasAttribute(CSS.COMPONENT_ID_ATTRIBUTE)) {
		logDebug(config.debug, 'Skipping component element:', cmsId)
		makeElementNonEditable(el)
		return
	}

	if (!hasManifestEntry(currentManifest, cmsId)) {
		logDebug(config.debug, 'Skipping element not in manifest:', cmsId)
		makeElementNonEditable(el)
		return
	}

	const manifestEntry = currentManifest.entries[cmsId]

	// When the host edits collection entries, whatever edits one is handed to it instead of being
	// edited here (see entryHandoverFor). An edit made here before is dropped: saved, it would
	// overwrite the entry the host edits.
	const handover = entryHandoverFor(el)
	if (handover) {
		logDebug(config.debug, 'Collection entry field, handed to the host:', cmsId, handover.entry.collection, handover.entry.slug)
		dropEntryFieldEdit(el, cmsId, preEagerPaintDomState.get(cmsId)?.html)
		handedOver.add(cmsId)
		makeElementNonEditable(el)
		setupEntryHandoverClickHandler(el, handover, editModeSignal)
		return
	}

	// Check if this is a reference field element (e.g., author name from a referenced collection)
	// Reference elements open a picker to change the reference, not inline text editing
	if (manifestEntry?.referenceCollection && manifestEntry.referencedBy?.length) {
		logDebug(config.debug, 'Reference element detected:', cmsId, manifestEntry.referenceCollection)
		makeElementNonEditable(el)
		setupReferenceClickHandler(config, el, cmsId, manifestEntry, currentManifest, editModeSignal)
		return
	}

	// Check if this is a markdown content element
	// Markdown elements use WYSIWYG editing instead of contentEditable
	if (el.hasAttribute(MARKDOWN_ATTRIBUTE)) {
		logDebug(config.debug, 'Markdown element detected:', cmsId)
		makeElementNonEditable(el)
		// Add click handler for markdown elements to open the editor
		setupMarkdownClickHandler(config, el, cmsId, editModeSignal)
		return
	}

	// Check if this is an image element
	// Image elements open the media library for replacement
	if (el.hasAttribute(IMAGE_ATTRIBUTE)) {
		logDebug(config.debug, 'Image element detected:', cmsId)
		makeElementNonEditable(el)
		setupImageClickHandler(config, el as HTMLImageElement, cmsId, savedImageEdits[cmsId], editModeSignal, onStateChange)
		return
	}

	// Check if this is a background image element
	// Background image elements are edited via the bg image overlay panel
	if (el.hasAttribute(BG_IMAGE_ATTRIBUTE)) {
		logDebug(config.debug, 'Background image element detected:', cmsId)
		makeElementNonEditable(el)
		setupBgImageTracking(config, el, cmsId, savedBgImageEdits[cmsId])
		return
	}

	// Without a source path the writer has nowhere to persist anything — lock the
	// element so it can't be typed into and the user gets told why on click.
	if (!manifestEntry?.sourcePath) {
		logDebug(config.debug, 'Skipping element without source path:', cmsId)
		makeElementNonEditable(el)
		el.setAttribute(CSS.LOCKED_ATTRIBUTE, 'true')
		el.addEventListener('click', event => handleLockedClick(event, session), { signal: editModeSignal })
		return
	}

	// The source finder located the element but not its text, so typing into it
	// could only fail on save. It stays selectable — its href, other attributes
	// and colour classes are written from the opening tag and still work — it
	// just isn't contenteditable.
	if (manifestEntry.textResolved === false) {
		logDebug(config.debug, 'Text not resolved to source, attributes only:', cmsId)
		makeElementNonEditable(el)
		return
	}

	makeElementEditable(el)

	const stylingAllowed = manifestEntry?.allowStyling !== false
	// A marked field declared multi-line (`n.textarea()`) takes line breaks; the value is saved with `\n`.
	const takesLineBreaks = getMarkedFieldType(signals.manifest.value, manifestEntry) === 'textarea'

	el.addEventListener('beforeinput', (e) => {
		if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
			e.preventDefault()
		}
		if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') {
			e.preventDefault()
			if (takesLineBreaks && insertLineBreakAtSelection(el)) {
				el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }))
			}
		}
		if (!stylingAllowed && e.inputType?.startsWith('format')) {
			e.preventDefault()
			notifyFormattingBlocked()
		}
	}, { signal: editModeSignal })

	// Paste and drop are intercepted on every editable element, not just the non-styleable
	// ones: native paste of multi-line content makes the browser insert <div>/<br>, which
	// `getEditableTextFromElement` turns into literal <br> markup in the source — the exact
	// line break the `beforeinput` guard above refuses to let anyone type.
	el.addEventListener('paste', (e) => {
		const clipboard = (e as ClipboardEvent).clipboardData
		if (!clipboard) return
		const html = clipboard.getData('text/html')
		const text = clipboard.getData('text/plain')
		// Stay prevented even with nothing to insert. Letting an image or file paste fall
		// through to the browser would drop an <img> into the element, and the source
		// writer would persist it. Say so rather than appearing to swallow the paste.
		e.preventDefault()
		if (!text && !html) {
			notifyUnsupportedPaste()
			return
		}
		const selection = window.getSelection()
		const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
		applyPlainTextInsert(el, text, html, range, !stylingAllowed)
	}, { signal: editModeSignal })

	el.addEventListener('drop', (e) => {
		const transfer = (e as DragEvent).dataTransfer
		if (!transfer) return
		const html = transfer.getData('text/html')
		const text = transfer.getData('text/plain')
		if (!text && !html) return
		e.preventDefault()
		let range = getCaretRangeFromPoint((e as DragEvent).clientX, (e as DragEvent).clientY)
		if (!range) {
			const selection = window.getSelection()
			range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
		}
		applyPlainTextInsert(el, text, html, range, !stylingAllowed)
	}, { signal: editModeSignal })

	// Setup color tracking for elements with colorClasses in manifest
	setupColorTracking(config, el, cmsId, savedColorEdits[cmsId])

	// Setup attribute tracking for elements with editable attributes in manifest
	setupAttributeTracking(config, el, cmsId, savedAttributeEdits[cmsId])

	if (!signals.pendingChanges.value.has(cmsId)) {
		const preEagerPaint = preEagerPaintDomState.get(cmsId)
		const originalHTML = preEagerPaint?.html ?? el.innerHTML
		const originalText = preEagerPaint?.text ?? getEditableTextFromElement(el)

		logDebug(config.debug, 'Setting up element:', cmsId, 'originalText:', originalText)

		const childCmsElements = getChildCmsElements(el)
		const savedEdit = savedEdits[cmsId]

		let currentHTML = originalHTML
		let newText = originalText
		let isDirty = false

		if (savedEdit) {
			// Use currentHTML for visual display, newText for the placeholder representation
			currentHTML = savedEdit.currentHTML
			newText = savedEdit.newText
			isDirty = true
			el.innerHTML = currentHTML
		}

		// Check for styled content after restoring HTML
		const hasStyled = hasStyledContent(el)

		signals.setPendingChange(cmsId, {
			element: el,
			originalHTML,
			originalText,
			newText,
			currentHTML,
			isDirty,
			childCmsElements,
			hasStyledContent: hasStyled,
		})
	}

	el.addEventListener('input', (e) => {
		const currentId = signals.currentEditingId.value
		logDebug(
			config.debug,
			'Input event on',
			cmsId,
			'currentEditingId:',
			currentId,
			'target:',
			(e.target as HTMLElement).getAttribute('data-cms-id'),
		)
		if (currentId === cmsId) {
			e.stopPropagation()
			logDebug(config.debug, 'Handling input for', cmsId)
			handleElementChange(config, cmsId, el, onStateChange)
		} else {
			logDebug(config.debug, 'Skipping input - not current editing element, expected:', currentId)
		}
	}, { signal: editModeSignal })

	el.addEventListener(
		'click',
		(e) => {
			if (e.detail !== 1) return

			const innermostCms = findInnermostCmsElement(e.target)

			if (innermostCms) {
				const targetId = innermostCms.getAttribute('data-cms-id')
				innermostCms.focus()
				signals.setCurrentEditingId(targetId)
				logDebug(config.debug, 'Click - focusing innermost CMS element:', targetId)
				onStateChange?.()
			}
		},
		{ capture: true, signal: editModeSignal },
	)

	el.addEventListener(
		'focus',
		(e) => {
			if (e.target === el) {
				signals.setCurrentEditingId(cmsId)
				logDebug(config.debug, 'Focus on', cmsId)
				onStateChange?.()
			}
		},
		{ signal: editModeSignal },
	)

	el.addEventListener('blur', (e) => {
		// Don't clear currentEditingId if clicking on CMS UI elements
		const relatedTarget = (e as FocusEvent).relatedTarget as HTMLElement | null

		// Check if we're focusing on another CMS element
		if (relatedTarget?.hasAttribute(CSS.ID_ATTRIBUTE)) {
			return // Let the new element's focus handler set the ID
		}

		// Check if we're clicking on CMS UI (toolbar, tooltip, chat) using data-cms-ui attribute
		if (relatedTarget?.hasAttribute(CSS.UI_ATTRIBUTE) || relatedTarget?.closest(`[${CSS.UI_ATTRIBUTE}]`)) {
			return // Keep current selection
		}

		// Allow a small delay to check if we're clicking inside CMS UI
		setTimeout(() => {
			const activeElement = document.activeElement as HTMLElement | null

			// Check if active element is inside CMS UI
			if (activeElement?.hasAttribute(CSS.UI_ATTRIBUTE) || activeElement?.closest(`[${CSS.UI_ATTRIBUTE}]`)) {
				return // Keep current selection
			}

			// Only clear if we actually lost focus to something else
			if (signals.currentEditingId.value === cmsId) {
				signals.setCurrentEditingId(null)
				onStateChange?.()
			}
		}, TIMING.BLUR_DELAY_MS)
	}, { signal: editModeSignal })
}

/** Clicking an element that edits a collection entry hands the entry to the host. */
function setupEntryHandoverClickHandler(el: HTMLElement, message: CmsOpenEntryMessage, signal: AbortSignal): void {
	el.style.cursor = 'pointer'
	// Lets a click inside a disabled link reach this handler (see disableAllInteractiveElements)
	el.setAttribute(CSS.ENTRY_HANDOVER_ATTRIBUTE, 'true')
	// Capturing: a link or button in the field takes no click before this one stops it.
	el.addEventListener('click', (e) => {
		if (!isEditorClickFor(el, e)) return
		e.preventDefault()
		e.stopPropagation()
		postToParent(message)
	}, { signal, capture: true })
}

/**
 * Undo an edit made in the page to a field the host now edits, restoring what the page rendered.
 * `prePaintHtml` is the element's content before a stored edit was painted over it.
 */
/**
 * A `<br>` at the caret inside `el`, replacing a selection, with the caret after it. A break at
 * the very end gets a second one, the way browsers show an empty last line. `false` when the
 * selection is not inside `el`.
 */
function insertLineBreakAtSelection(el: HTMLElement): boolean {
	const selection = window.getSelection()
	const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
	if (!selection || !range || !el.contains(range.commonAncestorContainer)) return false
	range.deleteContents()
	const br = document.createElement('br')
	range.insertNode(br)
	const atEnd = !br.nextSibling || (br.nextSibling.nodeType === Node.TEXT_NODE && br.nextSibling.textContent === '' && !br.nextSibling.nextSibling)
	if (atEnd) br.after(document.createElement('br'))
	const caret = document.createRange()
	caret.setStartAfter(br)
	caret.collapse(true)
	selection.removeAllRanges()
	selection.addRange(caret)
	return true
}

/**
 * The value a marked text field saves: the element's text with its line breaks as `\n`, never
 * as `<br>` markup. Trailing breaks (the one a browser needs to show an empty last line) go.
 */
export function fieldTextValue(editableText: string): string {
	return editableText.replace(/<br\s*\/?>/gi, '\n').replace(/\n+$/, '')
}

function dropEntryFieldEdit(el: HTMLElement, cmsId: string, prePaintHtml: string | undefined): void {
	const textChange = signals.getPendingChange(cmsId)
	const originalHtml = textChange?.originalHTML ?? prePaintHtml
	if (originalHtml !== undefined && el.innerHTML !== originalHtml) el.innerHTML = originalHtml
	if (textChange) signals.deletePendingChange(cmsId)

	const imageChange = signals.getPendingImageChange(cmsId)
	if (imageChange) {
		el.setAttribute('src', imageChange.originalSrc)
		el.setAttribute('alt', imageChange.originalAlt)
		if (imageChange.originalSrcSet) el.setAttribute('srcset', imageChange.originalSrcSet)
		signals.deletePendingImageChange(cmsId)
	}
}

/**
 * Stop edit mode - disables inline editing.
 */
export function stopEditMode(onStateChange?: () => void): void {
	signals.setEditing(false)
	saveEditingState(false)
	signals.setShowingOriginal(false)
	// Only re-enable interactive elements if select mode is not active
	if (!signals.isSelectMode.value) {
		enableAllInteractiveElements()
	}
	editModeAbortController?.abort()
	editModeAbortController = null
	cleanupHighlightSystem()
	onStateChange?.()

	// Close all open dialogs
	signals.closeAttributeEditor()
	signals.closeSeoEditor()
	signals.closeColorEditor()
	signals.resetMediaLibraryState()
	signals.resetMarkdownEditorState()
	signals.resetCreatePageState()

	getAllCmsElements().forEach(el => {
		makeElementNonEditable(el)
		el.removeAttribute(CSS.LOCKED_ATTRIBUTE)
		el.removeAttribute(CSS.ENTRY_HANDOVER_ATTRIBUTE)
		el.removeAttribute(CSS.EDITOR_CLICK_ATTRIBUTE)
	})
}

/**
 * Handle element content change - tracks dirty state.
 */
export function handleElementChange(
	config: CmsConfig,
	cmsId: string,
	el: HTMLElement,
	onStateChange?: () => void,
): void {
	logDebug(config.debug, 'handleElementChange called for', cmsId)
	const change = signals.getPendingChange(cmsId)

	if (!change) {
		logDebug(config.debug, 'ERROR: No change tracked for', cmsId)
		logDebug(config.debug, 'Available IDs in pendingChanges:', Array.from(signals.pendingChanges.value.keys()))
		logDebug(config.debug, 'Element:', el.tagName, el.textContent?.substring(0, 50))
		return
	}

	const newHTML = el.innerHTML
	const hasStyled = hasStyledContent(el)

	// For styled content, use innerHTML as newText to preserve the styled spans
	// For plain text, use the extracted text
	const newText = hasStyled ? getEditableHtmlFromElement(el) : getEditableTextFromElement(el)

	const textChanged = newText !== change.originalText
	// Also consider as changed if HTML differs (e.g., styling like bold was applied)
	const htmlChanged = newHTML !== change.originalHTML
	const isDirty = textChanged || htmlChanged

	const updatedChildElements = change.childCmsElements?.map(child => {
		const childEl = el.querySelector(`[data-cms-id="${child.id}"]`)
		if (childEl) {
			return { ...child, currentHTML: childEl.outerHTML }
		}
		return child
	})

	// Record undo action before updating signal
	if (!isApplyingUndoRedo) {
		recordTextChange({
			type: 'text',
			cmsId,
			element: el,
			previousHTML: change.currentHTML,
			previousText: change.newText,
			currentHTML: newHTML,
			currentText: newText,
			wasDirty: change.isDirty,
		})
	}

	// Update the change in signals
	signals.updatePendingChange(cmsId, (c) => ({
		...c,
		newText,
		currentHTML: newHTML,
		isDirty,
		childCmsElements: updatedChildElements,
		hasStyledContent: hasStyled,
	}))

	logDebug(config.debug, `Change tracked for ${cmsId}:`, {
		originalText: change.originalText,
		newText,
		isDirty,
		textChanged,
		htmlChanged,
		hasStyledContent: hasStyled,
	})

	saveEditsToStorage(signals.pendingChanges.value)
	onStateChange?.()
}

/**
 * Toggle showing original content vs edited content.
 */
export function toggleShowOriginal(
	config: CmsConfig,
	onStateChange?: () => void,
): void {
	const newShowingOriginal = !signals.showingOriginal.value
	signals.setShowingOriginal(newShowingOriginal)

	signals.pendingChanges.value.forEach((change) => {
		if (newShowingOriginal) {
			change.element.innerHTML = change.originalHTML
			makeElementNonEditable(change.element)
		} else {
			change.element.innerHTML = change.currentHTML || change.originalHTML
			makeElementEditable(change.element)
		}
	})

	// Toggle image sources between original and new
	signals.pendingImageChanges.value.forEach((change) => {
		if (newShowingOriginal) {
			change.element.src = change.originalSrc
			change.element.alt = change.originalAlt
			// Restore original srcset when showing original
			if (change.originalSrcSet) {
				change.element.setAttribute('srcset', change.originalSrcSet)
			}
		} else {
			change.element.src = change.newSrc
			change.element.alt = change.newAlt
			// Clear srcset when showing new image so browser uses src
			if (change.isDirty) {
				change.element.removeAttribute('srcset')
			}
		}
	})

	onStateChange?.()
}

/**
 * Discard all pending changes and restore original content.
 * Note: Confirmation is handled by the caller (e.g., toolbar).
 */
export function discardAllChanges(onStateChange?: () => void): void {
	signals.pendingChanges.value.forEach((change) => {
		change.element.innerHTML = change.originalHTML
		makeElementNonEditable(change.element)
	})

	// Restore original image sources
	signals.pendingImageChanges.value.forEach((change) => {
		change.element.src = change.originalSrc
		change.element.alt = change.originalAlt
		// Restore original srcset
		if (change.originalSrcSet) {
			change.element.setAttribute('srcset', change.originalSrcSet)
		}
	})

	// Restore original color classes
	signals.pendingColorChanges.value.forEach((change) => {
		const { element, originalClasses, newClasses } = change
		// Remove new color classes and add back original ones
		const classes = element.className.split(/\s+/).filter(Boolean)
		const newClassValues = new Set(Object.values(newClasses).map(a => a.value).filter(Boolean))
		const originalClassValues = new Set(Object.values(originalClasses).map(a => a.value).filter(Boolean))

		// Filter out new classes
		const filtered = classes.filter(c => !newClassValues.has(c))
		// Add back original classes
		originalClassValues.forEach(c => {
			if (!filtered.includes(c)) {
				filtered.push(c)
			}
		})
		element.className = filtered.join(' ')

		// Clear inline color styles
		element.style.backgroundColor = ''
		element.style.color = ''
	})

	// Restore original attributes
	signals.pendingAttributeChanges.value.forEach((change) => {
		const { element, originalAttributes } = change
		applyAttributesToElement(element, originalAttributes)
	})

	// Restore original background image classes
	signals.pendingBgImageChanges.value.forEach((change) => {
		const {
			element,
			originalBgImageClass,
			newBgImageClass,
			originalBgSize,
			newBgSize,
			originalBgPosition,
			newBgPosition,
			originalBgRepeat,
			newBgRepeat,
		} = change
		const classes = element.className.split(/\s+/).filter(Boolean)
		const newClassValues = new Set([newBgImageClass, newBgSize, newBgPosition, newBgRepeat].filter(Boolean))
		const originalClassValues = [originalBgImageClass, originalBgSize, originalBgPosition, originalBgRepeat].filter(Boolean)

		const filtered = classes.filter(c => !newClassValues.has(c))
		for (const c of originalClassValues) {
			if (!filtered.includes(c)) {
				filtered.push(c)
			}
		}
		element.className = filtered.join(' ')

		// Clear inline bg style overrides
		element.style.backgroundImage = ''
		element.style.backgroundSize = ''
		element.style.backgroundPosition = ''
		element.style.backgroundRepeat = ''
	})

	cleanupHighlightSystem()
	for (const entry of Object.values(signals.changeRegistry)) {
		entry.mapSignal.value = new Map()
	}
	clearAllEditsFromStorage()
	clearHistory()
	stopEditMode(onStateChange)
}

function findSeoSourceById(
	seoData: import('./types.ts').PageSeoData | undefined,
	id: string,
): { sourcePath: string; sourceLine: number; sourceSnippet: string; content: string } | null {
	if (!seoData) return null

	const fields = [
		seoData.title,
		seoData.description,
		seoData.keywords,
		seoData.canonical,
		...(seoData.openGraph ? Object.values(seoData.openGraph) : []),
		...(seoData.twitterCard ? Object.values(seoData.twitterCard) : []),
	]

	for (const field of fields) {
		if (field && (field as any).id === id) {
			return {
				sourcePath: field.sourcePath ?? '',
				sourceLine: field.sourceLine ?? 0,
				sourceSnippet: field.sourceSnippet ?? '',
				content: (field as any).content ?? (field as any).href ?? '',
			}
		}
	}
	return null
}

/**
 * Save all dirty changes to the server.
 */
export async function saveAllChanges(
	config: CmsConfig,
	onStateChange?: () => void,
): Promise<{ success: boolean; updated: number; errors?: Array<{ cmsId: string; error: string }> }> {
	const dirtyChanges = signals.dirtyChanges.value
	const dirtyImageChanges = signals.dirtyImageChanges.value
	const dirtyColorChanges = signals.dirtyColorChanges.value
	const dirtyBgImageChanges = signals.dirtyBgImageChanges.value
	const dirtyAttributeChanges = signals.dirtyAttributeChanges.value
	const dirtySeoChanges = signals.dirtySeoChanges.value

	if (
		dirtyChanges.length === 0 && dirtyImageChanges.length === 0 && dirtyColorChanges.length === 0 && dirtyBgImageChanges.length === 0
		&& dirtyAttributeChanges.length === 0 && dirtySeoChanges.length === 0
	) {
		return { success: true, updated: 0 }
	}

	signals.isSaving.value = true
	try {
		const manifest = signals.manifest.value
		console.log('[CMS] Manifest entries keys:', Object.keys(manifest.entries).slice(0, 10))

		// An element marked with a field address is written through it; everything else by its source snippet.
		const fieldEdits: FieldEdit[] = []
		const fallbackOf = (element: HTMLElement | undefined) => element?.closest('[data-nua-fallback]')?.getAttribute('data-nua-fallback') ?? undefined
		for (const [cmsId, change] of dirtyChanges) {
			const address = manifest.entries[cmsId]?.fieldAddress
			if (!address) continue
			const multiline = getMarkedFieldType(manifest, manifest.entries[cmsId]) === 'textarea'
			fieldEdits.push({ cmsId, address, value: multiline ? fieldTextValue(change.newText) : change.newText, fallbackFrom: fallbackOf(change.element) })
		}
		for (const [cmsId, change] of dirtyImageChanges) {
			const address = manifest.entries[cmsId]?.fieldAddress
			if (address) fieldEdits.push({ cmsId, address, value: change.newSrc, fallbackFrom: fallbackOf(change.element) })
		}
		const bySnippet = <T>(list: Array<[string, T]>) => list.filter(([cmsId]) => !manifest.entries[cmsId]?.fieldAddress)

		const changes: ChangePayload[] = bySnippet(dirtyChanges).map(([cmsId, change]) => {
			const entry = manifest.entries[cmsId]

			// Debug: log entry lookup
			if (!entry) {
				console.warn(`[CMS] No manifest entry found for ${cmsId}. Available keys:`, Object.keys(manifest.entries))
			} else if (!entry.sourcePath) {
				console.warn(`[CMS] Entry ${cmsId} has no sourcePath:`, JSON.stringify(entry, null, 2))
			}

			const payload: ChangePayload = {
				cmsId,
				newValue: change.newText,
				originalValue: entry?.text ?? change.originalText,
				sourcePath: entry?.sourcePath ?? '',
				sourceLine: entry?.sourceLine ?? 0,
				sourceSnippet: entry?.sourceSnippet ?? '',
			}

			if (change.childCmsElements && change.childCmsElements.length > 0) {
				payload.childCmsIds = change.childCmsElements.map(c => c.id)
			}

			// Include HTML content when there are styled spans — but never for entries
			// that disallow styling (string props, collection fields), since inline HTML
			// would be written back into a string attribute and break the source.
			if (change.hasStyledContent && entry?.allowStyling !== false) {
				payload.hasStyledContent = true
				payload.htmlValue = getEditableHtmlFromElement(change.element)
			}

			return payload
		})

		// Add image changes to the payload
		bySnippet(dirtyImageChanges).forEach(([cmsId, change]) => {
			const entry = manifest.entries[cmsId]
			changes.push({
				cmsId,
				newValue: change.newSrc,
				originalValue: change.originalSrc,
				sourcePath: entry?.sourcePath ?? '',
				sourceLine: entry?.sourceLine ?? 0,
				sourceSnippet: entry?.sourceSnippet ?? '',
				imageChange: {
					newSrc: change.newSrc,
					newAlt: change.newAlt,
				},
			})
		})

		// Add color changes to the payload
		dirtyColorChanges.forEach(([cmsId, change]) => {
			// For each color type that changed, add a separate change entry
			const { originalClasses, newClasses } = change
			const entry = manifest.entries[cmsId]
			const classTypes = ['bg', 'text', 'border', 'hoverBg', 'hoverText', 'fontWeight', 'fontStyle', 'textDecoration', 'fontSize'] as const

			// Find the best source info from any color type that has it
			// (all color types share the same class attribute on the same element)
			let sharedSourcePath: string | undefined
			let sharedSourceLine: number | undefined
			let sharedSourceSnippet: string | undefined
			for (const ct of classTypes) {
				const orig = originalClasses[ct]
				const curr = newClasses[ct]
				const sp = curr?.sourcePath ?? orig?.sourcePath
				const sl = curr?.sourceLine ?? orig?.sourceLine
				if (sp && sl) {
					sharedSourcePath = sp
					sharedSourceLine = sl
					sharedSourceSnippet = curr?.sourceSnippet ?? orig?.sourceSnippet
					break
				}
			}

			for (const classType of classTypes) {
				const origAttr = originalClasses[classType]
				const newAttr = newClasses[classType]
				if (newAttr && newAttr.value !== (origAttr?.value ?? '')) {
					const bestSourcePath = newAttr.sourcePath ?? origAttr?.sourcePath ?? sharedSourcePath
					const bestSourceLine = newAttr.sourceLine ?? origAttr?.sourceLine ?? sharedSourceLine
					const bestSourceSnippet = newAttr.sourceSnippet ?? origAttr?.sourceSnippet ?? sharedSourceSnippet
					changes.push({
						cmsId,
						newValue: '',
						originalValue: '',
						sourcePath: bestSourcePath ?? entry?.sourcePath ?? '',
						sourceLine: bestSourceLine ?? entry?.sourceLine ?? 0,
						sourceSnippet: bestSourceSnippet ?? entry?.sourceSnippet ?? '',
						styleChange: {
							oldClass: origAttr?.value || '',
							newClass: newAttr.value,
							type: classType,
							sourcePath: bestSourcePath,
							sourceLine: bestSourceLine,
							sourceSnippet: bestSourceSnippet,
						},
					})
				}
			}
		})

		// Add background image changes to the payload
		dirtyBgImageChanges.forEach(([cmsId, change]) => {
			const entry = manifest.entries[cmsId]
			const bgChanges: Array<{ oldClass: string; newClass: string; type: 'bgImage' | 'bgSize' | 'bgPosition' | 'bgRepeat' }> = []

			if (change.newBgImageClass !== change.originalBgImageClass) {
				bgChanges.push({ oldClass: change.originalBgImageClass, newClass: change.newBgImageClass, type: 'bgImage' })
			}
			if (change.newBgSize !== change.originalBgSize) {
				bgChanges.push({ oldClass: change.originalBgSize, newClass: change.newBgSize, type: 'bgSize' })
			}
			if (change.newBgPosition !== change.originalBgPosition) {
				bgChanges.push({ oldClass: change.originalBgPosition, newClass: change.newBgPosition, type: 'bgPosition' })
			}
			if (change.newBgRepeat !== change.originalBgRepeat) {
				bgChanges.push({ oldClass: change.originalBgRepeat, newClass: change.newBgRepeat, type: 'bgRepeat' })
			}

			for (const bgChange of bgChanges) {
				changes.push({
					cmsId,
					newValue: '',
					originalValue: '',
					sourcePath: entry?.sourcePath ?? '',
					sourceLine: entry?.sourceLine ?? 0,
					sourceSnippet: entry?.sourceSnippet ?? '',
					styleChange: {
						oldClass: bgChange.oldClass,
						newClass: bgChange.newClass,
						type: bgChange.type,
						sourcePath: entry?.sourcePath,
						sourceLine: entry?.sourceLine,
						sourceSnippet: entry?.sourceSnippet,
					},
				})
			}
		})

		// Add attribute changes to the payload
		dirtyAttributeChanges.forEach(([cmsId, change]) => {
			const { originalAttributes, newAttributes } = change
			const entry = manifest.entries[cmsId]
			const attributeChanges = buildAttributeChangePayload(originalAttributes, newAttributes)

			if (attributeChanges.length > 0) {
				// Use source info from first changed attribute, or fall back to element-level
				const firstChange = attributeChanges[0]!
				changes.push({
					cmsId,
					newValue: '',
					originalValue: '',
					sourcePath: firstChange.sourcePath ?? entry?.sourcePath ?? '',
					sourceLine: firstChange.sourceLine ?? entry?.sourceLine ?? 0,
					sourceSnippet: firstChange.sourceSnippet ?? entry?.sourceSnippet ?? '',
					attributeChanges,
				})
			}
		})

		// Add SEO changes to the payload
		dirtySeoChanges.forEach(([cmsId, change]) => {
			const seoData = (manifest as any).seo as import('./types.ts').PageSeoData | undefined
			const sourceInfo = findSeoSourceById(seoData, cmsId)
			changes.push({
				cmsId,
				newValue: change.newValue,
				originalValue: sourceInfo?.content ?? change.originalValue,
				sourcePath: sourceInfo?.sourcePath ?? '',
				sourceLine: sourceInfo?.sourceLine ?? 0,
				sourceSnippet: sourceInfo?.sourceSnippet ?? '',
			})
		})

		if (fieldEdits.length > 0) await fieldBaseHashesLoading
		const fieldResult = fieldEdits.length > 0 ? await saveFieldEdits(config.apiBase, fieldEdits, fieldBaseHashes) : { updated: 0 }
		const batchResult = changes.length > 0
			? await saveBatchChanges(config.apiBase, {
				changes,
				meta: {
					source: 'inline-editor',
					url: window.location.href,
				},
			})
			: { updated: 0 }
		const errors = [...(fieldResult.errors ?? []), ...(batchResult.errors ?? [])]
		const result = { updated: fieldResult.updated + batchResult.updated, ...(errors.length > 0 ? { errors } : {}) }

		// Update all dirty text changes to mark as saved
		signals.batch(() => {
			dirtyChanges.forEach(([cmsId, change]) => {
				signals.updatePendingChange(cmsId, (c) => ({
					...c,
					originalText: c.newText,
					originalHTML: c.element.innerHTML,
					currentHTML: c.element.innerHTML,
					isDirty: false,
				}))
			})

			// Update all dirty image changes to mark as saved
			dirtyImageChanges.forEach(([cmsId, change]) => {
				signals.updatePendingImageChange(cmsId, (c) => ({
					...c,
					originalSrc: c.newSrc,
					originalAlt: c.newAlt,
					isDirty: false,
				}))
			})

			// Update all dirty color changes to mark as saved
			dirtyColorChanges.forEach(([cmsId, change]) => {
				signals.updatePendingColorChange(cmsId, (c) => ({
					...c,
					originalClasses: { ...c.newClasses },
					isDirty: false,
				}))
			})

			// Update all dirty bg image changes to mark as saved
			dirtyBgImageChanges.forEach(([cmsId, change]) => {
				signals.updatePendingBgImageChange(cmsId, (c) => ({
					...c,
					originalBgImageClass: c.newBgImageClass,
					originalBgSize: c.newBgSize,
					originalBgPosition: c.newBgPosition,
					originalBgRepeat: c.newBgRepeat,
					isDirty: false,
				}))
			})

			// Update all dirty attribute changes to mark as saved
			dirtyAttributeChanges.forEach(([cmsId, change]) => {
				signals.updatePendingAttributeChange(cmsId, (c) => ({
					...c,
					originalAttributes: { ...c.newAttributes },
					isDirty: false,
				}))
			})

			// Update all dirty SEO changes to mark as saved
			dirtySeoChanges.forEach(([cmsId, change]) => {
				signals.updatePendingSeoChange(cmsId, (c) => ({
					...c,
					originalValue: c.newValue,
					isDirty: false,
				}))
			})
		})

		// A refused change is the only copy of what the user typed that still exists
		// outside the DOM, so the recovery snapshot and the undo history outlive a
		// failed save — clearing them first would lose the text on the next reload.
		if (result.errors && result.errors.length > 0) {
			console.error('[CMS] Save errors:', result.errors)
			return { success: false, updated: result.updated, errors: result.errors }
		}

		clearAllEditsFromStorage()
		clearHistory()

		// Close all open dialogs after save
		signals.closeAttributeEditor()
		signals.closeSeoEditor()
		signals.closeColorEditor()
		signals.resetMediaLibraryState()
		signals.resetMarkdownEditorState()
		signals.resetCreatePageState()

		onStateChange?.()
		return { success: true, updated: result.updated }
	} catch (err) {
		console.error('[CMS] Save failed:', err)
		// Save all edits to storage on failure so they can be recovered
		saveEditsToStorage(signals.pendingChanges.value)
		saveImageEditsToStorage(signals.pendingImageChanges.value)
		saveColorEditsToStorage(signals.pendingColorChanges.value)
		saveBgImageEditsToStorage(signals.pendingBgImageChanges.value)
		saveAttributeEditsToStorage(signals.pendingAttributeChanges.value)
		throw err
	} finally {
		signals.isSaving.value = false
	}
}

/**
 * Setup click handler for reference field elements.
 * When clicked, resolves the owning entry via DOM traversal and opens a reference picker.
 */
function setupReferenceClickHandler(
	config: CmsConfig,
	el: HTMLElement,
	cmsId: string,
	entry: ManifestEntry,
	manifest: { entries: Record<string, ManifestEntry> },
	signal: AbortSignal,
): void {
	el.style.cursor = 'pointer'
	// Lets the click reach this handler when the element is a link or sits in one (see disableAllInteractiveElements)
	el.setAttribute(CSS.EDITOR_CLICK_ATTRIBUTE, 'true')

	// Capturing: a link in the reference (an author's page) takes no click before this one stops it.
	el.addEventListener('click', (e) => {
		if (!isEditorClickFor(el, e)) return
		e.preventDefault()
		e.stopPropagation()

		logDebug(config.debug, 'Reference element clicked:', cmsId, entry.referenceCollection)

		// Find the owning entry by walking up the DOM to find a sibling
		// that belongs to one of the referencing collections
		const owner = findOwnerEntry(el, manifest, entry.referencedBy ?? [])
		if (!owner) {
			logDebug(config.debug, 'Could not resolve owning entry for reference:', cmsId)
			return
		}

		// Look up the owning entry in collection definitions to get the real content file path
		// (manifest sourcePath may point to a page file if resolved via prop tracking)
		const collectionDefs = signals.manifest.value.collectionDefinitions
		const ownerDef = collectionDefs?.[owner.collection]
		const ownerEntryInfo = ownerDef?.entries?.find(e => e.slug === owner.slug)
		const contentFilePath = ownerEntryInfo?.sourcePath
		if (!contentFilePath) {
			logDebug(config.debug, 'Could not resolve content file path for owner:', owner.collection, owner.slug)
			return
		}

		// Use the clicked element's collectionSlug as the current value — it reflects
		// what's actually rendered on the page, unlike cached collection data which can be stale
		const rect = el.getBoundingClientRect()
		signals.openReferencePicker({
			cmsId,
			fieldName: owner.fieldName,
			collection: entry.referenceCollection!,
			currentValue: owner.isArray ? null : (entry.collectionSlug ?? null),
			ownerPath: contentFilePath,
			isArray: owner.isArray ?? false,
			currentValues: [],
			cursorPos: { x: rect.left, y: rect.bottom + 4 },
		})
	}, { signal, capture: true })
}

/**
 * Setup click handler for markdown elements.
 * When a markdown element is clicked, it opens the WYSIWYG editor instead of using contentEditable.
 */
function setupMarkdownClickHandler(
	config: CmsConfig,
	el: HTMLElement,
	cmsId: string,
	signal: AbortSignal,
): void {
	// Add visual indicator that this is a markdown-editable element
	el.style.cursor = 'pointer'
	el.setAttribute(CSS.EDITOR_CLICK_ATTRIBUTE, 'true')

	// Capturing: a click on a link, button or island in the content opens the editor, and the page's
	// handlers there do not run (see disableAllInteractiveElements).
	el.addEventListener('click', async (e) => {
		if (!isEditorClickFor(el, e)) return
		e.preventDefault()
		e.stopPropagation()

		logDebug(config.debug, 'Markdown element clicked:', cmsId)

		// Refresh manifest to get the latest content
		try {
			const newManifest = await fetchManifest()
			signals.setManifest(newManifest)
		} catch (err) {
			console.error('[CMS] Failed to refresh manifest:', err)
			// Continue with current manifest if refresh fails
		}

		// Get the manifest entry to find the markdown file path
		const manifest = signals.manifest.value
		const entry = manifest.entries[cmsId] as ManifestEntry | undefined

		if (!entry) {
			signals.showToast(STRINGS.editor.markdownNotInManifest, 'error')
			return
		}

		// Check if it has a content path for markdown
		const contentPath = entry.contentPath
		if (!contentPath) {
			signals.showToast(STRINGS.editor.noMarkdownPath, 'error')
			return
		}

		// Fetch the markdown content from the API
		try {
			const result = await getMarkdownContent(config.apiBase, contentPath)

			if (!result) {
				signals.showToast(STRINGS.editor.markdownContentMissing, 'error')
				return
			}
			// Edit mode was set up again while this loaded (e.g. the host took over entry editing).
			if (signal.aborted) return

			// Set the markdown page data
			signals.setMarkdownPage({
				filePath: result.filePath,
				slug: entry.collectionSlug || '',
				frontmatter: result.frontmatter as import('./types.ts').BlogFrontmatter,
				content: result.content,
				isDirty: false,
			})

			// Set the markdown editor to open with this element
			signals.setMarkdownActiveElement(cmsId)
			signals.setMarkdownEditorOpen(true)
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown error'
			signals.showToast(STRINGS.editor.markdownLoadFailed(message), 'error')
			logDebug(config.debug, 'Failed to fetch markdown content:', error)
		}
	}, { signal, capture: true })
}

/**
 * Setup click handler for image elements.
 * When an image is clicked, it opens the media library to select a replacement.
 */
function setupImageClickHandler(
	config: CmsConfig,
	el: HTMLImageElement,
	cmsId: string,
	savedEdit: import('./types.ts').SavedImageEdit | undefined,
	signal: AbortSignal,
	onStateChange?: () => void,
): void {
	// Add visual indicator that this is a replaceable image
	el.style.cursor = 'pointer'

	// Store original values for change tracking
	// Use getAttribute to get the original attribute value (e.g., "/assets/image.webp")
	// instead of .src which returns the fully resolved URL (e.g., "http://localhost/assets/image.webp")
	const originalSrc = el.getAttribute('src') || el.src
	const originalAlt = el.alt || ''
	const originalSrcSet = el.getAttribute('srcset') || ''

	// Initialize pending image change if not already tracked
	if (!signals.pendingImageChanges.value.has(cmsId)) {
		// Restore saved edit if present
		if (savedEdit) {
			el.src = savedEdit.newSrc
			el.alt = savedEdit.newAlt
			// Clear srcset so browser uses the new src
			el.removeAttribute('srcset')
			signals.setPendingImageChange(cmsId, {
				element: el,
				originalSrc: savedEdit.originalSrc,
				newSrc: savedEdit.newSrc,
				originalAlt: savedEdit.originalAlt,
				newAlt: savedEdit.newAlt,
				originalSrcSet: savedEdit.originalSrcSet ?? originalSrcSet,
				isDirty: true,
			})
			logDebug(config.debug, 'Restored saved image edit:', cmsId, savedEdit)
		} else {
			signals.setPendingImageChange(cmsId, {
				element: el,
				originalSrc,
				newSrc: originalSrc,
				originalAlt,
				newAlt: originalAlt,
				originalSrcSet,
				isDirty: false,
			})
		}
	}

	// An image in a link (a card, a logo) still opens the media library (see disableAllInteractiveElements)
	el.setAttribute(CSS.EDITOR_CLICK_ATTRIBUTE, 'true')
	el.addEventListener('click', (e) => {
		e.preventDefault()
		e.stopPropagation()

		logDebug(config.debug, 'Image element clicked:', cmsId)

		// Open media library with callback to handle image replacement
		signals.openMediaLibraryWithCallback((url: string, alt: string) => {
			logDebug(config.debug, 'Image replacement selected:', { cmsId, url, alt })

			// Record undo action before mutation
			const currentChange = signals.getPendingImageChange(cmsId)
			if (!isApplyingUndoRedo && currentChange) {
				recordChange({
					type: 'image',
					cmsId,
					element: el,
					previousSrc: currentChange.newSrc,
					previousAlt: currentChange.newAlt,
					currentSrc: url,
					currentAlt: alt || currentChange.originalAlt,
					wasDirty: currentChange.isDirty,
				})
			}

			// Update the image element
			el.src = url
			// Clear srcset so browser uses the new src
			el.removeAttribute('srcset')
			if (alt) {
				el.alt = alt
			}

			// Track the change
			const isDirty = url !== (currentChange?.originalSrc ?? originalSrc)

			signals.updatePendingImageChange(cmsId, (change) => ({
				...change,
				newSrc: url,
				newAlt: alt || change.originalAlt,
				isDirty,
			}))

			saveImageEditsToStorage(signals.pendingImageChanges.value)
			onStateChange?.()
		})
	}, { signal })
}

/**
 * Initialize color change tracking for elements with color classes.
 * Color editing is now triggered via the outline component's color swatches.
 */
function setupColorTracking(
	config: CmsConfig,
	el: HTMLElement,
	cmsId: string,
	savedEdit: import('./types.ts').SavedColorEdit | undefined,
): void {
	// Get the manifest entry to find the color classes
	const manifest = signals.manifest.value
	const entry = manifest.entries[cmsId]

	if (!entry?.colorClasses) {
		return
	}

	logDebug(config.debug, 'Setting up color tracking for:', cmsId, entry.colorClasses)

	// Initialize pending color change if not already tracked
	if (!signals.pendingColorChanges.value.has(cmsId)) {
		// Restore saved edit if present
		if (savedEdit) {
			// Apply saved color classes to the element
			const classes = el.className.split(/\s+/).filter(Boolean)
			const originalClassValues = new Set(Object.values(savedEdit.originalClasses).map(a => a.value).filter(Boolean))
			const newClassValues = new Set(Object.values(savedEdit.newClasses).map(a => a.value).filter(Boolean))

			// Remove original classes and add new ones
			const filtered = classes.filter(c => !originalClassValues.has(c))
			newClassValues.forEach(c => {
				if (!filtered.includes(c)) {
					filtered.push(c)
				}
			})
			el.className = filtered.join(' ')

			signals.setPendingColorChange(cmsId, {
				element: el,
				cmsId,
				originalClasses: savedEdit.originalClasses,
				newClasses: savedEdit.newClasses,
				isDirty: true,
			})
			logDebug(config.debug, 'Restored saved color edit:', cmsId, savedEdit)
		} else {
			const originalClasses = deepCopyColorClasses(entry.colorClasses)
			signals.setPendingColorChange(cmsId, {
				element: el,
				cmsId,
				originalClasses,
				newClasses: deepCopyColorClasses(entry.colorClasses),
				isDirty: false,
			})
		}
	}
}

/**
 * Initialize background image change tracking for elements with bg-[url()] classes.
 * Background image editing is triggered via the bg image overlay panel.
 */
function setupBgImageTracking(
	config: CmsConfig,
	el: HTMLElement,
	cmsId: string,
	savedEdit: import('./types.ts').SavedBackgroundImageEdit | undefined,
): void {
	const manifest = signals.manifest.value
	const entry = manifest.entries[cmsId]

	if (!entry?.backgroundImage) {
		return
	}

	logDebug(config.debug, 'Setting up bg image tracking for:', cmsId, entry.backgroundImage)

	if (!signals.pendingBgImageChanges.value.has(cmsId)) {
		if (savedEdit) {
			// Restore saved bg image classes on the element
			const classes = el.className.split(/\s+/).filter(Boolean)
			const originals = [savedEdit.originalBgImageClass, savedEdit.originalBgSize, savedEdit.originalBgPosition, savedEdit.originalBgRepeat].filter(
				Boolean,
			)
			const news = [savedEdit.newBgImageClass, savedEdit.newBgSize, savedEdit.newBgPosition, savedEdit.newBgRepeat].filter(Boolean)

			const filtered = classes.filter(c => !originals.includes(c))
			for (const c of news) {
				if (!filtered.includes(c)) {
					filtered.push(c)
				}
			}
			el.className = filtered.join(' ')

			signals.setPendingBgImageChange(cmsId, {
				element: el,
				cmsId,
				originalBgImageClass: savedEdit.originalBgImageClass,
				newBgImageClass: savedEdit.newBgImageClass,
				originalBgSize: savedEdit.originalBgSize,
				newBgSize: savedEdit.newBgSize,
				originalBgPosition: savedEdit.originalBgPosition,
				newBgPosition: savedEdit.newBgPosition,
				originalBgRepeat: savedEdit.originalBgRepeat,
				newBgRepeat: savedEdit.newBgRepeat,
				isDirty: true,
			})
			logDebug(config.debug, 'Restored saved bg image edit:', cmsId, savedEdit)
		} else {
			const bg = entry.backgroundImage
			signals.setPendingBgImageChange(cmsId, {
				element: el,
				cmsId,
				originalBgImageClass: bg.bgImageClass,
				newBgImageClass: bg.bgImageClass,
				originalBgSize: bg.bgSize ?? '',
				newBgSize: bg.bgSize ?? '',
				originalBgPosition: bg.bgPosition ?? '',
				newBgPosition: bg.bgPosition ?? '',
				originalBgRepeat: bg.bgRepeat ?? '',
				newBgRepeat: bg.bgRepeat ?? '',
				isDirty: false,
			})
		}
	}
}

/**
 * Handle color change from the color toolbar.
 * Called when user selects a new color.
 */
export function handleColorChange(
	config: CmsConfig,
	cmsId: string,
	colorType: string,
	oldClass: string,
	newClass: string,
	onStateChange?: () => void,
	previousClassName?: string,
	previousStyleCssText?: string,
): void {
	const change = signals.getPendingColorChange(cmsId)
	if (!change) {
		logDebug(config.debug, 'No color change tracked for', cmsId)
		return
	}

	// Record undo action (DOM is already mutated by applyColorChange in color-toolbar)
	if (!isApplyingUndoRedo && previousClassName !== undefined) {
		const prevClasses: Record<string, Attribute> = {}
		for (const [key, attr] of Object.entries(change.newClasses)) {
			prevClasses[key] = { ...attr }
		}

		// Compute what the new classes will be after this change
		const nextClasses: Record<string, Attribute> = { ...change.newClasses }
		const existingAttrForNext = nextClasses[colorType] || change.originalClasses[colorType]
		nextClasses[colorType] = { ...(existingAttrForNext || {}), value: newClass }

		recordChange({
			type: 'color',
			cmsId,
			element: change.element,
			previousClassName,
			currentClassName: change.element.className, // Already mutated by applyColorChange
			previousStyleCssText: previousStyleCssText ?? '',
			currentStyleCssText: change.element.style.cssText, // Already mutated by applyColorChange
			previousClasses: prevClasses,
			currentClasses: nextClasses,
			wasDirty: change.isDirty,
		})
	}

	// Update the new classes - preserve source info from original, update value
	const newClasses = { ...change.newClasses }
	const existingAttr = newClasses[colorType] || change.originalClasses[colorType]
	newClasses[colorType] = {
		...(existingAttr || {}),
		value: newClass,
	}

	// Check if dirty (any class value different from original)
	let isDirty = false
	const allKeys = new Set([...Object.keys(change.originalClasses), ...Object.keys(newClasses)])
	for (const key of allKeys) {
		if (change.originalClasses[key]?.value !== newClasses[key]?.value) {
			isDirty = true
			break
		}
	}

	signals.updatePendingColorChange(cmsId, (c) => ({
		...c,
		newClasses,
		isDirty,
	}))

	logDebug(config.debug, 'Color change recorded:', { cmsId, colorType, oldClass, newClass, isDirty })

	saveColorEditsToStorage(signals.pendingColorChanges.value)
	onStateChange?.()
}

// ============================================================================
// Attribute Tracking
// ============================================================================

/**
 * Initialize attribute change tracking for elements with editable attributes.
 * Called during edit mode setup.
 */
function setupAttributeTracking(
	config: CmsConfig,
	el: HTMLElement,
	cmsId: string,
	savedEdit: SavedAttributeEdit | undefined,
): void {
	// Get the manifest entry to find the attributes
	const manifest = signals.manifest.value
	const entry = manifest.entries[cmsId]

	// Check if element has any editable attributes
	if (!entry?.attributes || Object.keys(entry.attributes).length === 0) {
		return
	}

	logDebug(config.debug, 'Setting up attribute tracking for:', cmsId)

	// Initialize pending attribute change if not already tracked
	if (!signals.pendingAttributeChanges.value.has(cmsId)) {
		// Build original attributes from manifest entry (flat map)
		const originalAttributes = deepCopyAttributes(entry.attributes)

		// Restore saved edit if present
		if (savedEdit) {
			// Apply saved attribute values to the element
			applyAttributesToElement(el, savedEdit.newAttributes)

			signals.setPendingAttributeChange(cmsId, {
				element: el,
				cmsId,
				originalAttributes: savedEdit.originalAttributes,
				newAttributes: savedEdit.newAttributes,
				isDirty: true,
			})
			logDebug(config.debug, 'Restored saved attribute edit:', cmsId, savedEdit)
		} else {
			// Create deep copy for newAttributes to avoid shared references
			const newAttributes = deepCopyAttributes(entry.attributes)

			signals.setPendingAttributeChange(cmsId, {
				element: el,
				cmsId,
				originalAttributes,
				newAttributes,
				isDirty: false,
			})
		}
	}
}

/**
 * Deep copy flat attribute map to avoid shared object references.
 */
function deepCopyAttributes(attrs: Record<string, Attribute>): Record<string, Attribute> {
	const copy: Record<string, Attribute> = {}
	for (const [key, attr] of Object.entries(attrs)) {
		copy[key] = { ...attr }
	}
	return copy
}

/**
 * Deep copy color classes map to avoid shared references.
 */
function deepCopyColorClasses(classes: Record<string, Attribute>): Record<string, Attribute> {
	const copy: Record<string, Attribute> = {}
	for (const [key, attr] of Object.entries(classes)) {
		copy[key] = { ...attr }
	}
	return copy
}

/**
 * Handle attribute change from the attribute editor.
 * Called when user modifies an attribute value.
 */
export function handleAttributeChange(
	config: CmsConfig,
	cmsId: string,
	attributeName: string,
	newValue: string | boolean | number | undefined,
	onStateChange?: () => void,
): void {
	const change = signals.getPendingAttributeChange(cmsId)
	if (!change) {
		logDebug(config.debug, 'No attribute change tracked for', cmsId)
		return
	}

	// Record undo action before mutation
	if (!isApplyingUndoRedo) {
		const prevAttrs: Record<string, Attribute> = {}
		for (const [key, attr] of Object.entries(change.newAttributes)) {
			prevAttrs[key] = { ...attr }
		}

		const nextAttrs: Record<string, Attribute> = { ...change.newAttributes }
		const existingAttrForNext = nextAttrs[attributeName] || change.originalAttributes[attributeName]
		nextAttrs[attributeName] = {
			...(existingAttrForNext || {}),
			value: newValue === undefined ? '' : String(newValue),
		}

		recordChange({
			type: 'attribute',
			cmsId,
			element: change.element,
			previousAttributes: prevAttrs,
			currentAttributes: nextAttrs,
			wasDirty: change.isDirty,
		})
	}

	// Update the new attributes — preserve source info, update value
	const newAttributes = { ...change.newAttributes }
	const existingAttr = newAttributes[attributeName] || change.originalAttributes[attributeName]
	newAttributes[attributeName] = {
		...(existingAttr || {}),
		value: newValue === undefined ? '' : String(newValue),
	}

	// Apply the change to the DOM element
	applyAttributeToElement(change.element, attributeName, newValue)

	// Check if dirty (any attribute different from original)
	const isDirty = checkAttributesDirty(change.originalAttributes, newAttributes)

	signals.updatePendingAttributeChange(cmsId, (c) => ({
		...c,
		newAttributes,
		isDirty,
	}))

	logDebug(config.debug, 'Attribute change recorded:', { cmsId, attributeName, newValue, isDirty })

	saveAttributeEditsToStorage(signals.pendingAttributeChanges.value)
	onStateChange?.()
}

/** Boolean attribute names that use presence/absence rather than string values */
const BOOLEAN_ATTRIBUTES = new Set([
	'disabled',
	'required',
	'readonly',
	'multiple',
	'controls',
	'autoplay',
	'muted',
	'loop',
	'novalidate',
	'download',
	'aria-hidden',
	'aria-expanded',
	'aria-disabled',
])

/**
 * Apply a single attribute to a DOM element.
 * Attribute name is the DOM attribute name directly (e.g., 'href', 'aria-label').
 */
function applyAttributeToElement(
	element: HTMLElement,
	attributeName: string,
	value: string | boolean | number | undefined,
): void {
	// Handle boolean attributes
	if (typeof value === 'boolean' || BOOLEAN_ATTRIBUTES.has(attributeName)) {
		const boolVal = value === true || value === 'true'
		if (boolVal) {
			element.setAttribute(attributeName, '')
		} else {
			element.removeAttribute(attributeName)
		}
		return
	}

	// Handle undefined/empty - remove attribute
	if (value === undefined || value === '') {
		element.removeAttribute(attributeName)
		return
	}

	// Set the attribute
	element.setAttribute(attributeName, String(value))
}

/**
 * Apply all attributes from a flat Record<string, Attribute> to an element.
 */
function applyAttributesToElement(element: HTMLElement, attributes: Record<string, Attribute>): void {
	for (const [attrName, attr] of Object.entries(attributes)) {
		applyAttributeToElement(element, attrName, attr.value)
	}
}

/**
 * Check if any attributes have changed from original.
 */
function checkAttributesDirty(original: Record<string, Attribute>, current: Record<string, Attribute>): boolean {
	const allKeys = new Set([...Object.keys(original), ...Object.keys(current)])
	for (const key of allKeys) {
		if (original[key]?.value !== current[key]?.value) {
			return true
		}
	}
	return false
}

/**
 * Build attribute change payload for API from original and new attributes.
 * Includes per-attribute source info from the Attribute objects.
 */
function buildAttributeChangePayload(
	original: Record<string, Attribute>,
	current: Record<string, Attribute>,
): AttributeChangePayload[] {
	const changes: AttributeChangePayload[] = []
	const allKeys = new Set([...Object.keys(original), ...Object.keys(current)])

	for (const attrName of allKeys) {
		const origAttr = original[attrName]
		const currAttr = current[attrName]

		if (origAttr?.value !== currAttr?.value) {
			// Use source info from the original attribute (where it was defined)
			const sourceAttr = origAttr || currAttr
			changes.push({
				attributeName: attrName,
				oldValue: origAttr?.value,
				newValue: currAttr?.value,
				sourcePath: sourceAttr?.sourcePath,
				sourceLine: sourceAttr?.sourceLine,
				sourceSnippet: sourceAttr?.sourceSnippet,
			})
		}
	}

	return changes
}
