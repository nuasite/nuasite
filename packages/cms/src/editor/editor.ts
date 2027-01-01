import { parseFieldAddress, parsePropAddress } from '@nuasite/cms-types'
import { SPLIT_LIST_ATTRIBUTE } from '../list-item.ts'
import type { CmsOpenEntryMessage } from '../types.ts'
import { fetchManifest, fetchPageManifest, type FieldEdit, fieldEntryKey, readFieldHash, saveBatchChanges, saveFieldEdits } from './api.ts'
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
	isComponentBlock,
	isEditorClickFor,
	logDebug,
	makeElementEditable,
	makeElementNonEditable,
	stopEditorClick,
} from './dom.ts'
import { type EarlierEdits, keepEarlierEdits, sortEarlierEdits, textsOf, textsOfDamaged } from './earlier-edits.ts'
import { changeOrigin, clearOrigins, type EditOrigins, movedOrigins, originOf, takeOrigins } from './edit-origins.ts'
import { entryHandoverFor, findOwnerEntry } from './entry-handover.ts'
import { fetchWithTimeout } from './fetch.ts'
import { clearHistory, forgetHistory, isApplyingUndoRedo, moveHistory, recordChange, recordTextChange } from './history.ts'
import {
	getListItemMarks,
	getListItems,
	getListText,
	insertLines,
	listItemMarksOfHtml,
	listItemsOfHtml,
	listTextOfHtml,
	savedListItems,
	setupListEditing,
} from './list-editing.ts'
import { getManifestEntryCount, getMarkedFieldType, hasManifestEntry } from './manifest.ts'
import { hasOwnText, setupOwnText, writeOwnText } from './own-text.ts'
import {
	listPageElements,
	matchPageElements,
	type PageElement,
	readableText,
	readTextSelection,
	rebaseAttributes,
	renameNestedIds,
	type RenderedState,
	showsTheSame,
	textOfHtml,
	type TextSelection,
	watchPageUpdates,
	withSavedContent,
	writeTextSelection,
} from './page-update.ts'
import { postToParent } from './post-message.ts'
import { currentVisit, notePageShown, shownPageUrl } from './shown-page.ts'
import * as signals from './signals.ts'
import {
	clearAllEditsFromStorage,
	loadPendingEntryNavigation,
	removeStoredEdits,
	saveAttributeEditsToStorage,
	saveBgImageEditsToStorage,
	saveColorEditsToStorage,
	saveEditingState,
	saveEditsToStorage,
	saveImageEditsToStorage,
	setEditPlaces,
} from './storage.ts'
import { bgClasses, dropChangedEdits, dropUntrackedEdits, editsToLocate, placesOf, takeStoredEdits } from './stored-edits.ts'
import { STRINGS } from './strings.ts'
import type { Attribute } from './types.ts'
import type {
	AttributeChangePayload,
	ChangePayload,
	CmsConfig,
	CmsManifest,
	ManifestEntry,
	PageSeoData,
	PendingAttributeChange,
	PendingBackgroundImageChange,
	PendingChange,
	PendingColorChange,
	PendingImageChange,
	SavedAttributeEdit,
	SavedAttributeEdits,
	SavedBackgroundImageEdits,
	SavedColorEdits,
	SavedEdits,
	SavedImageEdits,
	StoredEdits,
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
let lastSplitListToastAt = 0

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

/** Say why Enter adds no item to the list this element is in, when the server said why its items are edited one by one. */
function notifySplitList(el: HTMLElement): void {
	const reason = el.closest('li')?.parentElement?.getAttribute(SPLIT_LIST_ATTRIBUTE)
	const message = Object.entries(STRINGS.editor.splitList).find(([key]) => key === reason)?.[1]
	const now = Date.now()
	if (!message || now - lastSplitListToastAt < FORMATTING_BLOCKED_TOAST_COOLDOWN_MS) return
	lastSplitListToastAt = now
	signals.showToast(message, 'info')
}

function notifyLockedElement(message: string): void {
	const now = Date.now()
	if (now - lastLockedToastAt < FORMATTING_BLOCKED_TOAST_COOLDOWN_MS) {
		return
	}
	lastLockedToastAt = now
	signals.showToast(message, 'info')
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
	if (target instanceof HTMLElement && !isEditorClickFor(target, event)) return
	stopEditorClick(event)
	const id = target instanceof HTMLElement ? target.getAttribute(CSS.ID_ATTRIBUTE) : null
	const entry = id ? session.manifest.entries[id] : undefined
	// The place of a prop is not searched for: it is known, or it is known why it cannot be written.
	if (entry?.propLock) {
		const prop = parsePropAddress(entry.propAddress ?? '')?.prop ?? ''
		notifyLockedElement(STRINGS.editor.propLock[entry.propLock](prop))
		return
	}
	const locating = locatingEntries.get(session.signal) ?? new Set<string>()
	locatingEntries.set(session.signal, locating)
	if (id && !locating.has(id)) {
		locating.add(id)
		void locateLockedEntry(id, session)
			.catch(() => {})
			.finally(() => locating.delete(id))
	}
	notifyLockedElement(STRINGS.editor.lockedElement)
}

async function locateLockedEntry(id: string, session: EditSession): Promise<void> {
	// Phase 2 may have placed it since the session fetched its manifest; search only when it has not.
	if (!signals.manifest.value.entries[id]?.sourcePath) {
		const fresh = await fetchPageManifest(id)
		if (session.signal.aborted) return
		signals.setManifest(fresh)
	}
	// The session goes on with it: the next page update starts from what the session knows.
	session.manifest = signals.manifest.value
	takeOrigins(session.page, session.manifest, movedOrigins(origin => origin))
	if (session.signal.aborted || !session.manifest.entries[id]?.sourcePath) return

	// Looked up again: an HMR update may have replaced the element while the search ran.
	const el = document.querySelector(`[${CSS.ID_ATTRIBUTE}="${id}"]`)
	if (!(el instanceof HTMLElement) || !el.hasAttribute(CSS.LOCKED_ATTRIBUTE)) return
	el.removeAttribute(CSS.LOCKED_ATTRIBUTE)
	wireElement(el, session)
	el.focus()
}

/** Test-only: reset toast throttle state between test cases. */
export function _resetToastThrottles(): void {
	lastFormattingBlockedToastAt = 0
	lastLockedToastAt = 0
	lastUnsupportedPasteToastAt = 0
	lastSplitListToastAt = 0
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
	// The elements beside a text of its own are the component's.
	if (hasOwnText(el)) return false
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
	// A session still running ends here: its watcher would otherwise set the page up again for it while this one loads.
	stopWatchingPage?.()
	stopWatchingPage = null
	editSession = null

	undoEarlyPaint()
	forgetReplacedChanges()
	const rendered = listPageElements(renderedState)
	// While edits are tracked the page may show them, and an earlier edit is recognized by what the server rendered.
	const earlier = signals.totalDirtyCount.value === 0 ? sortEarlierEdits(rendered) : null
	const taken = takeStoredEdits(rendered, earlier?.adopted)
	const { stored } = taken

	// Paint saved edits before awaiting the manifest so slow fetches don't show stale text.
	// The captured pre-paint state is read by the wiring loop later as the pendingChange origin —
	// without it the source writer would search the source file for the already-edited text.
	const preEagerPaintDomState = contentUnderEdits(
		rendered,
		new Set(Object.keys(stored.savedEdits)),
		(el, id) => {
			const change = signals.getPendingChange(id)
			return change?.element === el ? change : undefined
		},
	)
	for (const [cmsId, edit] of Object.entries(stored.savedEdits)) {
		const el = document.querySelector(`[${CSS.ID_ATTRIBUTE}="${cmsId}"]`) as HTMLElement | null
		if (!el) continue
		// An entry field the host edits is not painted; the wiring loop drops its edit.
		if (entryHandoverFor(el)) {
			preEagerPaintDomState.delete(cmsId)
			continue
		}
		// The edits of elements in it are painted by themselves: its own copy may hold an older state of them.
		if (ownContent(el.innerHTML) !== ownContent(edit.currentHTML)) {
			earlyPaint.push({ el, html: el.innerHTML, shown: textOfHtml(edit.currentHTML) })
			el.innerHTML = edit.currentHTML
		}
	}

	try {
		let manifest = await fetchManifest()
		// An element located on demand (see `handleLockedClick`) has to be located again, or its stored edit has nowhere to go.
		for (const id of editsToLocate(taken, manifest)) {
			if (editModeSignal.aborted) return
			manifest = await fetchPageManifest(id).catch(() => manifest)
		}
		// Edit mode was stopped or started again while the manifest loaded, maybe on another page.
		if (editModeSignal.aborted) return
		signals.setManifest(manifest)
		const entryCount = getManifestEntryCount(manifest)
		logDebug(config.debug, 'Loaded manifest with', entryCount, 'entries')
		fieldBaseHashesLoading = loadFieldBaseHashes(config.apiBase, manifest)
	} catch (err) {
		console.error('[CMS] Failed to load manifest:', err)
		// Nothing tracks the edits: left painted, they would be taken for the page's own content by the next start.
		if (!editModeSignal.aborted) undoEarlyPaint()
		return
	}
	const showRendered = (cmsId: string) => {
		const painted = preEagerPaintDomState.get(cmsId)
		const el = document.querySelector(`[${CSS.ID_ATTRIBUTE}="${cmsId}"]`)
		if (painted && el) showOwnContent(el, painted.html)
	}
	// Without the page's entries (only the site's manifest loaded) nothing can be told of the edits: they stay stored.
	const isPageKnown = getManifestEntryCount(signals.manifest.value) > 0
	if (isPageKnown) dropChangedEdits(taken, signals.manifest.value).forEach(showRendered)
	else undoEarlyPaint()
	earlyPaint = []
	const handedOver = new Set<string>()
	wirePage({
		config,
		manifest: signals.manifest.value,
		signal: editModeSignal,
		onStateChange,
		...stored,
		preEagerPaintDomState,
		handedOver,
		page: rendered,
		// An edit still tracked from before edit mode was off began on what the page was then.
		origins: movedOrigins(id => isTracked(id) ? id : undefined),
		wired: new Map(),
		guessed: new Set(),
		isManifestOld: false,
	})
	if (isPageKnown) dropUntrackedEdits(taken, handedOver).forEach(showRendered)
	if (taken.isLost) signals.showToast(STRINGS.editor.unsavedEditDropped, 'info', taken.lostTexts.join('\n\n'))
	// Where the page's own could not be stored, the earlier keys hold the only copy: the next load sorts them again.
	if (earlier && isPageKnown && !taken.isUnwritten) settleEarlierEdits(earlier, stored)
	stopWatchingPage = watchPageUpdates(() => editSession?.wired ?? new Map(), handlePageUpdate)
	document.addEventListener('selectionchange', trackCaret)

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

/** Stops waiting for the person to close the message about edits of an earlier editor, and takes the message away. */
let withdrawEarlierEditsMessage: (() => void) | null = null

/**
 * Tell what became of the unsaved edits an earlier editor left. Those on the page are stored with it by now. The
 * others stay under the earlier keys until the person closes the message with their texts: a reload may take the
 * message away unread, and the page they were made on may be opened next.
 */
function settleEarlierEdits({ adopted, leftBeside, damaged }: EarlierEdits, stored: StoredEdits): void {
	withdrawEarlierEditsMessage?.()
	const left = leftBeside(stored)
	keepEarlierEdits(left, damaged)
	if ([...Object.keys(adopted.savedEdits), ...Object.keys(adopted.savedImageEdits)].some(id => stored.savedEdits[id] || stored.savedImageEdits[id])) {
		signals.showToast(STRINGS.editor.earlierEditsBack, 'info')
	}
	const texts = [...textsOf(left), ...textsOfDamaged(damaged)]
	// What says nothing changed nothing.
	if (texts.length === 0) return keepEarlierEdits()
	const toast = signals.showToast(STRINGS.editor.earlierEditsLeft, 'info', texts.join('\n\n'))
	const stop = signals.toasts.subscribe((toasts) => {
		if (toasts.some(({ id }) => id === toast)) return
		withdrawEarlierEditsMessage = null
		stop()
		keepEarlierEdits()
	})
	withdrawEarlierEditsMessage = () => {
		withdrawEarlierEditsMessage = null
		stop()
		signals.removeToast(toast)
	}
}

/** The stored edits painted by a start of edit mode that still waits for its manifest, each with what the page had there. */
let earlyPaint: Array<{ el: HTMLElement; html: string; shown: string }> = []

/** Give the page back what it rendered, when that start is stopped, replaced by another or fails. The edits stay stored. */
function undoEarlyPaint(): void {
	// In reverse: an element inside another one was painted after it. One a page update rewrote meanwhile is left alone.
	for (const { el, html, shown } of earlyPaint.reverse()) {
		if (textOfHtml(el.innerHTML) === shown) el.innerHTML = html
	}
	earlyPaint = []
}

/**
 * Stop tracking what the page does not show any more. Edits stay tracked when edit mode is off, but nothing
 * watches the page then: after an update their IDs may name other elements. The stored copy of such an edit
 * is judged by its place like after a reload.
 */
function forgetReplacedChanges(): void {
	const forget = <C extends { element: HTMLElement }>(changes: ReadonlyMap<string, C>, isShown: (change: C) => boolean): Map<string, C> =>
		new Map([...changes].filter(([id, change]) => {
			const { element } = change
			return element.isConnected && element.getAttribute(CSS.ID_ATTRIBUTE) === id && isShown(change)
		}))
	const hasClasses = (el: HTMLElement, classes: Array<string | undefined>) =>
		classes.every(name => !name || name.split(/\s+/).every(c => el.classList.contains(c)))
	const values = (attributes: Record<string, Attribute>) => Object.values(attributes).map(({ value }) => value)
	const hasAttribute = (el: HTMLElement, name: string, value: string | undefined) => {
		const shown = el.getAttribute(name)
		// The editor sets a boolean attribute without a value, and removes one that is off or empty.
		return shown === null ? !value || value === 'false' : shown === value || (shown === '' && value === 'true')
	}
	signals.batch(() => {
		signals.pendingChanges.value = forget(
			signals.pendingChanges.value,
			({ element, currentHTML }) => ownContent(element.innerHTML) === ownContent(currentHTML),
		)
		signals.pendingImageChanges.value = forget(
			signals.pendingImageChanges.value,
			({ element, newSrc, newAlt }) => element.getAttribute('src') === newSrc && (element.getAttribute('alt') ?? '') === newAlt,
		)
		signals.pendingColorChanges.value = forget(
			signals.pendingColorChanges.value,
			({ element, newClasses }) => hasClasses(element, values(newClasses)),
		)
		signals.pendingBgImageChanges.value = forget(
			signals.pendingBgImageChanges.value,
			({ element, ...change }) => hasClasses(element, [change.newBgImageClass, change.newBgSize, change.newBgPosition, change.newBgRepeat]),
		)
		signals.pendingAttributeChanges.value = forget(
			signals.pendingAttributeChanges.value,
			({ element, originalAttributes, newAttributes }) =>
				Object.entries(newAttributes).every(([name, { value }]) => value === originalAttributes[name]?.value || hasAttribute(element, name, value)),
		)
	})
}

/** The HTML of an element without what is not its own: the content of the CMS elements in it, which have edits of their own, and what the editor set. */
function ownContent(html: string): string {
	const template = document.createElement('template')
	template.innerHTML = html
	for (const inner of template.content.querySelectorAll(`[${CSS.ID_ATTRIBUTE}]`)) {
		const mark = document.createElement('i')
		mark.setAttribute(CSS.ID_ATTRIBUTE, inner.getAttribute(CSS.ID_ATTRIBUTE) ?? '')
		inner.replaceWith(mark)
	}
	for (const editable of template.content.querySelectorAll('[contenteditable]')) editable.removeAttribute('contenteditable')
	return template.innerHTML
}

/** Put HTML in an element, leaving the CMS elements in it as they are: they are set up and may show edits of their own. */
function showOwnContent(el: Element, html: string): void {
	const template = document.createElement('template')
	template.innerHTML = html
	for (const inner of template.content.querySelectorAll(`[${CSS.ID_ATTRIBUTE}]`)) {
		if (inner.parentElement?.closest(`[${CSS.ID_ATTRIBUTE}]`)) continue
		const shown = el.querySelector(`[${CSS.ID_ATTRIBUTE}="${inner.getAttribute(CSS.ID_ATTRIBUTE)}"]`)
		if (shown) inner.replaceWith(shown)
	}
	el.replaceChildren(template.content)
}

/** Whether some unsaved edit of the element is tracked. */
function isTracked(id: string): boolean {
	return Object.values(signals.changeRegistry).some(({ mapSignal }) => mapSignal.value.has(id))
}

/**
 * What the server rendered in the elements whose content an edit is about to be painted over: the edited
 * ones, and those around them, whose own edits start from the page without the inner one. An element
 * still set up may show an edit already, so what it was tracked with counts.
 */
function contentUnderEdits(
	page: readonly PageElement[],
	edited: ReadonlySet<string>,
	trackedChange: (el: HTMLElement, id: string) => PendingChange | undefined,
): EditSession['preEagerPaintDomState'] {
	const inner = page.filter(({ id }) => edited.has(id)).map(({ el }) => el)
	return new Map(
		page.filter(({ el }) => inner.some(other => el.contains(other))).map(({ id, el }) => {
			const tracked = trackedChange(el, id)
			return [id, tracked ? { html: tracked.originalHTML, text: tracked.originalText } : { html: el.innerHTML, text: getEditableTextFromElement(el) }]
		}),
	)
}

/**
 * A client router put another page in the document. The edits of the old one stay stored under its own
 * path: here their IDs name other elements. Edit mode, when on, starts over on the new page.
 */
export function handlePageChange(config: CmsConfig, onStateChange?: () => void): void {
	const wasEditing = signals.isEditing.value
	if (wasEditing) stopEditMode(onStateChange)
	notePageShown()
	signals.batch(() => {
		for (const { mapSignal } of Object.values(signals.changeRegistry)) mapSignal.value = new Map()
		signals.setCurrentEditingId(null)
	})
	setEditPlaces(new Map())
	clearOrigins()
	clearHistory()
	if (wasEditing) void startEditMode(config, onStateChange)
	else signals.loadManifest().catch(() => {})
}

/** Make every CMS element on the page editable for the session, and remember which ones the page had. */
function wirePage(session: EditSession): void {
	editSession = session
	takeOrigins(session.page, session.manifest, session.origins)
	getAllCmsElements().forEach(el => {
		wireElement(el, session)
		const id = el.getAttribute(CSS.ID_ATTRIBUTE)
		if (id) session.wired.set(el, id)
	})
	placeTrackedEdits()
	setEditPlaces(placesOf(session.page))
	if (session.handedOver.size > 0) {
		removeStoredEdits(session.handedOver)
		forgetHistory(session.handedOver)
	}
}

/**
 * Edits of classes and attributes say themselves where they are written. One that was stored, or tracked while
 * edit mode was off, gets the lines its element has now. Where someone else changed the same value it keeps the
 * old ones, and the server refuses it. An element without an edit gets its lines too: the first one starts from them.
 */
function placeTrackedEdits(): void {
	const place = (
		original: Record<string, Attribute>,
		edited: Record<string, Attribute>,
		isDirty: boolean,
		fresh: Record<string, Attribute> | undefined,
	) => {
		if (!fresh) return undefined
		if (!isDirty && Object.keys({ ...original, ...fresh }).some(name => original[name]?.value !== fresh[name]?.value)) return undefined
		const placed = rebaseAttributes(original, edited, fresh)
		return placed.isDirty === isDirty && !placed.overwrites ? placed : undefined
	}
	signals.batch(() => {
		for (const [id, change] of signals.pendingColorChanges.value) {
			const placed = place(change.originalClasses, change.newClasses, change.isDirty, originOf(id)?.entry.colorClasses)
			if (placed) {
				signals.setPendingColorChange(id, { ...change, originalClasses: placed.original, newClasses: placed.edited })
			}
		}
		for (const [id, change] of signals.pendingAttributeChanges.value) {
			const placed = place(change.originalAttributes, change.newAttributes, change.isDirty, originOf(id)?.entry.attributes)
			if (placed) {
				signals.setPendingAttributeChange(id, { ...change, originalAttributes: placed.original, newAttributes: placed.edited })
			}
		}
	})
}

/** What the server rendered in an element, where an unsaved edit is painted over it. */
function renderedState(el: HTMLElement, id: string): RenderedState {
	const text = signals.getPendingChange(id)
	const image = signals.getPendingImageChange(id)
	const attribute = signals.getPendingAttributeChange(id)
	return {
		html: text?.element === el ? text.originalHTML : undefined,
		src: image?.element === el ? image.originalSrc : undefined,
		href: attribute?.element === el && attribute.isDirty ? attribute.originalAttributes.href?.value : undefined,
	}
}

/** The session whose elements are set up; `null` outside edit mode. */
let editSession: EditSession | null = null
let stopWatchingPage: (() => void) | null = null
/** Where the caret is in the text being edited. An update moves it before anything can be read from the page. */
let caret: { el: HTMLElement; selection: TextSelection } | null = null
/** The manifest of the last page update being loaded; a save waits for it, since the old one names the old source. */
let pageUpdate: Promise<void> | null = null
/** Settles, never rejecting, when the running save ends. */
let runningSave: Promise<void> | null = null
/** An element the running save sent an edit of: its ID now, and what the server renders in it once it is written. */
interface SentEdit {
	id: string
	content: RenderedState
}
/** The edits of the running save by the CMS ID each was sent under; an element an update removed is not in it. */
let sentEdits: Map<string, SentEdit> | null = null

function trackCaret(): void {
	const el = document.activeElement
	if (!(el instanceof HTMLElement) || !editSession?.wired.has(el)) return
	const selection = readTextSelection(el)
	if (selection) caret = { el, selection }
}

/**
 * The dev server patched the page to a new render (after every save, or a change from outside). Set the
 * page up again at once, so typing goes on, then once more with the new render's manifest: the source
 * lines and texts the next save sends are the new ones.
 */
function handlePageUpdate(): void {
	followPageUpdate()
}

/**
 * The same for a page the editor itself put a new render in. `known` are the IDs the elements that stayed
 * have now, by the ones they had: unsaved edits go with them however far they moved.
 */
export function followPageUpdate(known?: ReadonlyMap<string, string>): void {
	const session = editSession
	if (!session) return
	signals.setShowingOriginal(false)
	restorePage(session, null, known)
	if (editSession) loadUpdatedManifest(editSession)
}

/** Load the manifest of the new render. When that fails the edits stay as they are, and the next save tries again. */
function loadUpdatedManifest(session: EditSession): void {
	const update = fetchUpdatedManifest(session)
		.then((manifest) => {
			// Stopped, or updated again: that update loads its own.
			if (editSession !== session) return
			restorePage(session, manifest)
			// A running save keeps the hashes it writes; read them anew after it.
			fieldBaseHashesLoading = (runningSave ?? Promise.resolve()).then(() => loadFieldBaseHashes(session.config.apiBase, manifest))
		})
		.catch((err: unknown) => console.error('[CMS] Failed to load manifest after a page update:', err))
		.finally(() => {
			if (pageUpdate === update) pageUpdate = null
		})
	pageUpdate = update
}

async function fetchUpdatedManifest(session: EditSession): Promise<CmsManifest> {
	let manifest = await fetchPageManifest()
	// An element located on demand (see `handleLockedClick`) has to be located in the new render as well, or its edit has nowhere to go.
	const edited = new Set(signals.dirtyChanges.value.map(([id]) => id))
	if (signals.currentEditingId.value) edited.add(signals.currentEditingId.value)
	for (const id of edited) {
		if (editSession !== session) break
		if (session.manifest.entries[id]?.sourcePath && !manifest.entries[id]?.sourcePath) manifest = await fetchPageManifest(id)
	}
	return manifest
}

/** Whether two manifest entries can be of the same element: their values come from the same file and collection entry. */
function isSameSource(before: ManifestEntry | undefined, after: ManifestEntry | undefined): boolean {
	if (!before?.sourcePath || !after?.sourcePath) return true
	return before.sourcePath === after.sourcePath && before.collectionName === after.collectionName && before.collectionSlug === after.collectionSlug
}

/**
 * Start the session over on the page as it is now, carrying unsaved edits, the undo history, open panels
 * and the caret to the elements they belong to. Without a manifest the old one is used, under the new IDs.
 */
function restorePage(session: EditSession, freshManifest: CmsManifest | null, known?: ReadonlyMap<string, string>): void {
	// Elements still set up (when only the manifest is new) show the edits, not what the server sent.
	const isSetUp = (el: HTMLElement, id: string) => session.wired.get(el) === id && el.hasAttribute('contenteditable')
	// So do those that stayed in a page the editor put a new render in, under the ID they had.
	const idBefore = new Map([...known ?? []].map(([before, now]) => [now, before]))
	const oldId = (id: string) => known ? idBefore.get(id) ?? '' : id
	const isIntact = (el: HTMLElement, id: string) => isSetUp(el, oldId(id))
	const after = listPageElements((el, id) => isIntact(el, id) ? renderedState(el, oldId(id)) : {})
	const savedContent = new Map([...sentEdits?.values() ?? []].map(({ id, content }) => [id, content]))
	const { matched, guessed } = matchPageElements(withSavedContent(session.page, after, savedContent), after, known)
	const renumbered = [...matched].some(([id, next]) => next.id !== id)
	const manifest = freshManifest ?? renumberManifest(session.manifest, matched, known)
	if (sentEdits) {
		sentEdits = new Map([...sentEdits].flatMap(([sentId, sent]): Array<[string, SentEdit]> => {
			const next = matched.get(sent.id)
			return next ? [[sentId, { ...sent, id: next.id }]] : []
		}))
	}
	const beingSaved = new Set([...sentEdits?.values() ?? []].map(sent => sent.id))
	/** Whether an unsaved edit lies over a value that someone else changed. What the running save writes is the user's own. */
	let isOverOther = false
	const noteOther = (id: string) => {
		isOverOther ||= !beingSaved.has(id)
	}

	editModeAbortController?.abort()
	editModeAbortController = new AbortController()
	disableAllInteractiveElements()

	let lost = 0
	const lostTexts: string[] = []
	const keepText = ({ element, newText, currentHTML }: PendingChange) => {
		lostTexts.push(hasOwnText(element) ? newText : readableText(currentHTML))
	}
	/** The unsaved changes of one kind, each with the element it belongs to now. One that belongs to none is taken off the page. */
	type Carried<C> = Array<[id: string, element: PageElement, change: C]>
	const carry = <C extends { isDirty: boolean; element: HTMLElement }>(
		changes: ReadonlyMap<string, C>,
		showOriginal: (change: C) => void,
		onLost?: (change: C) => void,
	): Carried<C> => {
		const carried: Carried<C> = []
		for (const [id, change] of changes) {
			if (!change.isDirty) continue
			const next = matched.get(id)
			const isOther = next && freshManifest && (guessed.has(id) || session.guessed.has(id))
				&& !isSameSource(session.manifest.entries[id], freshManifest.entries[next.id])
			if (next && !isOther) {
				carried.push([next.id, next, change])
				continue
			}
			lost++
			onLost?.(change)
			if (isSetUp(change.element, id)) showOriginal(change)
		}
		return carried
	}

	signals.batch(() => {
		const before = signals.pendingChanges.value
		// The first element is read, and painted, before those inside it.
		const texts = carry(signals.pendingChanges.value, showOriginalText, keepText).sort(([, a], [, b]) => after.indexOf(a) - after.indexOf(b))
		const images = carry(signals.pendingImageChanges.value, showOriginalImage)
		const colors = carry(signals.pendingColorChanges.value, showOriginalColors)
		const bgImages = carry(signals.pendingBgImageChanges.value, showOriginalBgImage)
		const attributes = carry(signals.pendingAttributeChanges.value, showOriginalAttributes)

		const savedEdits: SavedEdits = {}
		const rendered: EditSession['preEagerPaintDomState'] = new Map()
		let baseChanged = false
		for (const [id, { el }, change] of texts) {
			// An element that still shows its edit holds the newest content: what is nested in it may have been edited since.
			const intact = change.element === el && isIntact(el, id)
			const shownText = () => manifest.entries[id]?.isList ? getListText(el) : getEditableTextFromElement(el)
			const base = intact
				? { html: renumbered ? renameNestedIds(change.originalHTML, matched) : change.originalHTML, text: change.originalText }
				: { html: el.innerHTML, text: shownText() }
			const newText = renumbered ? renameNestedIds(change.newText, matched) : change.newText
			baseChanged ||= base.text !== change.originalText
			// The page has the edit by now: the server wrote it, and reported another change of the element as refused.
			// With formatting still there it does not: the edit took that off. A list can read the same and lead elsewhere.
			const isWritten = () =>
				manifest.entries[id]?.isList
					? isSameEdit(savedListItems(base.html).map(item => item.content), savedListItems(change.currentHTML).map(item => item.content))
					: !change.hasStyledContent && base.text === newText && !hasStyledContent(el)
			if (!intact && isWritten()) continue
			if (!intact && !showsTheSame(base.html, change.originalHTML, el)) noteOther(id)
			rendered.set(id, base)
			savedEdits[id] = {
				originalText: base.text,
				newText,
				currentHTML: intact ? el.innerHTML : renumbered ? renameNestedIds(change.currentHTML, matched) : change.currentHTML,
				hasStyledContent: change.hasStyledContent,
			}
		}
		// Painting an element replaces those nested in it, so each is looked up again.
		const refresh = (element: PageElement) => {
			if (!element.el.isConnected) element.el = document.querySelector<HTMLElement>(`[${CSS.ID_ATTRIBUTE}="${element.id}"]`) ?? element.el
			return element.el
		}
		const painted = texts.filter(([id]) => savedEdits[id])
		const trackedChange = (el: HTMLElement, id: string) => isIntact(el, id) ? before.get(oldId(id)) : undefined
		for (const [id, content] of contentUnderEdits(after, new Set(Object.keys(savedEdits)), trackedChange)) {
			if (!rendered.has(id)) rendered.set(id, content)
		}
		for (const [id, element] of painted) {
			const el = refresh(element)
			if (el.innerHTML !== savedEdits[id]!.currentHTML) el.innerHTML = savedEdits[id]!.currentHTML
		}
		for (const [id, element] of painted) savedEdits[id]!.currentHTML = refresh(element).innerHTML
		after.forEach(refresh)

		const savedImageEdits: SavedImageEdits = {}
		for (const [id, { el }, change] of images) {
			const { newSrc } = change
			const src = el.getAttribute('src') ?? ''
			const alt = el.getAttribute('alt') ?? ''
			// An edit that kept the alt keeps the one the page has now.
			const newAlt = change.newAlt === change.originalAlt ? alt : change.newAlt
			if (isIntact(el, id)) savedImageEdits[id] = change
			else if (src !== newSrc || alt !== newAlt) {
				if (src !== change.originalSrc) noteOther(id)
				savedImageEdits[id] = { originalSrc: src, newSrc, originalAlt: alt, newAlt, originalSrcSet: el.getAttribute('srcset') ?? '' }
			}
		}

		// Where a class or an attribute is written comes from the manifest, so these are put on the new one once it is here.
		const rebase = (
			id: string,
			original: Record<string, Attribute>,
			edited: Record<string, Attribute>,
			fresh: Record<string, Attribute> | undefined,
		) => {
			if (!fresh) return { original, edited, isDirty: true }
			const rebased = rebaseAttributes(original, edited, fresh)
			if (rebased.overwrites) noteOther(id)
			return rebased
		}
		const savedColorEdits: SavedColorEdits = {}
		for (const [id, , change] of colors) {
			const { original, edited, isDirty } = rebase(id, change.originalClasses, change.newClasses, freshManifest?.entries[id]?.colorClasses)
			if (isDirty) savedColorEdits[id] = { originalClasses: original, newClasses: edited }
		}
		const savedAttributeEdits: SavedAttributeEdits = {}
		for (const [id, , change] of attributes) {
			const { original, edited, isDirty } = rebase(id, change.originalAttributes, change.newAttributes, freshManifest?.entries[id]?.attributes)
			if (isDirty) savedAttributeEdits[id] = { originalAttributes: original, newAttributes: edited }
		}
		const savedBgImageEdits: SavedBackgroundImageEdits = {}
		for (const [id, , change] of bgImages) {
			const bg = freshManifest?.entries[id]?.backgroundImage
			const { original, edited, isDirty } = rebase(
				id,
				bgClasses(change.originalBgImageClass, change.originalBgSize, change.originalBgPosition, change.originalBgRepeat),
				bgClasses(change.newBgImageClass, change.newBgSize, change.newBgPosition, change.newBgRepeat),
				bg && bgClasses(bg.bgImageClass, bg.bgSize, bg.bgPosition, bg.bgRepeat),
			)
			if (!isDirty) continue
			savedBgImageEdits[id] = {
				originalBgImageClass: original.image?.value ?? '',
				newBgImageClass: edited.image?.value ?? '',
				originalBgSize: original.size?.value ?? '',
				newBgSize: edited.size?.value ?? '',
				originalBgPosition: original.position?.value ?? '',
				newBgPosition: edited.position?.value ?? '',
				originalBgRepeat: original.repeat?.value ?? '',
				newBgRepeat: edited.repeat?.value ?? '',
			}
		}

		const next: EditSession = {
			...session,
			manifest,
			signal: editModeAbortController!.signal,
			savedEdits,
			savedImageEdits,
			savedColorEdits,
			savedBgImageEdits,
			savedAttributeEdits,
			preEagerPaintDomState: rendered,
			handedOver: new Set(),
			page: after,
			origins: movedOrigins(id => matched.get(id)?.id),
			wired: new Map(),
			guessed: freshManifest ? new Set() : new Set([...session.guessed, ...guessed].flatMap(id => matched.get(id)?.id ?? [])),
			isManifestOld: !freshManifest,
		}
		const kinds = signals.changeRegistry
		for (const { mapSignal } of [kinds.text, kinds.image, kinds.color, kinds.bgImage, kinds.attribute]) mapSignal.value = new Map()
		signals.setManifest(next.manifest)
		wirePage(next)

		// The new render may not let an edited element be edited any more (its source is gone).
		const dropUnwired = <C>(
			carried: Carried<C>,
			saved: Record<string, unknown>,
			tracked: ReadonlyMap<string, unknown>,
			showOriginal: (change: C) => void,
			onLost?: (change: C) => void,
		) => {
			for (const [id, { el }, change] of carried) {
				if (!saved[id] || tracked.has(id) || next.handedOver.has(id)) continue
				showOriginal({ ...change, element: el })
				lost++
				onLost?.(change)
			}
		}
		dropUnwired(
			texts.map(([id, element, change]) => [id, element, { ...change, originalHTML: rendered.get(id)?.html ?? change.originalHTML }]),
			savedEdits,
			signals.pendingChanges.value,
			showOriginalText,
			keepText,
		)
		dropUnwired(images, savedImageEdits, signals.pendingImageChanges.value, showOriginalImage)
		dropUnwired(colors, savedColorEdits, signals.pendingColorChanges.value, showOriginalColors)
		dropUnwired(bgImages, savedBgImageEdits, signals.pendingBgImageChanges.value, showOriginalBgImage)
		dropUnwired(attributes, savedAttributeEdits, signals.pendingAttributeChanges.value, showOriginalAttributes)
		if (renumbered || baseChanged) clearHistory()
		else moveHistory(id => matched.get(id)?.el)

		const editingId = signals.currentEditingId.value
		if (editingId) signals.setCurrentEditingId(matched.get(editingId)?.id ?? null)
		if (renumbered) {
			moveTarget(signals.colorEditorState, matched, signals.closeColorEditor)
			moveTarget(signals.attributeEditorState, matched, signals.closeAttributeEditor)
		}
	})

	saveUnsavedEditsToStorage()
	if (lost > 0) signals.showToast(STRINGS.editor.editLostToUpdate, 'error', lostTexts.join('\n\n'))
	else if (isOverOther) signals.showToast(STRINGS.editor.editedElsewhere, 'info')

	restoreCaret(session, matched)
	session.onStateChange?.()
}

function restoreCaret(before: EditSession, matched: ReadonlyMap<string, PageElement>): void {
	if (!caret) return
	const id = before.wired.get(caret.el)
	const el = id === undefined ? undefined : matched.get(id)?.el
	// Focus that moved on (to the toolbar, a dialog, a field of the page) is left where it is.
	const active = document.activeElement
	if (!el || el.contentEditable !== 'true' || (active !== caret.el && active !== el && active !== document.body)) return
	if (active === document.body && signals.currentEditingId.value !== matched.get(id!)?.id) return
	if (active !== el) el.focus({ preventScroll: true })
	const now = readTextSelection(el)
	const { selection } = caret
	if (now?.start !== selection.start || now.end !== selection.end || now.item !== selection.item) writeTextSelection(el, selection)
	caret = { el, selection }
}

/**
 * The old render's manifest under the new render's IDs, until the new one loads. An element new to the page is not in it.
 * A field of an element in `known` is where its mark says now: the editor moved it in the file and on the page.
 */
function renumberManifest(
	manifest: CmsManifest,
	matched: ReadonlyMap<string, PageElement>,
	known?: ReadonlyMap<string, string>,
): CmsManifest {
	const entries: CmsManifest['entries'] = {}
	for (const [id, next] of matched) {
		const entry = manifest.entries[id]
		if (!entry) continue
		const address = known?.has(id) && entry.fieldAddress ? next.el.getAttribute('data-nua-field') : null
		const fieldPath = address ? parseFieldAddress(address)?.path : undefined
		if (address && fieldPath !== undefined && address !== entry.fieldAddress) {
			entries[next.id] = { ...entry, id: next.id, fieldAddress: address, fieldPath }
		} else entries[next.id] = next.id === id ? entry : { ...entry, id: next.id }
	}
	return { ...manifest, entries }
}

/** Point an open panel at the element it was opened for, or close it when the update removed that. */
function moveTarget<S extends { targetElementId: string | null }>(
	state: { value: S },
	matched: ReadonlyMap<string, PageElement>,
	close: () => void,
): void {
	const id = state.value.targetElementId
	if (id === null) return
	const next = matched.get(id)
	if (next) state.value = { ...state.value, targetElementId: next.id }
	else close()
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
	if (result.sourceHash) entryWritten?.(key, baseHash, result.sourceHash)
	return { success: true }
}

/** The operations on the page's sections that are not written, or not shown by the page, yet; `null` when there are none. */
let sectionUpdate: Promise<void> | null = null

/** Let a save wait for these operations: until then the page's elements have the places in the file they had before them. */
export function holdSavesFor(update: Promise<void>): void {
	const held = update.finally(() => {
		if (sectionUpdate === held) sectionUpdate = null
	})
	sectionUpdate = held
}

/** The hash a text save of the entry would send, once nothing else is writing or reading it; none when the entry may not be written. */
export async function readyEntryHash(key: string): Promise<string | undefined> {
	if (runningSave) await runningSave
	// oxlint-disable-next-line no-unmodified-loop-condition -- another update sets it while this one is awaited
	while (pageUpdate) await pageUpdate
	await fieldBaseHashesLoading
	return fieldBaseHashes.get(key)
}

/** What an operation on the entry's sections left in the file, for the next one. */
export function setEntryHash(key: string, hash: string | undefined): void {
	if (hash) fieldBaseHashes.set(key, hash)
	else fieldBaseHashes.delete(key)
}

type EntryWritten = (key: string, before: string, after: string) => void
let entryWritten: EntryWritten | null = null

/** Hear of each write a text save or a list item control made to an entry, with the file's hash before and after it. */
export function watchEntryWrites(listener: EntryWritten): () => void {
	entryWritten = listener
	return () => {
		if (entryWritten === listener) entryWritten = null
	}
}

/** Save the edits of marked fields under the hashes the page has. */
async function saveMarkedFields(apiBase: string, edits: FieldEdit[]): Promise<Awaited<ReturnType<typeof saveFieldEdits>>> {
	await fieldBaseHashesLoading
	const before = new Map(fieldBaseHashes)
	try {
		return await saveFieldEdits(apiBase, edits, fieldBaseHashes)
	} finally {
		for (const [key, hash] of before) {
			const after = fieldBaseHashes.get(key)
			if (after !== undefined && after !== hash) entryWritten?.(key, hash, after)
		}
	}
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
	/** The page's CMS elements as the server rendered them, to find them again after a page update. */
	page: PageElement[]
	/** What the elements were edited from before this session set them up, by their IDs in it. */
	origins: EditOrigins
	/** The elements set up for the session, with the ID each had. */
	wired: Map<HTMLElement, string>
	/** Elements found again after an update only by their place, until the new manifest says whether they are the same. */
	guessed: Set<string>
	/** Whether the page was updated and the manifest of that render has not loaded. */
	isManifestOld: boolean
}

/** Leave an element that cannot be saved uneditable; a click tells why, and looks for its source. */
function lockElement(el: HTMLElement, session: EditSession): void {
	makeElementNonEditable(el)
	el.setAttribute(CSS.LOCKED_ATTRIBUTE, 'true')
	el.addEventListener('click', event => handleLockedClick(event, session), { signal: session.signal, capture: true })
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

	// Skip component blocks - they should not be contentEditable
	// Components are marked with data-cms-component-id and are block-level editable
	if (isComponentBlock(el, currentManifest.entries)) {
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

	// Without an origin the manifest describes another element under this ID, so where an edit of this one belongs is
	// not known. Without a source path the writer has nowhere to persist anything, an image included. Either way the
	// element is locked and a click says why.
	if (!originOf(cmsId) || !manifestEntry?.sourcePath) {
		logDebug(config.debug, 'Skipping element without a certain source:', cmsId)
		lockElement(el, session)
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
	const isList = manifestEntry.isList === true
	if (isList) setupListEditing(el, () => el.dispatchEvent(new Event('input', { bubbles: true })), editModeSignal)
	const isOwnText = hasOwnText(el)
	const insertText = (text: string, html: string, range: Range | null) => {
		if (isOwnText) {
			if (writeOwnText(el, range, collapseToSingleLine(text))) el.dispatchEvent(new Event('input', { bubbles: true }))
		} else if (!isList) applyPlainTextInsert(el, text, html, range, !stylingAllowed)
		else if (insertLines(el, text, range)) el.dispatchEvent(new Event('input', { bubbles: true }))
	}

	el.addEventListener('beforeinput', (e) => {
		if (e.inputType === 'historyUndo' || e.inputType === 'historyRedo') {
			e.preventDefault()
		}
		if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') {
			e.preventDefault()
			if (takesLineBreaks && insertLineBreakAtSelection(el)) {
				el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertLineBreak' }))
			}
			if (!takesLineBreaks && !isList && !manifestEntry.fieldAddress) notifySplitList(el)
		}
		if (!stylingAllowed && e.inputType?.startsWith('format')) {
			e.preventDefault()
			notifyFormattingBlocked()
		}
	}, { signal: editModeSignal })
	if (isOwnText) setupOwnText(el, editModeSignal)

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
		insertText(text, html, range)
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
		insertText(text, html, range)
	}, { signal: editModeSignal })

	// Setup color tracking for elements with colorClasses in manifest
	setupColorTracking(config, el, cmsId, savedColorEdits[cmsId])

	// Setup attribute tracking for elements with editable attributes in manifest
	setupAttributeTracking(config, el, cmsId, savedAttributeEdits[cmsId])

	if (!signals.pendingChanges.value.has(cmsId)) {
		const preEagerPaint = preEagerPaintDomState.get(cmsId)
		const originalHTML = preEagerPaint?.html ?? el.innerHTML
		const originalText = isList ? listTextOfHtml(originalHTML) : preEagerPaint?.text ?? getEditableTextFromElement(el)

		logDebug(config.debug, 'Setting up element:', cmsId, 'originalText:', originalText)

		const childCmsElements = getChildCmsElements(el)
		const savedEdit = savedEdits[cmsId]

		let currentHTML = el.innerHTML
		let newText = originalText
		let isDirty = false

		if (savedEdit) {
			// Use currentHTML for visual display, newText for the placeholder representation
			currentHTML = savedEdit.currentHTML
			newText = savedEdit.newText
			isDirty = true
			// Painted already as a rule; painting again would replace the elements nested in it.
			if (ownContent(el.innerHTML) !== ownContent(currentHTML)) el.innerHTML = currentHTML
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

			// The focus came back, as after a page update
			if (activeElement?.getAttribute(CSS.ID_ATTRIBUTE) === cmsId) return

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
		stopEditorClick(e)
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
	stopWatchingPage?.()
	stopWatchingPage = null
	document.removeEventListener('selectionchange', trackCaret)
	editSession = null
	caret = null
	undoEarlyPaint()
	cleanupHighlightSystem()
	onStateChange?.()

	// Close all open dialogs
	signals.closeAttributeEditor()
	signals.listLinkEditor.value = null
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
	const isList = signals.manifest.value.entries[cmsId]?.isList === true
	const newText = isList ? getListText(el) : hasStyled ? getEditableHtmlFromElement(el) : getEditableTextFromElement(el)

	const textChanged = newText !== change.originalText
	// Also consider as changed if HTML differs (e.g., styling like bold was applied)
	const htmlChanged = newHTML !== change.originalHTML && !hasOwnText(el)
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
	trackCaret()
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

function showOriginalText({ element, originalHTML }: PendingChange): void {
	element.innerHTML = originalHTML
}

function showOriginalImage({ element, originalSrc, originalAlt, originalSrcSet }: PendingImageChange): void {
	element.src = originalSrc
	element.alt = originalAlt
	if (originalSrcSet) element.setAttribute('srcset', originalSrcSet)
}

function showOriginalColors({ element, originalClasses, newClasses }: PendingColorChange): void {
	swapClasses(element, Object.values(newClasses).map(a => a.value), Object.values(originalClasses).map(a => a.value))
	element.style.backgroundColor = ''
	element.style.color = ''
}

function showOriginalAttributes({ element, originalAttributes }: PendingAttributeChange): void {
	applyAttributesToElement(element, originalAttributes)
}

function showOriginalBgImage(change: PendingBackgroundImageChange): void {
	const { element } = change
	swapClasses(
		element,
		[change.newBgImageClass, change.newBgSize, change.newBgPosition, change.newBgRepeat],
		[change.originalBgImageClass, change.originalBgSize, change.originalBgPosition, change.originalBgRepeat],
	)
	element.style.backgroundImage = ''
	element.style.backgroundSize = ''
	element.style.backgroundPosition = ''
	element.style.backgroundRepeat = ''
}

/** Take the classes `from` off an element and put `to` on it. One in both stays as the element has it. */
function swapClasses(element: HTMLElement, from: string[], to: string[]): void {
	const classes = element.className.split(/\s+/).filter(c => c && (!from.includes(c) || to.includes(c)))
	for (const c of to) if (c && !from.includes(c) && !classes.includes(c)) classes.push(c)
	element.className = classes.join(' ')
}

/**
 * Discard all pending changes and restore original content.
 * Note: Confirmation is handled by the caller (e.g., toolbar).
 */
export function discardAllChanges(onStateChange?: () => void): void {
	signals.pendingChanges.value.forEach((change) => {
		showOriginalText(change)
		makeElementNonEditable(change.element)
	})
	signals.pendingImageChanges.value.forEach(showOriginalImage)
	signals.pendingColorChanges.value.forEach(showOriginalColors)
	signals.pendingAttributeChanges.value.forEach(showOriginalAttributes)
	signals.pendingBgImageChanges.value.forEach(showOriginalBgImage)

	cleanupHighlightSystem()
	signals.discardSeoChanges()
	for (const { mapSignal } of Object.values(signals.changeRegistry)) {
		if (mapSignal !== signals.pendingSeoChanges) mapSignal.value = new Map()
	}
	clearAllEditsFromStorage()
	clearHistory()
	stopEditMode(onStateChange)
}

/** Whether what was sent is still what the change holds, or the user went on editing while the save ran. */
function isSameEdit(sent: unknown, now: unknown): boolean {
	return JSON.stringify(sent) === JSON.stringify(now)
}

/** The values a save wrote, each with the place in the source known now: an update during the save can have moved it. */
function savedAttributes(sent: Record<string, Attribute>, now: Record<string, Attribute>): Record<string, Attribute> {
	return Object.fromEntries(Object.entries(sent).map(([name, attribute]) => [name, { ...attribute, ...now[name], value: attribute.value }]))
}

function saveUnsavedEditsToStorage(): void {
	saveEditsToStorage(signals.pendingChanges.value)
	saveImageEditsToStorage(signals.pendingImageChanges.value)
	saveColorEditsToStorage(signals.pendingColorChanges.value)
	saveBgImageEditsToStorage(signals.pendingBgImageChanges.value)
	saveAttributeEditsToStorage(signals.pendingAttributeChanges.value)
}

/**
 * Save all dirty changes to the server.
 */
export async function saveAllChanges(
	config: CmsConfig,
	onStateChange?: () => void,
): Promise<{ success: boolean; updated: number; errors?: Array<{ cmsId: string; error: string }> }> {
	if (sectionUpdate) {
		signals.isSaving.value = true
		// oxlint-disable-next-line no-unmodified-loop-condition -- another operation sets it while this one is awaited
		while (sectionUpdate) await sectionUpdate
		signals.isSaving.value = false
	}
	// The old manifest names lines and texts the source no longer has. An update can come while another one loads.
	if (editSession?.isManifestOld && !pageUpdate) loadUpdatedManifest(editSession)
	if (pageUpdate) {
		signals.isSaving.value = true
		// oxlint-disable-next-line no-unmodified-loop-condition -- another update sets it while this one is awaited
		while (pageUpdate) await pageUpdate
		signals.isSaving.value = false
	}
	if (editSession?.isManifestOld) throw new Error(STRINGS.editor.manifestNotLoaded)
	const session = editSession
	const save = saveDirtyChanges(config, onStateChange)
	const settled = save.then(() => {}, () => {})
	runningSave = settled
	void settled.then(() => {
		if (runningSave !== settled) return
		const isSent = sentEdits !== null
		runningSave = null
		sentEdits = null
		// What was saved, and maybe the lines below it, is not what the origins say. Not every server updates the page at once.
		// Edit mode can also have started while the save ran.
		if (isSent && editSession && (editSession === session || !session) && !pageUpdate) loadUpdatedManifest(editSession)
	})
	return save
}

async function saveDirtyChanges(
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
	const visit = currentVisit()
	const url = shownPageUrl()
	const sent = [dirtyChanges, dirtyImageChanges, dirtyColorChanges, dirtyBgImageChanges, dirtyAttributeChanges].flatMap(list => list.map(([id]) => id))
	sentEdits = new Map(sent.map(id => [id, {
		id,
		content: {
			html: dirtyChanges.find(([textId]) => textId === id)?.[1].currentHTML,
			src: dirtyImageChanges.find(([imageId]) => imageId === id)?.[1].newSrc,
			href: dirtyAttributeChanges.find(([linkId]) => linkId === id)?.[1].newAttributes.href?.value,
		},
	}]))
	try {
		const manifest = signals.manifest.value
		const entryOf = (cmsId: string): ManifestEntry | undefined => originOf(cmsId)?.entry
		/** `places` say where a class or an attribute is written; the hash has to be of the render its line is from. */
		const originFor = (cmsId: string, ...places: Array<Attribute | undefined>): Pick<ChangePayload, 'origin' | 'sourceFileHash'> => {
			const origin = originOf(cmsId)
			const place = places.find(candidate => candidate?.sourceLine) ?? origin?.entry
			return origin ? { origin: changeOrigin(origin), sourceFileHash: place?.sourceFileHash } : {}
		}

		// An element marked with a field address is written through it; everything else by its source snippet.
		const fieldEdits: FieldEdit[] = []
		const fallbackOf = (element: HTMLElement | undefined) => element?.closest('[data-nua-fallback]')?.getAttribute('data-nua-fallback') ?? undefined
		for (const [cmsId, change] of dirtyChanges) {
			const address = entryOf(cmsId)?.fieldAddress
			if (!address) continue
			const multiline = getMarkedFieldType(manifest, entryOf(cmsId)) === 'textarea'
			fieldEdits.push({ cmsId, address, value: multiline ? fieldTextValue(change.newText) : change.newText, fallbackFrom: fallbackOf(change.element) })
		}
		for (const [cmsId, change] of dirtyImageChanges) {
			const address = entryOf(cmsId)?.fieldAddress
			if (address) fieldEdits.push({ cmsId, address, value: change.newSrc, fallbackFrom: fallbackOf(change.element) })
		}
		const bySnippet = <T>(list: Array<[string, T]>) => list.filter(([cmsId]) => !entryOf(cmsId)?.fieldAddress)

		const changes: ChangePayload[] = bySnippet(dirtyChanges).map(([cmsId, change]) => {
			const entry = entryOf(cmsId)

			const payload: ChangePayload = {
				cmsId,
				...originFor(cmsId),
				newValue: change.newText,
				originalValue: entry?.text ?? change.originalText,
				sourcePath: entry?.sourcePath ?? '',
				sourceLine: entry?.sourceLine ?? 0,
				sourceSnippet: entry?.sourceSnippet ?? '',
			}

			if (entry?.isList) {
				payload.listItems = getListItems(change.element)
				payload.listItemMarks = getListItemMarks(change.element)
				payload.originalListItems = listItemsOfHtml(change.originalHTML)
				payload.originalListItemMarks = listItemMarksOfHtml(change.originalHTML)
				return payload
			}
			const prop = entry?.propAddress ? parsePropAddress(entry.propAddress)?.prop : undefined
			if (prop !== undefined) return { ...payload, propName: prop }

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
			const entry = entryOf(cmsId)
			changes.push({
				cmsId,
				...originFor(cmsId),
				newValue: change.newSrc,
				originalValue: change.originalSrc,
				sourcePath: entry?.sourcePath ?? '',
				sourceLine: entry?.sourceLine ?? 0,
				sourceSnippet: entry?.sourceSnippet ?? '',
				imageChange: {
					newSrc: change.newSrc,
					// A kept alt is not sent: the server would write the rendered text over an expression in the source.
					...(change.newAlt !== change.originalAlt && { newAlt: change.newAlt }),
				},
			})
		})

		// Add color changes to the payload
		dirtyColorChanges.forEach(([cmsId, change]) => {
			// For each color type that changed, add a separate change entry
			const { originalClasses, newClasses } = change
			const entry = entryOf(cmsId)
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
						...originFor(cmsId, newAttr, origAttr, ...classTypes.flatMap(name => [newClasses[name], originalClasses[name]])),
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
			const entry = entryOf(cmsId)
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
					...originFor(cmsId),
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
			const entry = entryOf(cmsId)
			// One change each: the values of two attributes can come from two files.
			for (const attributeChange of buildAttributeChangePayload(originalAttributes, newAttributes)) {
				const { attributeName } = attributeChange
				changes.push({
					cmsId,
					...originFor(cmsId, newAttributes[attributeName], originalAttributes[attributeName]),
					newValue: '',
					originalValue: '',
					sourcePath: attributeChange.sourcePath ?? entry?.sourcePath ?? '',
					sourceLine: attributeChange.sourceLine ?? entry?.sourceLine ?? 0,
					sourceSnippet: attributeChange.sourceSnippet ?? entry?.sourceSnippet ?? '',
					attributeChanges: [attributeChange],
				})
			}
		})

		// Add SEO changes to the payload
		changes.push(...await signals.placeSeoChanges(dirtySeoChanges.map(([, change]) => change)))

		const fieldResult = fieldEdits.length > 0 ? await saveMarkedFields(config.apiBase, fieldEdits) : { updated: 0 }
		const batchResult = changes.length > 0
			? await saveBatchChanges(config.apiBase, {
				changes,
				meta: {
					source: 'inline-editor',
					url,
				},
			})
			: { updated: 0 }
		const errors = [...(fieldResult.errors ?? []), ...(batchResult.errors ?? [])]
		const result = { updated: fieldResult.updated + batchResult.updated, ...(errors.length > 0 ? { errors } : {}) }

		// The page was left meanwhile: its IDs name elements of another one now. What was saved is still
		// stored for the old page, and is recognized there as written.
		if (visit !== currentVisit()) return { success: errors.length === 0, ...result }

		// Mark what was sent as saved. An edit made while the save ran was not sent, so it stays dirty, and
		// so does a change the server refused: the next page update would replace it otherwise. The answer names
		// elements, not kinds of change, so with one refused all of the element's stay; the next update tells
		// which of them the page has. An update during the save can have given the elements other IDs.
		const refused = new Set(errors.map(error => error.cmsId))
		const savedAs = (sentId: string) => refused.has(sentId) ? undefined : sentEdits?.get(sentId)?.id
		signals.batch(() => {
			dirtyChanges.forEach(([sentId, sent]) => {
				const cmsId = savedAs(sentId)
				if (cmsId === undefined) return
				signals.updatePendingChange(cmsId, (c) => {
					const isSaved = isSameEdit(sent.newText, c.newText)
						&& (!signals.manifest.value.entries[cmsId]?.isList || isSameEdit(savedListItems(sent.currentHTML), savedListItems(c.element.innerHTML)))
					return {
						...c,
						originalText: sent.newText,
						originalHTML: isSaved ? c.element.innerHTML : sent.currentHTML,
						currentHTML: c.element.innerHTML,
						isDirty: !isSaved,
					}
				})
			})

			dirtyImageChanges.forEach(([sentId, sent]) => {
				const cmsId = savedAs(sentId)
				if (cmsId === undefined) return
				signals.updatePendingImageChange(cmsId, (c) => ({
					...c,
					originalSrc: sent.newSrc,
					originalAlt: sent.newAlt,
					isDirty: !isSameEdit([sent.newSrc, sent.newAlt], [c.newSrc, c.newAlt]),
				}))
			})

			dirtyColorChanges.forEach(([sentId, sent]) => {
				const cmsId = savedAs(sentId)
				if (cmsId === undefined) return
				signals.updatePendingColorChange(cmsId, (c) => ({
					...c,
					originalClasses: savedAttributes(sent.newClasses, c.originalClasses),
					isDirty: checkAttributesDirty(sent.newClasses, c.newClasses),
				}))
			})

			dirtyBgImageChanges.forEach(([sentId, sent]) => {
				const cmsId = savedAs(sentId)
				if (cmsId === undefined) return
				signals.updatePendingBgImageChange(cmsId, (c) => ({
					...c,
					originalBgImageClass: sent.newBgImageClass,
					originalBgSize: sent.newBgSize,
					originalBgPosition: sent.newBgPosition,
					originalBgRepeat: sent.newBgRepeat,
					isDirty: !isSameEdit(
						[sent.newBgImageClass, sent.newBgSize, sent.newBgPosition, sent.newBgRepeat],
						[c.newBgImageClass, c.newBgSize, c.newBgPosition, c.newBgRepeat],
					),
				}))
			})

			dirtyAttributeChanges.forEach(([sentId, sent]) => {
				const cmsId = savedAs(sentId)
				if (cmsId === undefined) return
				signals.updatePendingAttributeChange(cmsId, (c) => ({
					...c,
					originalAttributes: savedAttributes(sent.newAttributes, c.originalAttributes),
					isDirty: checkAttributesDirty(sent.newAttributes, c.newAttributes),
				}))
			})

			signals.markSeoChangesSaved(dirtySeoChanges.map(([, sent]) => sent).filter(({ id }) => !refused.has(id)))
		})
		setEditPlaces(placesOf(listPageElements(renderedState)))

		// A refused change is the only copy of what the user typed that still exists
		// outside the DOM, so the recovery snapshot and the undo history outlive a
		// failed save — clearing them first would lose the text on the next reload.
		if (result.errors && result.errors.length > 0) {
			console.error('[CMS] Save errors:', result.errors)
			return { success: false, updated: result.updated, errors: result.errors }
		}

		clearAllEditsFromStorage()
		saveUnsavedEditsToStorage()
		clearHistory()

		// Close the dialogs whose edits were sent. An entry in the Markdown editor or the form of a new page was
		// not: it has its own save, and closing it would lose what was typed there. An image can be picked for any
		// dialog that stays open.
		signals.closeAttributeEditor()
		signals.closeColorEditor()
		if (signals.dirtySeoChangesCount.value === 0) signals.closeSeoEditor()
		if (!signals.isMarkdownEditorOpen.value && !signals.isCreatePageOpen.value && !signals.isSeoEditorOpen.value) signals.resetMediaLibraryState()

		onStateChange?.()
		return { success: true, updated: result.updated }
	} catch (err) {
		console.error('[CMS] Save failed:', err)
		// Save all edits to storage on failure so they can be recovered
		if (visit === currentVisit()) saveUnsavedEditsToStorage()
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
		stopEditorClick(e)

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
		stopEditorClick(e)

		logDebug(config.debug, 'Markdown element clicked:', cmsId)
		const isDuringSave = signals.isSaving.value

		// Refresh manifest to get the latest content
		try {
			await signals.loadManifest()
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
			const result = await signals.readSavedEntry(config.apiBase, contentPath)

			if (!result) {
				signals.showToast(STRINGS.editor.markdownContentMissing, 'error')
				return
			}
			// Edit mode was set up again while this loaded (e.g. the host took over entry editing).
			if (signal.aborted) {
				// After a save the page update does it, and the element can have another ID now.
				if (isDuringSave && editSession && !signals.opensEntriesInParent.value) signals.showToast(STRINGS.editor.markdownPageUpdated, 'info')
				return
			}
			// An editor opened while this loaded can hold unsaved text: it stays.
			if (signals.isMarkdownEditorOpen.value) return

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
		// A replacement keeps the alt: it describes this use of the image, and the dialog has no field to show a new one in.
		signals.openMediaLibraryWithCallback((url: string) => {
			logDebug(config.debug, 'Image replacement selected:', { cmsId, url })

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
					currentAlt: currentChange.newAlt,
					wasDirty: currentChange.isDirty,
				})
			}

			// Update the image element
			el.src = url
			// Clear srcset so browser uses the new src
			el.removeAttribute('srcset')

			// Track the change
			const isDirty = url !== (currentChange?.originalSrc ?? originalSrc)

			signals.updatePendingImageChange(cmsId, (change) => ({
				...change,
				newSrc: url,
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
			swapClasses(el, Object.values(savedEdit.originalClasses).map(a => a.value), Object.values(savedEdit.newClasses).map(a => a.value))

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
			swapClasses(
				el,
				[savedEdit.originalBgImageClass, savedEdit.originalBgSize, savedEdit.originalBgPosition, savedEdit.originalBgRepeat],
				[savedEdit.newBgImageClass, savedEdit.newBgSize, savedEdit.newBgPosition, savedEdit.newBgRepeat],
			)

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
