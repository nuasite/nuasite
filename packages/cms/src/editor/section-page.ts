/**
 * Showing a page's sections as they are after an operation, without loading the page again. The live page
 * is not comparable with a new render: the editor, unsaved edits and the page's own scripts changed it. So
 * the last render the server sent is kept, a new one is compared with that, and only the sections that
 * differ are put in the page. What cannot be done this way throws `ReloadNeeded`.
 */

import { PAGE_REVISION_META } from '../page-revision.ts'
import { CSS as CMS } from './constants.ts'
import { fetchWithTimeout } from './fetch.ts'

const LIST = '[data-nua-sections]'
/** What the server numbers or stamps anew in every render, so never a difference of its own. */
const isStamp = (name: string) => name.startsWith('data-cms-') || name.startsWith('data-astro-source-')
const MARKED = `[${CMS.ID_ATTRIBUTE}],[data-cms-component-id]`
/** How long new stylesheets may hold the sections that need them back. */
const STYLES_MS = 2000

export class ReloadNeeded extends Error {}
/** The server gave no answer: a reload would only put the browser's error page in place of the editor. */
export class ServerUnreachable extends Error {}

export function sectionsOf(list: Element): HTMLElement[] {
	return [...list.children].filter((el): el is HTMLElement => el.hasAttribute('data-nua-section'))
}

const typeOf = (section: Element) => section.getAttribute('data-nua-section') ?? ''
/** What the file says. The attribute `hidden` does not: a section with no component always has it. */
const HIDDEN_MARK = 'data-nua-section-hidden'
export const isHidden = (section: Element) => section.hasAttribute(HIDDEN_MARK)

export function setHidden(section: Element, hidden: boolean): void {
	if (hidden) section.setAttribute(HIDDEN_MARK, 'true')
	else section.removeAttribute(HIDDEN_MARK)
	section.toggleAttribute('hidden', hidden || section.hasAttribute('data-nua-section-missing'))
}

export function addressOf(list: Element): string {
	return list.getAttribute('data-nua-list') ?? ''
}

export function findList(address: string): HTMLElement | null {
	return document.querySelector<HTMLElement>(`${LIST}[data-nua-list="${CSS.escape(address)}"]`)
}

/** The types of a list's sections in order: enough to tell that a step still fits the list. */
export function shapeOf(list: Element): string {
	return sectionsOf(list).map(typeOf).join(' ')
}

/** Lists that lie in no other one; one inside a section changes with the section. */
function outerLists(root: ParentNode): HTMLElement[] {
	return [...root.querySelectorAll<HTMLElement>(LIST)].filter(list => !list.parentElement?.closest(LIST))
}

/** `address` with its start `from` replaced by `to`, or null when it does not start there. */
function moved(address: string, from: string, to: string): string | null {
	return address === from || address.startsWith(`${from}.`) ? to + address.slice(from.length) : null
}

/** Point everything a section marks at another place in the file. */
function readdress(section: Element, to: string): void {
	const from = section.getAttribute('data-nua-item') ?? ''
	if (from === to) return
	for (const el of [section, ...section.querySelectorAll('*')]) {
		for (const { name, value } of [...el.attributes]) {
			const next = name.startsWith('data-nua-') ? moved(value, from, to) : null
			if (next !== null) el.setAttribute(name, next)
		}
	}
}

/** Make the list hold exactly these sections, in this order. One already in its place is not touched, so it keeps its state. */
export function arrange(list: HTMLElement, sections: HTMLElement[]): void {
	for (const el of sectionsOf(list)) if (!sections.includes(el)) el.remove()
	let next: HTMLElement | null = null
	for (const el of [...sections].reverse()) {
		if (el.parentElement !== list || el.nextElementSibling !== next) {
			// Unlike an insert, a move keeps a frame loaded, a video playing and the focus.
			if ('moveBefore' in list && typeof list.moveBefore === 'function' && el.parentElement === list) list.moveBefore(el, next)
			else list.insertBefore(el, next)
		}
		next = el
	}
	sections.forEach((el, index) => readdress(el, `${addressOf(list)}.${index}`))
}

/** Change the page and leave an element where it is on the screen. */
export function keepInPlace(el: HTMLElement | null, change: () => void): void {
	const top = el?.isConnected ? el.getBoundingClientRect().top : undefined
	change()
	if (top === undefined || !el?.isConnected) return
	const offset = el.getBoundingClientRect().top - top
	if (Math.abs(offset) >= 1) window.scrollBy({ top: offset, behavior: 'instant' })
}

/** What the page shows for a copied section until the server has rendered it. */
export function copyOf(section: HTMLElement): HTMLElement {
	const copy = section.cloneNode(true) as HTMLElement
	for (const el of [copy, ...copy.querySelectorAll('*')]) {
		el.removeAttribute('contenteditable')
		for (const { name } of [...el.attributes]) if (isStamp(name) && name !== 'data-cms-styled') el.removeAttribute(name)
	}
	return copy
}

/** What the page shows for a new section until the server has rendered it. */
export function emptySection(type: string): HTMLElement {
	const el = document.createElement('div')
	el.setAttribute('data-nua-section', type)
	el.setAttribute('data-nua-item', '')
	el.style.cssText = 'min-height:14rem;background:color-mix(in srgb,currentColor 6%,transparent)'
	return el
}

/** One answer of the server for this page. */
export interface PageRender {
	body: HTMLElement
	head: HTMLHeadElement
	title: string
	revision: string | null
}

export async function fetchRender(): Promise<PageRender> {
	const failed = (error: unknown): never => {
		throw new ServerUnreachable(String(error))
	}
	const res = await fetchWithTimeout(window.location.href, { credentials: 'include', cache: 'no-store', headers: { Accept: 'text/html' } })
		.catch(failed)
	// A proxy in front of the server answers these while the server is away.
	if (res.status >= 502 && res.status <= 504) failed(`The page answered ${res.status}`)
	if (!res.ok || res.redirected) throw new ReloadNeeded(`The page answered ${res.status}`)
	const doc = new DOMParser().parseFromString(await res.text().catch(failed), 'text/html')
	return { body: doc.body, head: doc.head, title: doc.title, revision: revisionOf(doc) }
}

function revisionOf(doc: Document): string | null {
	return doc.querySelector(`meta[name="${PAGE_REVISION_META}"]`)?.getAttribute('content') ?? null
}

export function shownRevision(): string | null {
	return revisionOf(document)
}

/** Drop what two renders of the same content can differ in. */
function plain(root: Element, address?: string): string {
	for (const el of [root, ...root.querySelectorAll('*')]) {
		for (const { name, value } of [...el.attributes]) {
			if (isStamp(name)) el.removeAttribute(name)
			// Counts the islands before it on the page.
			else if (name === 'prefix' && el.localName === 'astro-island') el.removeAttribute(name)
			else if (address !== undefined && name.startsWith('data-nua-')) {
				const next = moved(value, address, '*')
				if (next !== null) el.setAttribute(name, next)
			}
		}
	}
	return root.outerHTML
}

/** A rendered section without its place in the list and without whether it is hidden: those change on the live one. */
function contentOf(section: Element): string {
	const copy = section.cloneNode(true) as Element
	setHidden(copy, false)
	return plain(copy, section.getAttribute('data-nua-item') ?? '')
}

/** The page around its sections. Without scripts: a renderer can put one a section needs in front of the list. */
function surroundings(body: Element): string {
	const copy = body.cloneNode(true) as Element
	for (const list of outerLists(copy)) list.replaceChildren()
	for (const script of copy.querySelectorAll('script')) if (isExecutable(script)) script.remove()
	return plain(copy)
}

/** The render the page shows, and the live element of each of its sections. */
export interface ShownPage {
	render: PageRender
	live: Map<string, HTMLElement[]>
}

/** The live sections of every list, taken before a render is asked for: an operation can change the page meanwhile. */
export function liveSections(): ShownPage['live'] {
	return new Map(outerLists(document).map(list => [addressOf(list), sectionsOf(list)]))
}

/** Tie a render to live sections, when it is a render of them. */
export function matchShown(render: PageRender, live: ShownPage['live']): ShownPage | null {
	const lists = outerLists(render.body)
	const isOfPage = render.revision === shownRevision() && lists.length === live.size
		&& lists.every(list => live.get(addressOf(list))?.map(typeOf).join(' ') === shapeOf(list))
	return isOfPage ? { render, live } : null
}

export function isSameRender(one: PageRender, other: PageRender): boolean {
	if (one.revision !== null && other.revision !== null) return one.revision === other.revision
	const lists = (render: PageRender) => outerLists(render.body).map(list => list.outerHTML).join('')
	return lists(one) === lists(other) && surroundings(one.body) === surroundings(other.body)
}

/**
 * Whether a render already has every operation done on the live page: a dev server can answer with the
 * page from before the last write. `edited` holds sections whose content was written, so only the server knows it.
 */
export function showsOperations(shown: ShownPage, next: PageRender, edited: WeakSet<HTMLElement>): boolean {
	return outerLists(next.body).every(list => {
		const live = findList(addressOf(list))
		if (!live || shapeOf(live) !== shapeOf(list)) return false
		const before = sectionsOf(outerLists(shown.render.body).find(old => addressOf(old) === addressOf(list)) ?? list)
		const rendered = sectionsOf(list)
		return sectionsOf(live).every((el, index) => {
			if (isHidden(el) !== isHidden(rendered[index]!)) return false
			const old = before[shown.live.get(addressOf(list))?.indexOf(el) ?? -1]
			return !old || edited.has(el) || contentOf(old) === contentOf(rendered[index]!)
		})
	})
}

export interface PageChange {
	shown: ShownPage
	/** The CMS ID each element that stayed in the page has now, by the one it had. */
	ids: Map<string, string>
	/** The element that took the place of one, by the one that left. */
	replaced: Map<HTMLElement, HTMLElement>
}

/**
 * Put a new render in the live page: the sections that differ, and the numbering of everything that stays.
 * `onShown` runs with the change, before anything that watches the page can see it. False when the render is not wanted any more.
 */
export async function showRender(
	{ render: old, live }: ShownPage,
	next: PageRender,
	isStillWanted: () => boolean,
	onShown: (change: PageChange) => void,
): Promise<boolean> {
	const lists = outerLists(next.body)
	const oldLists = new Map(outerLists(old.body).map(list => [addressOf(list), list]))
	if (lists.length !== oldLists.size || lists.some(list => !oldLists.has(addressOf(list)) || !findList(addressOf(list)))) {
		throw new ReloadNeeded('The page has other lists of sections')
	}
	if (surroundings(old.body) !== surroundings(next.body)) throw new ReloadNeeded('The page changed around its sections')

	// Read only until everything is known to work out: a page half changed is worse than a reload.
	const plans = lists.map(list => {
		const address = addressOf(list)
		const target = findList(address)!
		const before = sectionsOf(oldLists.get(address)!)
		const known = live.get(address) ?? []
		const contents = before.map(contentOf)
		const now = sectionsOf(target)
		const used = new Set<HTMLElement>()
		const rendered = sectionsOf(list)
		const keeps = (el: HTMLElement | undefined, content: string) =>
			el !== undefined && !used.has(el) && typeOf(el) !== '' && contents[known.indexOf(el)] === content
		const kept = rendered.map((section, index) => {
			const content = contentOf(section)
			const el = keeps(now[index], content) ? now[index] : known.find(candidate => keeps(candidate, content))
			if (el) used.add(el)
			return el
		})
		return { address, target, before, known, now, rendered, kept }
	})
	const scripts = newScripts(old, next, plans.flatMap(({ rendered, kept }) => rendered.filter((_, index) => !kept[index])))
	const dropStyles = await loadStyles(old, next)
	// Another operation was done while the styles loaded: this render is an older page than the live one.
	if (!isStillWanted()) return false

	const ids = new Map<string, string>()
	const replaced = new Map<HTMLElement, HTMLElement>()
	const shown: ShownPage = { render: next, live: new Map() }
	const outside = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>(MARKED)].filter(el => !el.parentElement?.closest(LIST))
	const retags = [retag(outside(old.body), outside(next.body), outside(document.body), ids)]
	const arrangements = plans.map(({ address, target, before, known, now, rendered, kept }) => {
		const sections = rendered.map((section, index) => {
			const el = kept[index]
			if (!el) {
				const fresh = document.importNode(section, true)
				if (now[index] && !kept.includes(now[index])) replaced.set(now[index], fresh)
				return fresh
			}
			const marked = (root: Element) => [root, ...root.querySelectorAll(MARKED)].filter((node): node is HTMLElement => node.matches(MARKED))
			retags.push(retag(marked(before[known.indexOf(el)]!), marked(section), marked(el), ids))
			return el
		})
		shown.live.set(address, sections)
		return () => {
			arrange(target, sections)
			sections.forEach((el, index) => setHidden(el, isHidden(rendered[index]!)))
		}
	})

	const anchor = [...shown.live.values()].flat().find(el => el.isConnected && el.getBoundingClientRect().bottom > 0) ?? null
	keepInPlace(anchor, () => {
		retags.forEach(apply => apply())
		arrangements.forEach(apply => apply())
	})
	dropStyles()
	if (document.title !== next.title) document.title = next.title
	const meta = document.querySelector(`meta[name="${PAGE_REVISION_META}"]`)
	if (meta && next.revision !== null) meta.setAttribute('content', next.revision)
	onShown({ shown, ids, replaced })
	runScripts(shown, scripts)
	return true
}

/**
 * Give live elements the stamps of the new render. Both renders have the same elements in the same order; a
 * live one is found by the stamps it has. All are looked up before any is changed: the numbers overlap.
 */
function retag(before: Element[], after: Element[], live: HTMLElement[], ids: Map<string, string>): () => void {
	const keyOf = (el: Element) => `${el.getAttribute(CMS.ID_ATTRIBUTE)}|${el.getAttribute('data-cms-component-id')}`
	const byKey = new Map(live.map(el => [keyOf(el), el]))
	const pairs = before.flatMap((old, index) => {
		const next = after[index]
		const el = byKey.get(keyOf(old))
		return next && el ? [{ old, next, el }] : []
	})
	for (const { old, next } of pairs) {
		const [from, to] = [old.getAttribute(CMS.ID_ATTRIBUTE), next.getAttribute(CMS.ID_ATTRIBUTE)]
		if (from && to) ids.set(from, to)
	}
	return () => {
		for (const { next, el } of pairs) {
			for (const { name, value } of [...next.attributes]) if (isStamp(name) && el.getAttribute(name) !== value) el.setAttribute(name, value)
		}
	}
}

const isExecutable = (script: Element) => /^(module|(text|application)\/(java|ecma)script)?$/.test(script.getAttribute('type') ?? '')
const scriptKey = (script: Element) => script.getAttribute('src') ?? script.textContent ?? ''
/** Astro's scripts that define what an island is; running them for the first island is enough for all. */
const isIslandRuntime = (script: Element) => /self\.Astro\b|astro-island/.test(script.textContent ?? '')
const scriptsIn = (root: ParentNode) => [...root.querySelectorAll('script')].filter(script => isExecutable(script) && !isIslandRuntime(script))

/** Whether a section has an element of the site's own that its script defined already: the browser sets up each one put in the page. */
const setsItselfUp = (section: Element) =>
	[...section.querySelectorAll('*')].some(({ localName }) => localName !== 'astro-island' && localName.includes('-') && customElements.get(localName))

/** The scripts to run for sections put in the page. One that ran already set up the elements it found then and would miss the new ones. */
function newScripts(old: PageRender, next: PageRender, fresh: Element[]): Set<string> {
	const ran = new Set([...old.head.querySelectorAll('script'), ...old.body.querySelectorAll('script')].map(scriptKey))
	const types = new Set(fresh.map(typeOf))
	// A script is rendered with the first of the sections that need it only.
	const related = [old, next].flatMap(({ body }) => outerLists(body).flatMap(sectionsOf)).filter(section => types.has(typeOf(section)))
	if (!fresh.every(setsItselfUp) && related.some(section => scriptsIn(section).some(script => ran.has(scriptKey(script))))) {
		throw new ReloadNeeded('A changed section has a script that ran already')
	}
	return new Set([...next.body.querySelectorAll('script')].filter(isExecutable).map(scriptKey).filter(key => !ran.has(key)))
}

/** Scripts of parsed HTML do not run; one created here does. */
function runScripts({ render, live }: ShownPage, keys: Set<string>): void {
	const inSections = [...live.values()].flat().flatMap(section => [...section.querySelectorAll('script')])
	for (const script of [...inSections, ...render.body.querySelectorAll('script')]) {
		if (!isExecutable(script) || !keys.delete(scriptKey(script))) continue
		const running = document.createElement('script')
		for (const { name, value } of [...script.attributes]) running.setAttribute(name, value)
		running.textContent = script.textContent
		if (script.isConnected && script.ownerDocument === document) script.replaceWith(running)
		else document.body.append(running)
	}
}

/** Load the styles only the new render has. The result takes the ones it no longer has out. */
async function loadStyles(old: PageRender, next: PageRender): Promise<() => void> {
	const stylesOf = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>('style,link[rel~="stylesheet"]')]
	const keyOf = (el: HTMLElement) => el.getAttribute('href') ?? el.textContent ?? ''
	const before = new Set(stylesOf(old.head).map(keyOf))
	const after = new Set(stylesOf(next.head).map(keyOf))
	const loads = stylesOf(next.head).filter(el => !before.has(keyOf(el))).map(el => {
		const style = document.importNode(el, true)
		return new Promise<void>(resolve => {
			style.addEventListener('load', () => resolve(), { once: true })
			style.addEventListener('error', () => resolve(), { once: true })
			document.head.append(style)
			if (style.localName === 'style') resolve()
			else setTimeout(resolve, STYLES_MS)
		})
	})
	await Promise.all(loads)
	return () => {
		for (const el of stylesOf(document.head)) {
			const key = keyOf(el)
			if (before.has(key) && !after.has(key)) el.remove()
		}
	}
}
