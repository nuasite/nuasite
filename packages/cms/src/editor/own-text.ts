/**
 * Typing in an element that shows one value beside other elements (`OWN_TEXT_ATTRIBUTE`). The browser would
 * remove those with the text, or type into them, so the text node is written here instead.
 */

import { OWN_TEXT_ATTRIBUTE } from '../own-text.ts'

const NBSP = '\u00A0'

export function hasOwnText(el: Element): boolean {
	return el.hasAttribute(OWN_TEXT_ATTRIBUTE)
}

/** The text of the element itself, without that of the elements in it. */
export function ownTextOf(node: Node): string {
	return [...node.childNodes].filter(child => child instanceof Text).map(child => child.nodeValue ?? '').join('')
}

/** The node the value is in. One that lost its whole text has it again at its place. */
function textNodeOf(el: HTMLElement): Text {
	const texts = [...el.childNodes].filter(child => child instanceof Text)
	const shown = texts.find(text => text.data.trim() !== '')
	if (shown) return shown
	const next = el.children[Number(el.getAttribute(OWN_TEXT_ATTRIBUTE))] ?? null
	const previous = next ? next.previousSibling : el.lastChild
	if (previous instanceof Text) return previous
	const text = document.createTextNode('')
	el.insertBefore(text, next)
	return text
}

/** Where a point of the page is in the text: at its start or end when the point is outside of it. */
function offsetIn(text: Text, node: Node, offset: number): number {
	if (node === text) return offset
	const range = document.createRange()
	range.selectNode(text)
	const isBefore = node === text.parentNode ? offset <= [...node.childNodes].indexOf(text) : range.comparePoint(node, offset) < 0
	const { data } = text
	return isBefore ? data.length - data.trimStart().length : data.trimEnd().length || data.length
}

/** Write `inserted` over a part of a text as if typed there, so that a space in it shows. Returns the offset after it. */
export function typeInText(text: Text, start: number, end: number, inserted: string): number {
	let before = text.data.slice(0, start)
	// A space at the end of a line, or next to another, is shown only as a non-breaking one. Once a word follows, it is a plain one.
	if (/^\S/.test(inserted) && /\S\u00A0$/.test(before) && end === text.data.length) before = `${before.slice(0, -1)} `
	const after = text.data.slice(end)
	const isShownSpace = inserted === ' ' && /\S$/.test(before) && /^\S/.test(after)
	text.data = before + (inserted === ' ' && !isShownSpace ? NBSP : inserted) + after
	return start + inserted.length
}

/** Write `inserted` over what `range` (the selection, when there is none) has of the element's text, and put the caret after it. */
export function writeOwnText(el: HTMLElement, range: AbstractRange | null, inserted: string): boolean {
	const selection = window.getSelection()
	const at = range ?? (selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null)
	if (!at || !el.contains(at.startContainer) || !el.contains(at.endContainer)) return false
	const text = textNodeOf(el)
	const start = offsetIn(text, at.startContainer, at.startOffset)
	const end = Math.max(start, offsetIn(text, at.endContainer, at.endOffset))
	const isChanged = inserted !== '' || end > start
	const caret = isChanged ? typeInText(text, start, end, inserted) : start
	selection?.collapse(text, Math.min(caret, text.data.length))
	return isChanged
}

/** Take over the typing in an element with a text of its own. */
export function setupOwnText(el: HTMLElement, signal: AbortSignal): void {
	/** The elements beside the text before the next input, to be put back when one that cannot be stopped removed any. */
	let others: Element[] | null = null
	const remember = () => {
		others = [...el.children]
	}

	el.addEventListener('beforeinput', (event) => {
		remember()
		if (event.defaultPrevented || !event.cancelable || event.isComposing) return
		const { inputType } = event
		const isDeletion = inputType.startsWith('delete')
		if (!isDeletion && inputType !== 'insertText' && inputType !== 'insertReplacementText') {
			// Nothing else is a plain text; a paste and a drop are read by listeners of their own.
			if (!inputType.startsWith('history') && !inputType.startsWith('format')) event.preventDefault()
			return
		}
		event.preventDefault()
		const inserted = isDeletion ? '' : event.data ?? event.dataTransfer?.getData('text/plain') ?? ''
		if (writeOwnText(el, event.getTargetRanges()[0] ?? null, inserted)) {
			el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }))
		}
	}, { signal })

	// The text of an input method is written by the browser, so it has to start in the right node.
	el.addEventListener('compositionstart', () => {
		remember()
		const selection = window.getSelection()
		const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
		if (!range || !el.contains(range.commonAncestorContainer)) return
		const text = textNodeOf(el)
		if (range.startContainer === text && range.endContainer === text) return
		selection?.setBaseAndExtent(
			text,
			offsetIn(text, range.startContainer, range.startOffset),
			text,
			offsetIn(text, range.endContainer, range.endOffset),
		)
	}, { signal })

	el.addEventListener('input', () => {
		const before = others
		others = null
		if (!before || (before.every(other => other.parentNode === el) && el.children.length === before.length)) return
		const text = document.createTextNode(ownTextOf(el))
		const place = Number(el.getAttribute(OWN_TEXT_ATTRIBUTE))
		el.replaceChildren(...before.slice(0, place), text, ...before.slice(place))
		window.getSelection()?.collapse(text, text.length)
	}, { signal })
}
