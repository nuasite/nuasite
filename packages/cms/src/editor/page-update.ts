import { CSS } from './constants.ts'

/**
 * A dev server may patch the live page to a new render instead of reloading it. The patch makes the DOM
 * what the server sent: every attribute the editor set and every unsaved edit it painted is gone, and
 * CMS IDs, which count the page's elements, may name other elements. No event says so. These helpers
 * notice it and tell which element of the new render is which of the old one.
 */

/** A CMS element of one render: `key` is its tag and content as the server rendered them. */
export interface PageElement {
	id: string
	el: HTMLElement
	key: string
}

function contentKey(el: HTMLElement, html?: string): string {
	const src = el.getAttribute('src')
	let text = el.textContent
	if (html !== undefined) {
		const template = document.createElement('template')
		template.innerHTML = html
		text = template.content.textContent
	}
	return `${el.tagName}|${src ?? ''}|${(text ?? '').replace(/\s+/g, ' ').trim()}`
}

/** The page's CMS elements in order, one per ID. `renderedHtml` gives the server's content of an element an edit is painted on. */
export function listPageElements(renderedHtml: (el: HTMLElement, id: string) => string | undefined): PageElement[] {
	const byId = new Map<string, PageElement>()
	for (const el of document.querySelectorAll<HTMLElement>(`[${CSS.ID_ATTRIBUTE}]`)) {
		const id = el.getAttribute(CSS.ID_ATTRIBUTE)
		if (id && !byId.has(id)) byId.set(id, { id, el, key: contentKey(el, renderedHtml(el, id)) })
	}
	return [...byId.values()]
}

/**
 * Which element of the new render each one of the old render became, by old ID. An update changes one
 * place of a page as a rule, so what is the same from the start and from the end is matched first, which
 * keeps repeated texts apart. Between them an element is found by content nothing else there has, or by
 * its place when as many elements came out as went in. One found neither way is missing from the map.
 */
export function matchPageElements(before: PageElement[], after: PageElement[]): Map<string, PageElement> {
	const matched = new Map<string, PageElement>()
	let start = 0
	while (start < before.length && start < after.length && before[start]!.key === after[start]!.key) {
		matched.set(before[start]!.id, after[start]!)
		start++
	}
	let endBefore = before.length
	let endAfter = after.length
	while (endBefore > start && endAfter > start && before[endBefore - 1]!.key === after[endAfter - 1]!.key) {
		matched.set(before[--endBefore]!.id, after[--endAfter]!)
	}

	const oldRest = before.slice(start, endBefore)
	const newRest = after.slice(start, endAfter)
	const taken = new Set<PageElement>()
	for (const old of oldRest) {
		const same = newRest.filter(el => el.key === old.key)
		if (same.length !== 1 || oldRest.filter(el => el.key === old.key).length !== 1) continue
		matched.set(old.id, same[0]!)
		taken.add(same[0]!)
	}
	if (oldRest.length === newRest.length) {
		oldRest.forEach((old, i) => {
			const next = newRest[i]!
			if (!matched.has(old.id) && !taken.has(next) && next.el.tagName === old.key.slice(0, old.key.indexOf('|'))) matched.set(old.id, next)
		})
	}
	return matched
}

/** Edited content with the IDs of the CMS elements nested in it replaced by those of the new render. */
export function renameNestedIds(content: string, matched: ReadonlyMap<string, PageElement>): string {
	return content.replace(/(data-cms-id="|\{\{cms:)([^"}]+)/g, (whole, prefix: string, id: string) => {
		const next = matched.get(id)
		return next ? prefix + next.id : whole
	})
}

/**
 * Call `onUpdate` when the page was patched under the editor. `wired` returns the elements the editor set
 * up, with the ID each had then. The editor always leaves `contenteditable` on those as `true` or `false`,
 * so one without it was rewritten. A page none of whose set up elements is left was replaced as a whole.
 * `onUpdate` runs before the browser paints, or moves the focus off an element that stopped being editable.
 * What it changes itself is not reported.
 */
export function watchPageUpdates(wired: () => ReadonlyMap<HTMLElement, string>, onUpdate: () => void): () => void {
	const pathname = window.location.pathname
	const observer = new MutationObserver((records) => {
		// A client router's navigation is another page, not an update of this one.
		if (window.location.pathname !== pathname) return
		const elements = wired()
		const isRewritten = ({ type, target }: MutationRecord) =>
			type === 'attributes' && target instanceof HTMLElement && target.isConnected && elements.has(target)
			&& (!target.hasAttribute('contenteditable') || target.getAttribute(CSS.ID_ATTRIBUTE) !== elements.get(target))
		const isReplaced = () =>
			elements.size > 0 && records.some(({ type }) => type === 'childList')
			&& ![...elements.keys()].some(el => el.isConnected)
			&& document.querySelector(`[${CSS.ID_ATTRIBUTE}]`) !== null
		if (!records.some(isRewritten) && !isReplaced()) return
		onUpdate()
		observer.takeRecords()
	})
	observer.observe(document.documentElement, {
		subtree: true,
		childList: true,
		attributes: true,
		attributeFilter: ['contenteditable', CSS.ID_ATTRIBUTE],
	})
	return () => observer.disconnect()
}

/** A selection inside an element, counted in characters of its text, so it can be set again on new nodes. */
export interface TextSelection {
	start: number
	end: number
}

export function readTextSelection(el: HTMLElement): TextSelection | null {
	const selection = window.getSelection()
	const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
	if (!range || !el.contains(range.commonAncestorContainer)) return null
	const before = document.createRange()
	before.selectNodeContents(el)
	before.setEnd(range.startContainer, range.startOffset)
	const start = before.toString().length
	return { start, end: start + range.toString().length }
}

export function writeTextSelection(el: HTMLElement, { start, end }: TextSelection): void {
	const range = document.createRange()
	range.selectNodeContents(el)
	range.collapse(false)
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
	let offset = 0
	let started = false
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const length = node.nodeValue?.length ?? 0
		if (!started && start <= offset + length) {
			range.setStart(node, start - offset)
			started = true
		}
		if (started && end <= offset + length) {
			range.setEnd(node, end - offset)
			break
		}
		offset += length
	}
	const selection = window.getSelection()
	selection?.removeAllRanges()
	selection?.addRange(range)
}
