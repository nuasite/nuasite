import {
	clearAllHighlights,
	clearElementHighlight,
	destroyHighlightContainer,
	initHighlightContainer,
	setElementHighlight,
} from './components/highlight-overlay.ts'
import { CSS } from './constants.ts'
import { hasOwnText, ownTextOf } from './own-text.ts'
import type { ChildCmsElement, ManifestEntry } from './types.ts'

/**
 * Parse an rgb/rgba color string into r, g, b components.
 */
function parseRgb(color: string): { r: number; g: number; b: number } | null {
	const match = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)
	if (!match) return null
	return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]) }
}

/**
 * Calculate relative luminance of an sRGB color (0 = black, 1 = white).
 */
function relativeLuminance(r: number, g: number, b: number): number {
	const toLinear = (c: number) => {
		const s = c / 255
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
	}
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

/**
 * Detect whether the page has a dark background by checking the computed
 * background color of the body and html elements.
 */
export function isPageDark(): boolean {
	if (typeof document === 'undefined') return false
	for (const el of [document.body, document.documentElement]) {
		if (!el) continue
		const bg = getComputedStyle(el).backgroundColor
		if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') continue
		const parsed = parseRgb(bg)
		if (parsed) return relativeLuminance(parsed.r, parsed.g, parsed.b) < 0.4
	}
	return false
}

/**
 * Get an outline color that contrasts with the user's `siteTheme` config:
 *  - 'light' — host is light → dark outline
 *  - 'dark'  — host is dark → light outline
 *  - 'auto'  (default) — detect via `prefers-color-scheme` then fall back to the page background
 */
export function getOutlineColor(): string {
	const cfg = typeof window !== 'undefined' ? window.NuaCmsConfig : undefined
	const theme = cfg?.siteTheme ?? 'auto'
	if (theme === 'light') return 'rgba(26, 26, 26, 0.7)'
	if (theme === 'dark') return 'rgba(255, 255, 255, 0.85)'
	// auto: trust the OS hint when present, otherwise sample the page
	const prefersDark = typeof window !== 'undefined'
		&& window.matchMedia?.('(prefers-color-scheme: dark)').matches
	const hostIsDark = prefersDark || isPageDark()
	return hostIsDark ? '#FFFFFF' : '#1A1A1A'
}

/**
 * Check if an element is actually visible to the user. Catches `display:none`,
 * `visibility:hidden|collapse`, `opacity:0`, and `content-visibility` on the
 * element or any ancestor — `getBoundingClientRect` alone reports a non-zero
 * box for `opacity:0`/`visibility:hidden`, so highlight overlays would otherwise
 * draw over hidden mobile menus and modal panels.
 */
export function isElementVisible(el: Element): boolean {
	const anyEl = el as Element & {
		checkVisibility?: (opts?: {
			checkOpacity?: boolean
			checkVisibilityCSS?: boolean
			contentVisibilityAuto?: boolean
			opacityProperty?: boolean
			visibilityProperty?: boolean
		}) => boolean
	}
	if (typeof anyEl.checkVisibility === 'function') {
		return anyEl.checkVisibility({
			checkOpacity: true,
			checkVisibilityCSS: true,
			contentVisibilityAuto: true,
			opacityProperty: true,
			visibilityProperty: true,
		})
	}
	let cur: Element | null = el
	while (cur && cur !== document.documentElement) {
		const cs = getComputedStyle(cur)
		if (cs.display === 'none') return false
		if (cs.visibility === 'hidden' || cs.visibility === 'collapse') return false
		if (parseFloat(cs.opacity) === 0) return false
		cur = cur.parentElement
	}
	return true
}

/** Style element for contenteditable focus styles injected into the host page */
let focusStyleElement: HTMLStyleElement | null = null

/**
 * Whether the element is only a component's block: nothing in it is edited as its own text. An
 * outermost element of a component that holds text (a paragraph, a heading, a link, a plain list)
 * is edited like any other text (`getComponentAtPosition` says how its component is reached).
 */
export function isComponentBlock(el: Element, entries: Record<string, Pick<ManifestEntry, 'text' | 'isList'>> | undefined): boolean {
	if (!el.hasAttribute(CSS.COMPONENT_ID_ATTRIBUTE)) return false
	if (['data-cms-img', 'data-cms-bg-img', 'data-cms-markdown'].some(name => el.hasAttribute(name))) return true
	const entry = entries?.[el.getAttribute(CSS.ID_ATTRIBUTE) ?? '']
	return !entry || (!entry.isList && !entry.text?.replace(/\{\{cms:[^}]*\}\}|<br\s*\/?>/g, '').trim())
}

/**
 * Get the best CMS element at a specific position using elementsFromPoint.
 * This is more reliable than using event.target for nested elements.
 *
 * @param x - clientX position
 * @param y - clientY position
 * @param manifestEntries - Optional manifest entries to filter by
 */
export function getCmsElementAtPosition(
	x: number,
	y: number,
	manifestEntries?: Record<string, any>,
): HTMLElement | null {
	const elementsAtPoint = document.elementsFromPoint(x, y)

	// First pass: find the deepest CMS element that is editable
	// We prioritize elements that have contentEditable="true" and are in the manifest
	for (const el of elementsAtPoint) {
		if (!(el instanceof HTMLElement)) continue
		if (!el.hasAttribute(CSS.ID_ATTRIBUTE)) continue
		// Skip component blocks - they should be handled separately
		if (isComponentBlock(el, manifestEntries)) continue
		// Skip elements locked because their manifest entry has no source path
		if (el.hasAttribute(CSS.LOCKED_ATTRIBUTE)) continue

		const cmsId = el.getAttribute(CSS.ID_ATTRIBUTE)

		// If we have manifest entries, only return elements that are in it
		if (manifestEntries && cmsId && !manifestEntries[cmsId]) {
			continue
		}

		// Check if the element is actually editable
		if (el.contentEditable === 'true') {
			return el
		}
	}

	// Second pass: find any CMS element (even if not editable yet)
	// This handles the case where we're hovering before edit mode is fully set up
	for (const el of elementsAtPoint) {
		if (!(el instanceof HTMLElement)) continue
		if (!el.hasAttribute(CSS.ID_ATTRIBUTE)) continue
		if (isComponentBlock(el, manifestEntries)) continue
		if (el.hasAttribute(CSS.LOCKED_ATTRIBUTE)) continue

		const cmsId = el.getAttribute(CSS.ID_ATTRIBUTE)

		if (manifestEntries && cmsId && !manifestEntries[cmsId]) {
			continue
		}

		return el
	}

	return null
}

/**
 * Check if a point is near the edge of an element's bounding rect.
 * Used to only trigger component selection when hovering near borders.
 */
export function isNearElementEdge(x: number, y: number, rect: DOMRect, threshold: number = 24): boolean {
	// Check if point is within the rect at all
	if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) {
		return false
	}

	// Check if near any edge
	const nearLeft = x - rect.left < threshold
	const nearRight = rect.right - x < threshold
	const nearTop = y - rect.top < threshold
	const nearBottom = rect.bottom - y < threshold

	return nearLeft || nearRight || nearTop || nearBottom
}

export function getCmsElementFromEvent(ev: MouseEvent): HTMLElement | null {
	const target = ev.target
	if (!(target instanceof HTMLElement)) return null
	const el = target.closest(`[${CSS.ID_ATTRIBUTE}]`)
	if (!el || !(el instanceof HTMLElement)) return null
	return el
}

/**
 * Check if an element is a CMS-styled span (inline text styling)
 */
export function isStyledSpan(element: HTMLElement): boolean {
	return element.hasAttribute('data-cms-styled')
}

/**
 * Block-level elements that browsers may create inside contentEditable on Enter.
 * These are treated as line breaks when extracting text.
 */
const BLOCK_ELEMENTS = new Set(['div', 'p', 'section', 'article', 'header', 'footer', 'blockquote'])

/**
 * contentEditable inserts U+00A0 for runs of spaces and at the edges of a text
 * node — including the space typed just before an inline element — and those have
 * to come back out as ordinary spaces, or an ordinary space ends up written to
 * source as a non-breaking one. A lone one between two non-space characters
 * *within the same text node* is the author's own, from an `&nbsp;` in the source,
 * and survives the round-trip; the writer splices only what changed, so an
 * authored `&nbsp;` at a node edge still stays put in the source unless the edit
 * reaches it.
 */
export function normalizeEditorSpaces(text: string): string {
	return text.replace(/\u00a0/g, (_match, offset: number, whole: string) => {
		const before = whole[offset - 1]
		const after = whole[offset + 1]
		if (before === undefined || after === undefined) return ' '
		return /\s/.test(before) || /\s/.test(after) ? ' ' : '\u00a0'
	})
}

function extractTextFromChildNodes(parentNode: HTMLElement): string {
	let text = ''

	parentNode.childNodes.forEach(node => {
		if (node.nodeType === Node.TEXT_NODE) {
			text += normalizeEditorSpaces(node.nodeValue || '')
		} else if (node.nodeType === Node.ELEMENT_NODE) {
			const element = node as HTMLElement
			const tagName = element.tagName.toLowerCase()

			// Preserve <br> tags as-is (textContent strips them)
			if (tagName === 'br') {
				text += '<br>'
				return
			}

			const directCmsId = element.getAttribute(CSS.ID_ATTRIBUTE)

			if (directCmsId) {
				// Element has CMS ID - replace with placeholder
				text += `{{cms:${directCmsId}}}`
			} else if (BLOCK_ELEMENTS.has(tagName)) {
				// Block-level elements created by browser on Enter should be
				// treated as line breaks, not collapsed into the text
				const blockText = extractTextFromChildNodes(element)
				if (blockText) {
					// Only add <br> separator if there's already text before this block
					text += (text ? '<br>' : '') + blockText
				}
			} else {
				// For all other elements (including styled spans), just get their text content
				text += normalizeEditorSpaces(element.textContent || '')
			}
		}
	})

	return text
}

/**
 * Extract plain text content from a CMS element.
 * Styled spans are reduced to their text content (not HTML).
 * Nested CMS elements are replaced with {{cms:id}} placeholders.
 * Of an element with a text of its own (`OWN_TEXT_ATTRIBUTE`) it is only that.
 */
export function getEditableTextFromElement(el: HTMLElement): string {
	if (hasOwnText(el)) return normalizeEditorSpaces(ownTextOf(el)).trim()
	return extractTextFromChildNodes(el).trim()
}

/**
 * Get the HTML content of a CMS element suitable for saving.
 * Preserves styled spans but cleans up editing artifacts.
 */
export function getEditableHtmlFromElement(el: HTMLElement): string {
	const clone = el.cloneNode(true) as HTMLElement

	// Remove contenteditable attribute
	clone.removeAttribute('contenteditable')

	// Clean up any editing-only attributes but keep styled spans
	clone.querySelectorAll('[contenteditable]').forEach(child => {
		child.removeAttribute('contenteditable')
	})

	// Clean up styled spans — strip editor-only attributes and inline preview styles
	// (Tailwind classes are the source of truth for styling)
	clone.querySelectorAll('[data-cms-styled]').forEach(span => {
		span.removeAttribute('style')
		span.removeAttribute('data-cms-styled')
		span.removeAttribute('data-cms-hover-bg')
		span.removeAttribute('data-cms-hover-text')
	})

	return clone.innerHTML
}

export function getChildCmsElements(el: HTMLElement): ChildCmsElement[] {
	return Array.from(el.querySelectorAll(`[${CSS.ID_ATTRIBUTE}]`)).map(child => ({
		id: child.getAttribute(CSS.ID_ATTRIBUTE) || '',
		placeholder: `__CMS_CHILD_${child.getAttribute(CSS.ID_ATTRIBUTE)}__`,
	}))
}

export function findInnermostCmsElement(target: EventTarget | null): HTMLElement | null {
	if (!target || !(target instanceof HTMLElement)) return null

	let element: HTMLElement | null = target

	while (element && element !== document.body) {
		if (element.hasAttribute(CSS.ID_ATTRIBUTE) && element.contentEditable === 'true') {
			return element
		}
		element = element.parentElement
	}

	return null
}

export function getAllCmsElements(): NodeListOf<HTMLElement> {
	return document.querySelectorAll(`[${CSS.ID_ATTRIBUTE}]`)
}

export function makeElementEditable(el: HTMLElement): void {
	el.contentEditable = 'true'
}

export function makeElementNonEditable(el: HTMLElement): void {
	el.contentEditable = 'false'
}

/**
 * Set highlight outline on an element using Shadow DOM overlay.
 * This doesn't modify the element's styles directly.
 */
export function setElementOutline(el: HTMLElement, color: string, style: 'solid' | 'dashed' = 'solid'): void {
	setElementHighlight(el, color, style)
}

/**
 * Clear highlight from an element
 */
export function clearElementOutline(el: HTMLElement): void {
	clearElementHighlight(el)
}

/**
 * Initialize the highlight system (call when starting edit mode)
 */
export function initHighlightSystem(): void {
	initHighlightContainer()
	injectFocusStyles()
}

/**
 * Clean up all highlights (call when stopping edit mode)
 */
export function cleanupHighlightSystem(): void {
	clearAllHighlights()
	destroyHighlightContainer()
	removeFocusStyles()
}

/**
 * Inject styles into the host page to replace the browser's default
 * blue focus outline on contenteditable CMS elements with a subtle,
 * on-brand indicator.
 */
function injectFocusStyles(): void {
	if (focusStyleElement) return
	const dark = isPageDark()
	const focusColor = dark ? 'rgba(255, 255, 255, 0.15)' : 'rgba(26, 26, 26, 0.15)'
	focusStyleElement = document.createElement('style')
	focusStyleElement.id = 'cms-focus-styles'
	focusStyleElement.textContent = `
		[contenteditable="true"][data-cms-id]:focus {
			outline: 2px solid ${focusColor};
			outline-offset: 6px;
			border-radius: 4px;
		}
	`
	document.head.appendChild(focusStyleElement)
}

/**
 * Remove injected focus styles from the host page.
 */
function removeFocusStyles(): void {
	if (focusStyleElement) {
		focusStyleElement.remove()
		focusStyleElement = null
	}
}

export function logDebug(debug: boolean, ...args: any[]): void {
	if (!debug) return
	console.debug('[CMS]', ...args)
}

const DISABLED_ATTRIBUTE = 'data-cms-disabled'

/**
 * What edit mode keeps from acting: following a link, pressing a button. A `role="link"` element is a
 * link a script follows. Forms are kept from submitting separately.
 */
const LINK_OR_BUTTON = 'a, [role="link"], button, input[type="submit"], input[type="button"], input[type="reset"], input[type="image"]'

/** Elements disabled with a listener of their own, and the event it listens to, so re-enabling takes each one off. */
const disabledElements = new Map<Element, 'click' | 'submit'>()

function isEditorUi(el: Element): boolean {
	return el.closest(`[${CSS.UI_ATTRIBUTE}]`) !== null
}

/** The editor's UI: marked, a `cms-*` element, or the host of the shadow root it renders in. */
function isEditorUiNode(el: Element): boolean {
	return el.hasAttribute(CSS.UI_ATTRIBUTE) || el.id === CSS.APP_HOST_ID || el.tagName.startsWith('CMS-')
}

/**
 * Elements whose click the editor handles on the element itself and stops there (an image opening the
 * media library, a locked text saying why it cannot be edited). Inside a disabled link the click still
 * reaches them. One that wraps a link (a markdown body, a reference, an entry field) listens in the
 * capture phase instead, so it takes the click before the link and the page's handlers inside it.
 */
const EDITOR_CLICK_SELECTOR = `[${CSS.EDITOR_CLICK_ATTRIBUTE}], [${CSS.ENTRY_HANDOVER_ATTRIBUTE}], [${CSS.LOCKED_ATTRIBUTE}]`

/**
 * Whether a click is for the editor element `el` itself, and not for one inside it that handles its own
 * (an image in a markdown body). A capturing handler sees both, the inner one's click first.
 */
export function isEditorClickFor(el: Element, event: Event): boolean {
	return event.target instanceof Element && event.target.closest(EDITOR_CLICK_SELECTOR) === el
}

/**
 * End a click the editor took: nothing is followed, and no page handler runs, those on the same element
 * included. A handler calling this listens in the capture phase, so on a link that is itself the editor
 * element (a nav item whose text has no source) it runs before the page's handlers on that link: at the
 * target, capturing listeners come first.
 */
export function stopEditorClick(event: Event): void {
	event.preventDefault()
	event.stopPropagation()
	event.stopImmediatePropagation()
}

function disableElement(el: Element, type: 'click' | 'submit'): void {
	el.setAttribute(DISABLED_ATTRIBUTE, 'true')
	if (disabledElements.has(el)) return
	disabledElements.set(el, type)
	el.addEventListener(type, preventInteraction, true)
}

/**
 * A link, button or form the page rendered after edit mode started (an island's menu, a nav a script
 * builds, a page the client router swapped in, a web component's shadow root) is disabled on its first
 * click or submit. The window sees the event before the element does, and a listener added on the way is
 * still called for this event. The path is the composed one, so a link in an open shadow root is found too.
 */
function disableLateElement(event: Event): void {
	const path = event.composedPath().filter((node): node is Element => node instanceof Element)
	if (path.length === 0 || path.some(isEditorUiNode)) return
	if (event.type === 'submit') {
		const form = path[0]
		if (form instanceof HTMLFormElement && !disabledElements.has(form)) disableElement(form, 'submit')
		return
	}
	const el = path.find(node => node.matches(LINK_OR_BUTTON))
	if (el && !disabledElements.has(el)) disableElement(el, 'click')
}

/**
 * Disable all interactive elements (links, buttons, forms) to prevent accidental navigation or form
 * submission while in edit mode, those the page adds later included. A click on a link selects or edits
 * what was clicked instead: its text, or the element inside it the editor handles (see `preventInteraction`).
 */
export function disableAllInteractiveElements(): void {
	for (const el of document.querySelectorAll(LINK_OR_BUTTON)) {
		if (!isEditorUi(el)) disableElement(el, 'click')
	}
	for (const form of document.querySelectorAll('form')) {
		if (!isEditorUi(form)) disableElement(form, 'submit')
	}
	window.addEventListener('click', disableLateElement, true)
	window.addEventListener('submit', disableLateElement, true)
}

/**
 * Re-enable all interactive elements that were disabled.
 */
export function enableAllInteractiveElements(): void {
	window.removeEventListener('click', disableLateElement, true)
	window.removeEventListener('submit', disableLateElement, true)
	for (const [el, type] of disabledElements) {
		el.removeAttribute(DISABLED_ATTRIBUTE)
		el.removeEventListener(type, preventInteraction, true)
	}
	disabledElements.clear()
	for (const el of document.querySelectorAll(`[${DISABLED_ATTRIBUTE}]`)) {
		el.removeAttribute(DISABLED_ATTRIBUTE)
	}
}

/**
 * @deprecated Use disableAllInteractiveElements instead
 */
export function disableAllLinks(): void {
	disableAllInteractiveElements()
}

/**
 * @deprecated Use enableAllInteractiveElements instead
 */
export function enableAllLinks(): void {
	enableAllInteractiveElements()
}

/**
 * Keeps a disabled element from acting: the browser does not follow or submit it, and the page's own
 * handlers on it and above it do not run. A text inside a link still takes the caret, since that
 * happens on mousedown.
 */
function preventInteraction(event: Event): void {
	const el = event.currentTarget as Element
	// Not by the attribute: a page update takes it off while the element is still disabled.
	if (!disabledElements.has(el)) return
	event.preventDefault()
	// The editor's own click on the disabled element or inside it must reach that element, which stops the
	// click itself. One around the disabled element does not count: it took the click in the capture phase
	// already, and letting the click on here would run the page's handlers on the link or button.
	const handler = event.target instanceof Element ? event.target.closest(EDITOR_CLICK_SELECTOR) : null
	if (handler && el.contains(handler)) return
	event.stopPropagation()
	event.stopImmediatePropagation()
}

// Chromium exposes `caretRangeFromPoint`; Firefox exposes `caretPositionFromPoint`.
// Neither is universally supported, hence the fallback cascade.
export function getCaretRangeFromPoint(x: number, y: number): Range | null {
	const doc = document as Document & {
		caretRangeFromPoint?: (x: number, y: number) => Range | null
		caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
	}
	if (typeof doc.caretRangeFromPoint === 'function') {
		return doc.caretRangeFromPoint(x, y)
	}
	if (typeof doc.caretPositionFromPoint === 'function') {
		const pos = doc.caretPositionFromPoint(x, y)
		if (pos) {
			const range = document.createRange()
			range.setStart(pos.offsetNode, pos.offset)
			range.collapse(true)
			return range
		}
	}
	return null
}

export function positionFloatingChip(
	rect: DOMRect,
	opts: { width: number; height: number; padding?: number; gap?: number },
): { left: number; top: number } {
	const { width, height } = opts
	const padding = opts.padding ?? 10
	const gap = opts.gap ?? 8
	let left = rect.left + rect.width / 2 - width / 2
	let top = rect.top - height - gap
	const maxLeft = window.innerWidth - width - padding
	left = Math.max(padding, Math.min(left, maxLeft))
	if (top < padding) top = rect.bottom + gap
	return { left, top }
}
