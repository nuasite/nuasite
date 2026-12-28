import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import { LIST_LINK_ATTRIBUTE } from '../../list-item.ts'
import { getComponentAtPosition, getComponentRect, measureComponentOf } from '../component-elements.ts'
import { CSS, TIMING } from '../constants.ts'
import { getCmsElementAtPosition } from '../dom.ts'
import { linkAround } from '../list-editing.ts'
import { getComponentInstance, offersBlockEditor } from '../manifest.ts'
import * as signals from '../signals.ts'
import type { SelectedElement } from '../signals.ts'
import type { CmsManifest } from '../types.ts'
import { isEventOnCmsUI, useHideWhenMoved, usePositionTracking } from './utils.ts'

export interface OutlineState {
	visible: boolean
	rect: DOMRect | null
	isComponent: boolean
	componentName: string | undefined
	tagName: string | undefined
	element: HTMLElement | null
	/** CMS ID of the detected element */
	cmsId: string | null
}

const INITIAL_STATE: OutlineState = {
	visible: false,
	rect: null,
	isComponent: false,
	componentName: undefined,
	tagName: undefined,
	element: null,
	cmsId: null,
}

/** The component a click here opens the block editor for; one it has nothing to offer for is passed over. */
function componentUnder(ev: MouseEvent, manifest: CmsManifest): { id: string; element: HTMLElement } | null {
	return getComponentAtPosition(ev.clientX, ev.clientY, manifest.entries, {
		alt: ev.altKey,
		isOffered: id => offersBlockEditor(manifest, id),
	})
}

/** Whether a click on this text selects its component instead: with Alt, when the text is an outermost element of it. */
function selectsComponentOf(el: HTMLElement, ev: MouseEvent, manifest: CmsManifest): boolean {
	const componentId = el.getAttribute(CSS.COMPONENT_ID_ATTRIBUTE)
	return ev.altKey && !!componentId && offersBlockEditor(manifest, componentId)
}

/** Whether a click here says why a text marked with a prop cannot be edited (`handleLockedClick`); its component is selected with Alt or beside it. */
function isOnLockedProp(ev: MouseEvent, manifest: CmsManifest): boolean {
	if (ev.altKey) return false
	const locked = document.elementsFromPoint(ev.clientX, ev.clientY)[0]?.closest(`[${CSS.LOCKED_ATTRIBUTE}]`)
	return !!manifest.entries[locked?.getAttribute(CSS.ID_ATTRIBUTE) ?? '']?.propLock
}

/**
 * Check if an element is currently selected (either as component or select-mode element).
 */
function isElementSelected(el: HTMLElement): boolean {
	// Check component selection
	const componentId = el.getAttribute(CSS.COMPONENT_ID_ATTRIBUTE)
	if (componentId && componentId === signals.currentComponentId.value) return true

	// Check select-mode selection
	const selectEl = signals.selectModeElement.value
	if (selectEl && selectEl.element === el) return true

	return false
}

/**
 * Resolve a CMS element to a SelectedElement descriptor for select mode.
 */
function resolveSelectedElement(el: HTMLElement, manifest: any): SelectedElement | null {
	// Component element
	const componentId = el.getAttribute(CSS.COMPONENT_ID_ATTRIBUTE)
	if (componentId) {
		const instance = getComponentInstance(manifest, componentId)
		return {
			element: el,
			id: componentId,
			label: instance?.componentName ?? el.tagName.toLowerCase(),
			type: 'component',
		}
	}

	// Image element
	if (el.hasAttribute('data-cms-img')) {
		const cmsId = el.getAttribute(CSS.ID_ATTRIBUTE) ?? el.getAttribute('data-cms-img') ?? ''
		return {
			element: el,
			id: cmsId,
			label: el.getAttribute('alt') || 'Image',
			type: 'image',
		}
	}

	// Background image element
	if (el.hasAttribute('data-cms-bg-img')) {
		const cmsId = el.getAttribute(CSS.ID_ATTRIBUTE) ?? el.getAttribute('data-cms-bg-img') ?? ''
		return {
			element: el,
			id: cmsId,
			label: 'Background Image',
			type: 'image',
		}
	}

	// Text/CMS element
	const cmsId = el.getAttribute(CSS.ID_ATTRIBUTE)
	if (cmsId) {
		const tagName = el.tagName.toLowerCase()
		return {
			element: el,
			id: cmsId,
			label: tagName,
			type: 'text',
		}
	}

	return null
}

/**
 * Find any CMS element at position (text, image, bg-image, or component).
 * Returns the deepest/most specific CMS element at the given point.
 */
function getAnyCmsElementAtPosition(x: number, y: number): HTMLElement | null {
	const elementsAtPoint = document.elementsFromPoint(x, y)
	for (const el of elementsAtPoint) {
		if (!(el instanceof HTMLElement)) continue
		// Skip CMS UI elements
		if (el.hasAttribute(CSS.UI_ATTRIBUTE) || el.closest(`[${CSS.UI_ATTRIBUTE}]`)) continue
		// Any element with a CMS attribute
		if (
			el.hasAttribute(CSS.ID_ATTRIBUTE)
			|| el.hasAttribute(CSS.COMPONENT_ID_ATTRIBUTE)
			|| el.hasAttribute('data-cms-img')
			|| el.hasAttribute('data-cms-bg-img')
		) {
			return el
		}
	}
	return null
}

/**
 * Hook for detecting and tracking hovered CMS elements.
 * Uses signals directly for state management.
 */
export function useElementDetection(): OutlineState {
	const [outlineState, setOutlineState] = useState<OutlineState>(INITIAL_STATE)

	// Throttle ref for element detection
	const lastDetectionTime = useRef<number>(0)
	// Timeout for delayed hide (allows reaching color swatches)
	const hideTimeoutRef = useRef<number | null>(null)

	// Handle position updates on scroll/resize
	const handlePositionChange = useCallback((rect: DOMRect | null) => {
		if (rect) {
			setOutlineState(prev => ({ ...prev, rect }))
		} else {
			setOutlineState(INITIAL_STATE)
		}
	}, [])

	// Track element position on scroll/resize
	usePositionTracking(
		outlineState.element,
		handlePositionChange,
		outlineState.visible,
		// Select mode outlines the element it would pick, a component only its own elements together
		outlineState.isComponent && !signals.isSelectMode.value ? measureComponentOf : undefined,
	)

	useHideWhenMoved(outlineState.element, outlineState.rect, () => setOutlineState(INITIAL_STATE))

	// Hide hover outline immediately when a component is selected
	const currentComponentId = signals.currentComponentId.value
	useEffect(() => {
		if (currentComponentId) {
			setOutlineState(INITIAL_STATE)
		}
	}, [currentComponentId])

	// Hide hover outline immediately when a select-mode element is selected
	const selectModeElement = signals.selectModeElement.value
	useEffect(() => {
		if (selectModeElement) {
			setOutlineState(INITIAL_STATE)
		}
	}, [selectModeElement])

	// Setup hover highlight for both elements and components
	useEffect(() => {
		const handleMouseMove = (ev: MouseEvent) => {
			const isEditing = signals.isEditing.value
			const selectMode = signals.isSelectMode.value

			if (!isEditing && !selectMode) {
				if (hideTimeoutRef.current) {
					clearTimeout(hideTimeoutRef.current)
					hideTimeoutRef.current = null
				}
				setOutlineState(prev => prev.visible ? INITIAL_STATE : prev)
				return
			}

			// Check if hovering over CMS UI, swatches, or attribute button - keep current state
			if (isEventOnCmsUI(ev) || signals.isHoveringOutlineUI.value) {
				// Cancel any pending hide since we're on UI elements
				if (hideTimeoutRef.current) {
					clearTimeout(hideTimeoutRef.current)
					hideTimeoutRef.current = null
				}
				return
			}

			// Throttle detection for performance
			const now = Date.now()
			if (now - lastDetectionTime.current < TIMING.ELEMENT_DETECTION_THROTTLE_MS) {
				return
			}
			lastDetectionTime.current = now

			const manifest = signals.manifest.value
			const entries = manifest.entries

			// ── Select mode: show component-style outline for any CMS element ──
			if (selectMode) {
				const cmsEl = getAnyCmsElementAtPosition(ev.clientX, ev.clientY)
				if (cmsEl) {
					if (isElementSelected(cmsEl)) {
						setOutlineState(INITIAL_STATE)
						return
					}
					if (hideTimeoutRef.current) {
						clearTimeout(hideTimeoutRef.current)
						hideTimeoutRef.current = null
					}
					const resolved = resolveSelectedElement(cmsEl, manifest)
					const rect = cmsEl.getBoundingClientRect()
					setOutlineState({
						visible: true,
						rect,
						isComponent: true,
						componentName: resolved?.label,
						tagName: cmsEl.tagName.toLowerCase(),
						element: cmsEl,
						cmsId: null,
					})
					return
				}
				setOutlineState(INITIAL_STATE)
				return
			}

			// ── Edit mode: standard detection ──

			// Use the improved elementsFromPoint-based detection
			const cmsEl = getCmsElementAtPosition(ev.clientX, ev.clientY, entries)

			if (cmsEl && !selectsComponentOf(cmsEl, ev, manifest)) {
				// Hide hover outline if this element is inside the selected component
				const selectedId = signals.currentComponentId.value
				if (selectedId && cmsEl.closest(`[${CSS.COMPONENT_ID_ATTRIBUTE}="${selectedId}"]`)) {
					setOutlineState(INITIAL_STATE)
					return
				}

				// Found a text-editable element - cancel any pending hide
				if (hideTimeoutRef.current) {
					clearTimeout(hideTimeoutRef.current)
					hideTimeoutRef.current = null
				}
				const cmsId = cmsEl.getAttribute(CSS.ID_ATTRIBUTE)
				// A link in a list edited as a whole has no entry of its own, but it leads somewhere of its own.
				const under = document.elementsFromPoint(ev.clientX, ev.clientY).find(el => cmsEl.contains(el))
				const outlined = (under && linkAround(cmsEl, under)) ?? cmsEl
				setOutlineState({
					visible: true,
					rect: outlined.getBoundingClientRect(),
					isComponent: false,
					componentName: undefined,
					tagName: outlined.tagName.toLowerCase(),
					element: outlined,
					cmsId,
				})
				return
			}

			// Check for component at position
			const component = isOnLockedProp(ev, manifest) ? null : componentUnder(ev, manifest)
			if (component) {
				// Hide hover outline if this component is already selected
				if (component.id === signals.currentComponentId.value) {
					setOutlineState(INITIAL_STATE)
					return
				}

				// Cancel any pending hide
				if (hideTimeoutRef.current) {
					clearTimeout(hideTimeoutRef.current)
					hideTimeoutRef.current = null
				}
				setOutlineState({
					visible: true,
					rect: getComponentRect(component.id),
					isComponent: true,
					componentName: getComponentInstance(manifest, component.id)?.componentName,
					tagName: component.element.tagName.toLowerCase(),
					element: component.element,
					cmsId: null,
				})
				return
			}

			// Check if current outline has color swatches or attribute button - if so, delay hide
			setOutlineState(prev => {
				if (prev.visible && prev.cmsId) {
					const entry = manifest.entries[prev.cmsId]
					const hasColorClasses = entry?.colorClasses?.bg?.value || entry?.colorClasses?.text?.value
					const hasEditableAttributes = entry?.attributes && Object.keys(entry.attributes).length > 0

					const isListLink = prev.element?.hasAttribute(LIST_LINK_ATTRIBUTE)

					if ((hasColorClasses || hasEditableAttributes || isListLink) && !hideTimeoutRef.current) {
						// Schedule delayed hide to allow reaching swatches/attribute button
						hideTimeoutRef.current = window.setTimeout(() => {
							hideTimeoutRef.current = null
							// Only hide if still not hovering over any outline UI
							if (!signals.isHoveringOutlineUI.value) {
								setOutlineState(INITIAL_STATE)
							}
						}, 400) // Delay to allow reaching buttons below element
						return prev // Keep visible for now
					}
				}
				return INITIAL_STATE
			})
		}

		document.addEventListener('mousemove', handleMouseMove, true)
		return () => {
			document.removeEventListener('mousemove', handleMouseMove, true)
			if (hideTimeoutRef.current) {
				clearTimeout(hideTimeoutRef.current)
			}
		}
	}, [])

	return outlineState
}

export interface ComponentClickHandlerOptions {
	onComponentSelect: (componentId: string, cursor: { x: number; y: number }) => void
	onComponentDeselect?: () => void
}

/**
 * Hook for handling component click selection.
 * Uses signals directly for state management.
 */
export function useComponentClickHandler({
	onComponentSelect,
	onComponentDeselect,
}: ComponentClickHandlerOptions): void {
	useEffect(() => {
		const handleClick = (ev: MouseEvent) => {
			const isEditing = signals.isEditing.value
			const selectMode = signals.isSelectMode.value
			if (!isEditing && !selectMode) return

			// Ignore clicks on CMS UI elements
			if (isEventOnCmsUI(ev)) return

			const manifest = signals.manifest.value
			const entries = manifest.entries

			// ── Select mode: select any CMS element ──
			if (selectMode) {
				const cmsEl = getAnyCmsElementAtPosition(ev.clientX, ev.clientY)
				if (cmsEl) {
					const resolved = resolveSelectedElement(cmsEl, manifest)
					if (resolved) {
						ev.preventDefault()
						ev.stopPropagation()
						signals.setSelectModeElement(resolved)
						return
					}
				}
				// Clicking empty space deselects
				signals.setSelectModeElement(null)
				return
			}

			// ── Edit mode: standard behavior ──

			// Check for text element first
			const textEl = getCmsElementAtPosition(ev.clientX, ev.clientY, entries)
			if (textEl && !selectsComponentOf(textEl, ev, manifest)) {
				// In edit mode, clicking a text element deselects any selected component
				if (signals.currentComponentId.value && onComponentDeselect) {
					onComponentDeselect()
				}
				return
			}

			// Check for component click
			const component = isOnLockedProp(ev, manifest) ? null : componentUnder(ev, manifest)
			if (component) {
				ev.preventDefault()
				ev.stopPropagation()
				onComponentSelect(component.id, { x: ev.clientX, y: ev.clientY })
				return
			}

			// Clicking on empty space deselects any selected component
			if (signals.currentComponentId.value && onComponentDeselect) {
				onComponentDeselect()
			}
		}

		// Escape key deselects
		const handleKeyDown = (ev: KeyboardEvent) => {
			if (ev.key === 'Escape') {
				if (signals.selectModeElement.value) {
					ev.preventDefault()
					signals.setSelectModeElement(null)
				} else if (signals.currentComponentId.value && onComponentDeselect) {
					ev.preventDefault()
					onComponentDeselect()
				}
			}
		}

		document.addEventListener('click', handleClick, true)
		document.addEventListener('keydown', handleKeyDown)
		return () => {
			document.removeEventListener('click', handleClick, true)
			document.removeEventListener('keydown', handleKeyDown)
		}
	}, [onComponentSelect, onComponentDeselect])
}

// Re-export utilities for backwards compatibility
export { isEventOnCmsUI }
