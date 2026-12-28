import type { RefObject } from 'preact'
import { useEffect, useRef } from 'preact/hooks'
import { CSS } from '../constants.ts'
import { sectionsVersion } from '../section-editing.ts'

/**
 * Check if a mouse event originates from CMS UI elements.
 * This includes the toolbar, AI chat, color picker, and other CMS overlays.
 */
export function isEventOnCmsUI(ev: MouseEvent): boolean {
	const path = ev.composedPath()
	const cmsOverlay = document.querySelector(CSS.HIGHLIGHT_ELEMENT)

	for (const el of path) {
		if (el === cmsOverlay) return true
		if (el instanceof HTMLElement) {
			// Check for CMS custom elements
			if (el.tagName?.startsWith('CMS-')) return true
			// Check for toolbar and AI chat by data attribute
			if (el.hasAttribute?.(CSS.UI_ATTRIBUTE)) return true
		}
	}
	return false
}

/**
 * Check if a target element is part of CMS UI.
 * Non-event based variant for direct element checks.
 */
export function isElementInCmsUI(target: HTMLElement | null): boolean {
	if (!target) return false
	return target.hasAttribute?.(CSS.UI_ATTRIBUTE) || !!target.closest?.(`[${CSS.UI_ATTRIBUTE}]`)
}

/**
 * Hook for tracking an element's position: reports its rect when it scrolls, or when it,
 * the page or the window changes size.
 *
 * @param element - The element to track
 * @param onPositionChange - Callback when position changes
 * @param enabled - Whether tracking is enabled
 */
export function usePositionTracking(
	element: HTMLElement | null,
	onPositionChange: (rect: DOMRect | null) => void,
	enabled: boolean = true,
	measure: (element: HTMLElement) => DOMRect | null = el => el.getBoundingClientRect(),
): void {
	const elementRef = useRef(element)
	elementRef.current = element
	const measureRef = useRef(measure)
	measureRef.current = measure

	useEffect(() => {
		if (!enabled || !element) return

		const updatePosition = () => {
			if (elementRef.current && document.contains(elementRef.current)) {
				onPositionChange(measureRef.current(elementRef.current))
			} else {
				onPositionChange(null)
			}
		}

		window.addEventListener('scroll', updatePosition, true)
		window.addEventListener('resize', updatePosition)
		// Typing resizes the element with the pointer at rest; one growing above it resizes the page and moves it.
		const resizes = new ResizeObserver(updatePosition)
		resizes.observe(element)
		resizes.observe(document.body)
		// Sections of the same height can change places with neither a scroll nor a resize.
		const stopSections = onSectionsChange(updatePosition)

		return () => {
			stopSections()
			resizes.disconnect()
			window.removeEventListener('scroll', updatePosition, true)
			window.removeEventListener('resize', updatePosition)
		}
	}, [element, enabled, onPositionChange])
}

/**
 * Hide what is drawn over a hovered element when a change of the page's sections moved the element or took it
 * out: the pointer rests, so no mouse event says that it is over something else now.
 */
export function useHideWhenMoved(element: HTMLElement | null, rect: DOMRect | null, hide: () => void): void {
	const shown = useLatestRef({ element, rect, hide })
	useEffect(() =>
		onSectionsChange(() => {
			const { element, rect, hide } = shown.current!
			if (!element || !rect) return
			const now = element.getBoundingClientRect()
			const sides = ['top', 'left', 'height'] as const
			if (!element.isConnected || sides.some(side => Math.abs(now[side] - rect[side]) >= 1)) hide()
		}), [])
}

/** Call `onChange` after each change an operation on the page's sections made to the page. */
function onSectionsChange(onChange: () => void): () => void {
	let isFirst = true
	return sectionsVersion.subscribe(() => {
		// A subscription starts with a call for the value there is.
		if (isFirst) isFirst = false
		else onChange()
	})
}

/**
 * Hook for throttling a callback function.
 * Returns a throttled version that will only execute once per interval.
 */
export function useThrottle<T extends (...args: unknown[]) => void>(
	callback: T,
	intervalMs: number,
): T {
	const lastCallTime = useRef<number>(0)
	const callbackRef = useRef(callback)
	callbackRef.current = callback

	return ((...args: Parameters<T>) => {
		const now = Date.now()
		if (now - lastCallTime.current >= intervalMs) {
			lastCallTime.current = now
			callbackRef.current(...args)
		}
	}) as T
}

/**
 * Creates a ref that always contains the latest value.
 * Useful for accessing current values in event handlers without stale closures.
 */
export function useLatestRef<T>(value: T): RefObject<T> {
	const ref = useRef(value)
	ref.current = value
	return ref
}
