import { RENDER_HASH_ATTRIBUTE } from '../page-revision.ts'
import { CSS, LAYOUT } from './constants.ts'
import { isComponentBlock, isElementVisible, isNearElementEdge } from './dom.ts'
import { getComponentInstances } from './manifest.ts'
import { manifest } from './signals.ts'

/**
 * The outermost elements a component shows, in the page's order: several when its template has no
 * element around them, those of the components its template uses among them.
 */
export function getComponentElements(componentId: string): HTMLElement[] {
	const ids = new Set([componentId])
	const components = Object.values(getComponentInstances(manifest.value))
	// A set grows while it is walked, so components used by the added ones are added too.
	for (const id of ids) for (const component of components) if (component.parentId === id) ids.add(component.id)
	const own = `[${CSS.COMPONENT_ID_ATTRIBUTE}]`
	const elements = [...document.querySelectorAll<HTMLElement>(own)].filter(el => ids.has(el.getAttribute(CSS.COMPONENT_ID_ATTRIBUTE) ?? ''))
	return elements.filter(el => !elements.some(other => other !== el && other.contains(el)))
}

/** What the server needs to know that a component's ID means the same component to it as on this page. */
export function seenComponent(componentId: string): { renderHash?: string; placementHash?: string } {
	const element = document.querySelector(`[${CSS.COMPONENT_ID_ATTRIBUTE}="${componentId}"]`)
	return {
		renderHash: element?.getAttribute(RENDER_HASH_ATTRIBUTE) ?? undefined,
		placementHash: manifest.value.components[componentId]?.placementHash,
	}
}

/** The box around everything a component shows, `null` when it is not on the page. */
export function getComponentRect(componentId: string): DOMRect | null {
	return rectAround(getComponentElements(componentId))
}

/** {@link getComponentRect} of the component whose own outermost element `el` is. */
export function measureComponentOf(el: HTMLElement): DOMRect | null {
	return getComponentRect(el.getAttribute(CSS.COMPONENT_ID_ATTRIBUTE) ?? '')
}

function rectAround(elements: HTMLElement[]): DOMRect | null {
	const rects = elements.map(el => el.getBoundingClientRect())
	// An element that takes no room (a script, a hidden one) would stretch the box to the page's corner.
	const shown = rects.filter(rect => rect.width > 0 || rect.height > 0)
	if (shown.length === 0) return rects[0] ?? null
	const left = Math.min(...shown.map(rect => rect.left))
	const top = Math.min(...shown.map(rect => rect.top))
	return new DOMRect(left, top, Math.max(...shown.map(rect => rect.right)) - left, Math.max(...shown.map(rect => rect.bottom)) - top)
}

/** How far outside the text of a component a pointer still selects the component. */
const COMPONENT_REACH = 12

/**
 * The component a pointer at this position selects, one of those `isOffered` accepts. A block is
 * selected near its edges, or anywhere with Alt. An outermost element that is edited as text is
 * selected only with Alt: without it, its component is selected just outside of the text, between
 * its elements and around them.
 */
export function getComponentAtPosition(
	x: number,
	y: number,
	entries: Parameters<typeof isComponentBlock>[1],
	{ alt, isOffered }: { alt: boolean; isOffered: (componentId: string) => boolean },
): { id: string; element: HTMLElement } | null {
	const idOf = (el: HTMLElement) => el.getAttribute(CSS.COMPONENT_ID_ATTRIBUTE) ?? ''
	const hit = document.elementsFromPoint(x, y).find((el): el is HTMLElement =>
		el instanceof HTMLElement && el.hasAttribute(CSS.COMPONENT_ID_ATTRIBUTE) && isOffered(idOf(el))
	)
	if (hit && !isComponentBlock(hit, entries)) return alt ? { id: idOf(hit), element: hit } : null

	const withText = new Set<string>()
	for (const el of document.querySelectorAll<HTMLElement>(`[${CSS.COMPONENT_ID_ATTRIBUTE}]`)) {
		if (!isComponentBlock(el, entries) && isOffered(idOf(el)) && (!hit || hit.contains(el))) withText.add(idOf(el))
	}
	let beside: { id: string; element: HTMLElement; area: number } | null = null
	for (const id of withText) {
		const elements = getComponentElements(id).filter(isElementVisible)
		const rect = rectAround(elements)
		if (!rect || x < rect.left - COMPONENT_REACH || x > rect.right + COMPONENT_REACH) continue
		if (y < rect.top - COMPONENT_REACH || y > rect.bottom + COMPONENT_REACH) continue
		const area = rect.width * rect.height
		const element = elements.find(el => idOf(el) === id)
		if (element && (!beside || area < beside.area)) beside = { id, element, area }
	}
	if (beside) return { id: beside.id, element: beside.element }

	if (!hit) return null
	return alt || isNearElementEdge(x, y, hit.getBoundingClientRect(), LAYOUT.COMPONENT_EDGE_THRESHOLD) ? { id: idOf(hit), element: hit } : null
}
