import { computed, type ReadonlySignal, signal } from '@preact/signals'
import { findSeoField, seoFieldValue } from './seo-fields.ts'
import * as signals from './signals.ts'
import {
	saveAttributeEditsToStorage,
	saveBgImageEditsToStorage,
	saveColorEditsToStorage,
	saveEditsToStorage,
	saveImageEditsToStorage,
} from './storage.ts'
import type { Attribute, PageSeoData, UndoAction, UndoTextAction } from './types.ts'

// ============================================================================
// Undo/Redo Stack
// ============================================================================

const MAX_HISTORY = 100
const TEXT_DEBOUNCE_MS = 500

export const undoStack = signal<UndoAction[]>([])
export const redoStack = signal<UndoAction[]>([])

/**
 * Steps written to the file as they were done, not waiting for a save: the operations on a page's sections.
 * Each clears the steps above, so they are always older than those: undo comes to them last.
 */
export interface WrittenSteps {
	canUndo: ReadonlySignal<boolean>
	canRedo: ReadonlySignal<boolean>
	undo: () => void
	redo: () => void
}

const writtenSteps = signal<WrittenSteps | null>(null)

/** Take steps written at once into undo and redo; the result takes them out again. */
export function addWrittenSteps(steps: WrittenSteps): () => void {
	writtenSteps.value = steps
	return () => {
		if (writtenSteps.value === steps) writtenSteps.value = null
	}
}

export const canUndo = computed(() => undoStack.value.length > 0 || pendingTextAction !== null || writtenSteps.value?.canUndo.value === true)
export const canRedo = computed(() => redoStack.value.length > 0 || writtenSteps.value?.canRedo.value === true)

/** Guard flag to prevent re-recording during undo/redo application */
export let isApplyingUndoRedo = false

// ============================================================================
// Debounced Text Recording
// ============================================================================

let pendingTextAction: UndoTextAction | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null

function flushPendingText(): void {
	if (pendingTextAction) {
		pushUndo(pendingTextAction)
		pendingTextAction = null
	}
	if (debounceTimer) {
		clearTimeout(debounceTimer)
		debounceTimer = null
	}
}

/**
 * Record a text change with debouncing.
 * Rapid keystrokes to the same element are grouped into a single undo unit.
 */
export function recordTextChange(snapshot: UndoTextAction): void {
	if (isApplyingUndoRedo) return

	// If there's a pending action for the same element, extend it (keep original previous, update current)
	if (pendingTextAction && pendingTextAction.cmsId === snapshot.cmsId) {
		pendingTextAction = {
			...pendingTextAction,
			currentHTML: snapshot.currentHTML,
			currentText: snapshot.currentText,
		}
	} else {
		// Flush any existing pending action for a different element
		flushPendingText()
		pendingTextAction = snapshot
	}

	// Clear redo stack on new user action
	redoStack.value = []

	// Reset debounce timer
	if (debounceTimer) {
		clearTimeout(debounceTimer)
	}
	debounceTimer = setTimeout(flushPendingText, TEXT_DEBOUNCE_MS)
}

// ============================================================================
// Immediate Recording (non-text changes)
// ============================================================================

/**
 * Record a non-text change immediately (color, image, attribute, seo).
 */
export function recordChange(action: UndoAction): void {
	if (isApplyingUndoRedo) return

	// Flush any pending text action first
	flushPendingText()

	pushUndo(action)

	// Clear redo stack on new user action
	redoStack.value = []
}

// ============================================================================
// Stack Operations
// ============================================================================

function pushUndo(action: UndoAction): void {
	const stack = [...undoStack.value, action]
	if (stack.length > MAX_HISTORY) {
		stack.shift()
	}
	undoStack.value = stack
}

function pushRedo(action: UndoAction): void {
	const stack = [...redoStack.value, action]
	if (stack.length > MAX_HISTORY) {
		stack.shift()
	}
	redoStack.value = stack
}

// ============================================================================
// Perform Undo / Redo
// ============================================================================

export function performUndo(): void {
	// Flush pending text so it can be undone
	flushPendingText()

	const stack = undoStack.value
	if (stack.length === 0) return writtenSteps.value?.undo()

	const action = stack[stack.length - 1]!
	undoStack.value = stack.slice(0, -1)

	isApplyingUndoRedo = true
	try {
		applyReverse(action)
		pushRedo(action)
	} finally {
		isApplyingUndoRedo = false
	}
}

export function performRedo(): void {
	const stack = redoStack.value
	if (stack.length === 0) return writtenSteps.value?.redo()

	const action = stack[stack.length - 1]!
	redoStack.value = stack.slice(0, -1)

	isApplyingUndoRedo = true
	try {
		applyForward(action)
		pushUndo(action)
	} finally {
		isApplyingUndoRedo = false
	}
}

// ============================================================================
// Apply Logic (Reverse = Undo, Forward = Redo)
// ============================================================================

function scrollToElement(element: HTMLElement): void {
	if (!element.isConnected) return

	const rect = element.getBoundingClientRect()
	const inView = rect.top >= 0 && rect.bottom <= window.innerHeight
	if (!inView) {
		element.scrollIntoView({ behavior: 'smooth', block: 'center' })
	}
}

/** Registry of undo/redo handlers keyed by action type.
 *  Adding a new UndoAction variant forces a TypeScript error until its handlers are added here. */
type UndoHandlers = {
	[K in UndoAction['type']]: {
		applyReverse: (action: Extract<UndoAction, { type: K }>) => void
		applyForward: (action: Extract<UndoAction, { type: K }>) => void
	}
}

const undoRegistry: UndoHandlers = {
	text: {
		applyReverse: (action) => {
			scrollToElement(action.element)
			applyTextState(action.cmsId, action.element, action.previousHTML, action.previousText, action.wasDirty)
		},
		applyForward: (action) => {
			scrollToElement(action.element)
			applyTextState(action.cmsId, action.element, action.currentHTML, action.currentText, true)
		},
	},
	image: {
		applyReverse: (action) => {
			scrollToElement(action.element)
			applyImageState(action.cmsId, action.element, action.previousSrc, action.previousAlt, action.wasDirty)
		},
		applyForward: (action) => {
			scrollToElement(action.element)
			applyImageState(action.cmsId, action.element, action.currentSrc, action.currentAlt, true)
		},
	},
	color: {
		applyReverse: (action) => {
			scrollToElement(action.element)
			applyColorState(action.cmsId, action.element, action.previousClassName, action.previousStyleCssText, action.previousClasses, action.wasDirty)
		},
		applyForward: (action) => {
			scrollToElement(action.element)
			applyColorState(action.cmsId, action.element, action.currentClassName, action.currentStyleCssText, action.currentClasses, true)
		},
	},
	bgImage: {
		applyReverse: (action) => {
			scrollToElement(action.element)
			applyBgImageState(
				action.cmsId,
				action.element,
				action.previousClassName,
				action.previousStyleCssText,
				action.previousBgImageClass,
				action.previousBgSize,
				action.previousBgPosition,
				action.previousBgRepeat,
				action.wasDirty,
			)
		},
		applyForward: (action) => {
			scrollToElement(action.element)
			applyBgImageState(
				action.cmsId,
				action.element,
				action.currentClassName,
				action.currentStyleCssText,
				action.currentBgImageClass,
				action.currentBgSize,
				action.currentBgPosition,
				action.currentBgRepeat,
				true,
			)
		},
	},
	attribute: {
		applyReverse: (action) => {
			scrollToElement(action.element)
			applyAttributeState(action.cmsId, action.element, action.previousAttributes, action.wasDirty)
		},
		applyForward: (action) => {
			scrollToElement(action.element)
			applyAttributeState(action.cmsId, action.element, action.currentAttributes, true)
		},
	},
	seo: {
		applyReverse: (action) => {
			applySeoState(action.cmsId, action.previousValue, action.originalValue)
		},
		applyForward: (action) => {
			applySeoState(action.cmsId, action.currentValue, action.originalValue)
		},
	},
}

function applyReverse(action: UndoAction): void {
	const handlers = undoRegistry[action.type] as UndoHandlers[typeof action.type]
	handlers.applyReverse(action as any)
}

function applyForward(action: UndoAction): void {
	const handlers = undoRegistry[action.type] as UndoHandlers[typeof action.type]
	handlers.applyForward(action as any)
}

// ============================================================================
// State Application Helpers
// ============================================================================

function applyTextState(
	cmsId: string,
	element: HTMLElement,
	html: string,
	text: string,
	isDirty: boolean,
): void {
	if (element.isConnected) {
		element.innerHTML = html
	}

	signals.updatePendingChange(cmsId, (c) => ({
		...c,
		newText: text,
		currentHTML: html,
		isDirty,
	}))

	saveEditsToStorage(signals.pendingChanges.value)
}

function applyImageState(
	cmsId: string,
	element: HTMLImageElement,
	src: string,
	alt: string,
	isDirty: boolean,
): void {
	if (element.isConnected) {
		element.src = src
		element.alt = alt
		// When dirty (new image), clear srcset so browser uses src
		// When restoring to original, restore the original srcset
		const change = signals.getPendingImageChange(cmsId)
		if (isDirty) {
			element.removeAttribute('srcset')
		} else if (change?.originalSrcSet) {
			element.setAttribute('srcset', change.originalSrcSet)
		}
	}

	signals.updatePendingImageChange(cmsId, (c) => ({
		...c,
		newSrc: src,
		newAlt: alt,
		isDirty,
	}))

	saveImageEditsToStorage(signals.pendingImageChanges.value)
}

function applyColorState(
	cmsId: string,
	element: HTMLElement,
	className: string,
	styleCssText: string,
	classes: Record<string, Attribute>,
	isDirty: boolean,
): void {
	if (element.isConnected) {
		element.className = className
		element.style.cssText = styleCssText
	}

	signals.updatePendingColorChange(cmsId, (c) => ({
		...c,
		newClasses: deepCopyAttributes(classes),
		isDirty,
	}))

	saveColorEditsToStorage(signals.pendingColorChanges.value)
}

function applyAttributeState(
	cmsId: string,
	element: HTMLElement,
	attributes: Record<string, Attribute>,
	isDirty: boolean,
): void {
	if (element.isConnected) {
		for (const [attrName, attr] of Object.entries(attributes)) {
			if (attr.value === undefined || attr.value === '') {
				element.removeAttribute(attrName)
			} else {
				element.setAttribute(attrName, attr.value)
			}
		}
	}

	signals.updatePendingAttributeChange(cmsId, (c) => ({
		...c,
		newAttributes: deepCopyAttributes(attributes),
		isDirty,
	}))

	saveAttributeEditsToStorage(signals.pendingAttributeChanges.value)
}

function applySeoState(
	cmsId: string,
	value: string,
	recordedOriginal: string,
): void {
	const change = signals.getPendingSeoChange(cmsId)
	// A save since the step was recorded has changed what the source says. Once the manifest says it, it is not tracked.
	const field = findSeoField((signals.manifest.value as { seo?: PageSeoData }).seo, cmsId)
	const originalValue = change?.originalValue ?? (field ? seoFieldValue(field) : recordedOriginal)
	signals.setPendingSeoChange(cmsId, {
		id: cmsId,
		source: change?.source,
		originalValue,
		savedOver: change?.savedOver,
		newValue: value,
		isDirty: value !== originalValue,
	})
}

function applyBgImageState(
	cmsId: string,
	element: HTMLElement,
	className: string,
	styleCssText: string,
	bgImageClass: string,
	bgSize: string,
	bgPosition: string,
	bgRepeat: string,
	isDirty: boolean,
): void {
	if (element.isConnected) {
		element.className = className
		element.style.cssText = styleCssText
	}

	signals.updatePendingBgImageChange(cmsId, (c) => ({
		...c,
		newBgImageClass: bgImageClass,
		newBgSize: bgSize,
		newBgPosition: bgPosition,
		newBgRepeat: bgRepeat,
		isDirty,
	}))

	saveBgImageEditsToStorage(signals.pendingBgImageChanges.value)
}

// ============================================================================
// Clear History
// ============================================================================

/** Drop the undo and redo steps of these elements, so undo cannot bring their edits back. */
export function forgetHistory(cmsIds: ReadonlySet<string>): void {
	if (pendingTextAction && cmsIds.has(pendingTextAction.cmsId)) {
		pendingTextAction = null
		if (debounceTimer) {
			clearTimeout(debounceTimer)
			debounceTimer = null
		}
	}
	undoStack.value = undoStack.value.filter(action => !cmsIds.has(action.cmsId))
	redoStack.value = redoStack.value.filter(action => !cmsIds.has(action.cmsId))
}

/** Point every step at the element that has its ID now, after a page update replaced some. */
export function moveHistory(elementOf: (cmsId: string) => HTMLElement | undefined): void {
	flushPendingText()
	const move = (action: UndoAction): UndoAction => {
		const element = elementOf(action.cmsId)
		if (action.type === 'seo' || !element || element === action.element) return action
		if (action.type === 'image') return element instanceof HTMLImageElement ? { ...action, element } : action
		return { ...action, element }
	}
	undoStack.value = undoStack.value.map(move)
	redoStack.value = redoStack.value.map(move)
}

export function clearHistory(): void {
	undoStack.value = []
	redoStack.value = []
	pendingTextAction = null
	if (debounceTimer) {
		clearTimeout(debounceTimer)
		debounceTimer = null
	}
}

// ============================================================================
// Helpers
// ============================================================================

function deepCopyAttributes(attrs: Record<string, Attribute>): Record<string, Attribute> {
	const copy: Record<string, Attribute> = {}
	for (const [key, attr] of Object.entries(attrs)) {
		copy[key] = { ...attr }
	}
	return copy
}
