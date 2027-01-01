import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	_resetToastThrottles,
	followPageUpdate,
	handleAttributeChange,
	handleColorChange,
	saveAllChanges,
	startEditMode,
	stopEditMode,
} from '../../../src/editor/editor'
import { canUndo, clearHistory, performRedo, performUndo, recordChange } from '../../../src/editor/history'
import { removeLink, setLinkUrl } from '../../../src/editor/list-editing'
import {
	listPageElements,
	matchPageElements,
	readableText,
	readTextSelection,
	renameNestedIds,
	writeTextSelection,
} from '../../../src/editor/page-update'
import * as signals from '../../../src/editor/signals'
import { loadEditsFromStorage } from '../../../src/editor/storage'
import { STRINGS } from '../../../src/editor/strings'
import type { ChangePayload, CmsConfig, CmsManifest, CollectionDefinition, ManifestEntry, PageSeoData } from '../../../src/editor/types'

const config: CmsConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }

/** Make `from` what `to` is, keeping the nodes, as a dev server that patches the live page does. */
function patch(from: Element, to: Element): void {
	for (const { name } of [...from.attributes]) if (!to.hasAttribute(name)) from.removeAttribute(name)
	for (const { name, value } of [...to.attributes]) if (from.getAttribute(name) !== value) from.setAttribute(name, value)
	const fresh = [...to.childNodes]
	const live = [...from.childNodes]
	fresh.forEach((node, i) => {
		const old = live[i]
		if (!old) from.appendChild(node.cloneNode(true))
		else if (old instanceof Element && node instanceof Element && old.tagName === node.tagName) patch(old, node)
		else if (old.nodeType === Node.TEXT_NODE && node.nodeType === Node.TEXT_NODE) {
			if (old.nodeValue !== node.nodeValue) old.nodeValue = node.nodeValue
		} else from.replaceChild(node.cloneNode(true), old)
	})
	live.slice(fresh.length).forEach(node => node.remove())
}

interface Update {
	cmsId: string
	newValue: string
	originalValue: string
	sourceSnippet: string
	sourceLine: number
}

/** The server: the lines of one page, rendered with counted IDs, and the manifest of the last render. */
const realFetch = globalThis.fetch
let lines: string[] = []
let manifestRequests = 0
let sentUpdates: Update[][] = []
let beforeSaveAnswer: () => Promise<void> | void = () => {}

/** A page other than the lines: its body, and what its manifest says besides IDs. */
let page: { html: string; entries: Record<string, Partial<ManifestEntry>>; seo?: PageSeoData } | null = null
let isPageManifestDown = false
/** Elements whose every change the server refuses. */
let refuse: string[] = []
let beforeManifestAnswer: (url: string) => Promise<void> | void = () => {}
/** The file of a collection entry, as it is when it is read. */
let readEntryFile: () => Promise<Record<string, unknown>> = async () => ({})

function renderLines(): string {
	if (page) return page.html
	return lines.map((line, i) => `<p data-cms-id="cms-${i}">${line}</p>`).join('') + '<a href="/next">Next</a>'
}

function updatePage(): void {
	const fresh = document.createElement('body')
	fresh.innerHTML = renderLines()
	patch(document.body, fresh)
}

function el(id: string): HTMLElement {
	const found = document.querySelector(`[data-cms-id="${id}"]`)
	if (!(found instanceof HTMLElement)) throw new Error(`No element ${id}`)
	return found
}

function type(id: string, text: string): void {
	el(id).focus()
	signals.setCurrentEditingId(id)
	el(id).textContent = text
	el(id).dispatchEvent(new Event('input', { bubbles: true }))
}

function toasts(): string[] {
	return signals.toasts.value.map(toast => toast.message)
}

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

beforeEach(async () => {
	lines = ['First', 'Second', 'Third']
	manifestRequests = 0
	sentUpdates = []
	beforeSaveAnswer = () => {}
	page = null
	isPageManifestDown = false
	refuse = []
	beforeManifestAnswer = () => {}
	sessionStorage.clear()
	signals.toasts.value = []
	Object.defineProperty(window, 'location', { value: { pathname: '/', href: 'http://localhost/' }, writable: true })
	const respond = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = input instanceof Request ? input.url : input.toString()
		if (url.includes('/update')) {
			const { changes }: { changes: Update[] } = JSON.parse(String(init?.body))
			sentUpdates.push(changes)
			// As the source writer does: an edit is placed by the source the manifest named.
			for (const { cmsId, sourceSnippet, newValue } of page ? [] : changes) {
				const at = lines.indexOf(sourceSnippet)
				if (at === -1) return Response.json({ updated: 0, errors: [{ cmsId, error: `No "${sourceSnippet}" in the source` }] })
				lines[at] = newValue
			}
			await beforeSaveAnswer()
			if (refuse.length > 0) return Response.json({ updated: 0, errors: refuse.map(cmsId => ({ cmsId, error: 'Refused' })) })
			return Response.json({ updated: changes.length })
		}
		if (url.includes('/markdown/content')) return Response.json(await readEntryFile())
		if (url.includes('/index.json')) {
			manifestRequests++
			await beforeManifestAnswer(url)
			if (isPageManifestDown) return new Response('Down', { status: 503 })
		}
		const entries: CmsManifest['entries'] = {}
		if (page) {
			for (const [id, entry] of Object.entries(page.entries)) {
				entries[id] = { id, tag: 'p', text: '', sourcePath: 'src/pages/index.astro', sourceLine: 1, ...entry }
			}
			return Response.json({ entries, components: {}, componentDefinitions: {}, ...(page.seo && { seo: page.seo }) })
		}
		lines.forEach((text, i) => {
			entries[`cms-${i}`] = { id: `cms-${i}`, tag: 'p', text, sourcePath: 'src/pages/index.astro', sourceLine: i + 1, sourceSnippet: text }
		})
		return Response.json({ entries, components: {}, componentDefinitions: {} })
	}
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
	await open()
})

/** Load the page anew and start edit mode on it. */
async function open(): Promise<void> {
	stopEditMode()
	signals.resetAllState()
	clearHistory()
	document.body.innerHTML = renderLines()
	// happy-dom holds an observer's callback in a WeakRef and nowhere else, so a garbage collection ends it.
	const RealWeakRef = globalThis.WeakRef
	Object.assign(globalThis, {
		WeakRef: class<T> {
			constructor(private readonly target: T) {}
			deref(): T {
				return this.target
			}
		},
	})
	await startEditMode(config)
	globalThis.WeakRef = RealWeakRef
}

afterEach(() => {
	globalThis.fetch = realFetch
	stopEditMode()
	document.body.innerHTML = ''
})

describe('the dev server patches the page in edit mode', () => {
	test('two saves in a row, each followed by an update', async () => {
		for (const text of ['Changed once', 'Changed twice']) {
			type('cms-1', text)
			expect(await saveAllChanges(config)).toEqual({ success: true, updated: 1 })
			updatePage()
			await settle()
			expect(el('cms-1').contentEditable).toBe('true')
			expect(el('cms-1').textContent).toBe(text)
			expect(signals.totalDirtyCount.value).toBe(0)
		}
		expect(lines).toEqual(['First', 'Changed twice', 'Third'])
		expect(sentUpdates[1]![0]!.originalValue).toBe('Changed once')
	})

	test('elements are editable again before anything is loaded', async () => {
		updatePage()
		await Promise.resolve()
		await Promise.resolve()
		expect([0, 1, 2].map(i => el(`cms-${i}`).contentEditable)).toEqual(['true', 'true', 'true'])
	})

	test('a save right after an update waits for the new manifest', async () => {
		lines[1] = 'Changed elsewhere'
		updatePage()
		await Promise.resolve()
		await Promise.resolve()
		type('cms-1', 'Mine')
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(lines[1]).toBe('Mine')
	})

	test('an unsaved edit, its caret and its undo step stay', async () => {
		type('cms-2', 'Third, longer')
		writeTextSelection(el('cms-2'), { start: 5, end: 5 })
		document.dispatchEvent(new Event('selectionchange'))
		lines[0] = 'First, saved'
		updatePage()
		await settle()

		expect(el('cms-0').textContent).toBe('First, saved')
		expect(el('cms-2').textContent).toBe('Third, longer')
		expect(signals.dirtyChangesCount.value).toBe(1)
		expect(document.activeElement).toBe(el('cms-2'))
		expect(readTextSelection(el('cms-2'))).toEqual({ start: 5, end: 5 })

		// Typing goes on through one listener, not one per update.
		type('cms-2', 'Third, longer still')
		expect(signals.getPendingChange('cms-2')?.newText).toBe('Third, longer still')
		performUndo()
		expect(canUndo.value).toBe(true)
		performUndo()
		expect(el('cms-2').textContent).toBe('Third')
		expect(signals.totalDirtyCount.value).toBe(0)
	})

	test('an unsaved edit stays in an element the editor itself moved, whose ID and field are new', async () => {
		const field = (id: string, at: number, text: string): [string, Partial<ManifestEntry>] => [id, {
			text,
			collectionName: 'home',
			fieldPath: `sections.${at}.title`,
			fieldAddress: `home/home#sections.${at}.title`,
		}]
		const mark = (id: string, at: number, text: string) => `<p data-cms-id="${id}" data-nua-field="home/home#sections.${at}.title">${text}</p>`
		page = {
			html: mark('cms-0', 0, 'Same') + mark('cms-1', 1, 'Same'),
			entries: Object.fromEntries([field('cms-0', 0, 'Same'), field('cms-1', 1, 'Same')]),
		}
		await open()
		type('cms-0', 'Mine')
		const [first, second] = [el('cms-0'), el('cms-1')]

		// The section moved down: its element stays, with the numbers of the new render.
		second.after(first)
		for (const [moved, id, at] of [[first, 'cms-1', 1], [second, 'cms-0', 0]] as const) {
			moved.setAttribute('data-cms-id', id)
			moved.setAttribute('data-nua-field', `home/home#sections.${at}.title`)
		}
		followPageUpdate(new Map([['cms-0', 'cms-1'], ['cms-1', 'cms-0']]))
		// At once, not only with the new manifest.
		for (const wait of [async () => {}, settle]) {
			await wait()
			expect(el('cms-1')).toBe(first)
			expect([first.textContent, second.textContent]).toEqual(['Mine', 'Same'])
			expect([first.contentEditable, second.contentEditable]).toEqual(['true', 'true'])
			expect(signals.dirtyChanges.value.map(([id, { newText }]) => [id, newText])).toEqual([['cms-1', 'Mine']])
		}
		expect(toasts()).toEqual([])
	})

	test('an unsaved edit follows its element when the IDs shift', async () => {
		type('cms-2', 'Third, longer')
		lines = ['New line', 'First', 'Second', 'Third']
		updatePage()
		await settle()

		expect(document.querySelectorAll('[contenteditable="true"]')).toHaveLength(4)
		expect(el('cms-2').textContent).toBe('Second')
		expect(el('cms-3').textContent).toBe('Third, longer')
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(lines).toEqual(['New line', 'First', 'Second', 'Third, longer'])
	})

	test('an unsaved edit whose element is gone is dropped with a notice, not put on another', async () => {
		type('cms-1', 'Second, longer')
		lines = ['First', 'Third']
		updatePage()
		await settle()

		expect(el('cms-1').textContent).toBe('Third')
		expect(signals.totalDirtyCount.value).toBe(0)
		expect(signals.toasts.value).toMatchObject([{ message: STRINGS.editor.editLostToUpdate, copyText: 'Second, longer' }])
	})

	test('an edit that only takes formatting off stays', async () => {
		lines[1] = '<strong>Second</strong>'
		await open()
		type('cms-1', 'Second')
		lines[0] = 'Changed elsewhere'
		updatePage()
		await settle()
		expect(el('cms-1').innerHTML).toBe('Second')
		expect(signals.dirtyChanges.value.map(([id]) => id)).toEqual(['cms-1'])
		expect(toasts()).toEqual([])
	})

	test('an edit made while a save runs is not taken for saved', async () => {
		type('cms-1', 'Sent')
		beforeSaveAnswer = async () => {
			updatePage()
			await settle()
			type('cms-1', 'Sent and more')
			type('cms-0', 'Another')
		}
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(el('cms-1').textContent).toBe('Sent and more')
		expect(signals.dirtyChanges.value.map(([id]) => id).sort()).toEqual(['cms-0', 'cms-1'])
		expect(Object.keys(loadEditsFromStorage()).sort()).toEqual(['cms-0', 'cms-1'])

		beforeSaveAnswer = () => {}
		await settle()
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(lines).toEqual(['Another', 'Sent and more', 'Third'])
	})

	test('an edit the server refused stays unsaved, and can be saved after the update', async () => {
		type('cms-1', 'Mine')
		lines[1] = 'Changed elsewhere'
		expect((await saveAllChanges(config)).success).toBe(false)
		updatePage()
		await settle()
		expect(el('cms-1').textContent).toBe('Mine')
		expect(signals.dirtyChangesCount.value).toBe(1)
		// The user is told that the text under theirs is another one before saving over it.
		expect(toasts()).toEqual([STRINGS.editor.editedElsewhere])
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(lines[1]).toBe('Mine')
	})

	test("a marked element's edit never moves to another entry's field", async () => {
		const field = (id: string, address: string, text: string) => `<p data-cms-id="${id}" data-nua-field="${address}">${text}</p>`
		page = {
			html: field('cms-0', 'posts/x#title', 'X') + field('cms-1', 'posts/z#title', 'Z'),
			entries: { 'cms-0': { fieldAddress: 'posts/x#title' }, 'cms-1': { fieldAddress: 'posts/z#title' } },
		}
		await open()
		type('cms-0', 'X, longer')
		page = {
			html: field('cms-0', 'posts/y#title', 'Y') + field('cms-1', 'posts/z#title', 'Z'),
			entries: { 'cms-0': { fieldAddress: 'posts/y#title' }, 'cms-1': { fieldAddress: 'posts/z#title' } },
		}
		updatePage()
		await settle()
		expect(el('cms-0').textContent).toBe('Y')
		expect(signals.totalDirtyCount.value).toBe(0)
		expect(toasts()).toEqual([STRINGS.editor.editLostToUpdate])
	})

	test('an edit matched only by its place is dropped when the place has another source', async () => {
		const titles = (first: string, file: string) => ({
			html: `<p data-cms-id="cms-0">${first}</p><p data-cms-id="cms-1">Z</p>`,
			entries: { 'cms-0': { text: first, sourcePath: file }, 'cms-1': { text: 'Z' } },
		})
		page = titles('X', 'src/content/posts/x.md')
		await open()
		type('cms-0', 'X, longer')
		page = titles('Y', 'src/content/posts/y.md')
		updatePage()
		await settle()
		expect(el('cms-0').textContent).toBe('Y')
		expect(signals.totalDirtyCount.value).toBe(0)
		expect(toasts()).toContain(STRINGS.editor.editLostToUpdate)
	})

	test('unsaved edits and their stored copy outlive a page manifest that does not load', async () => {
		type('cms-1', 'Second, longer')
		lines = ['New line', 'First', 'Second', 'Third']
		isPageManifestDown = true
		updatePage()
		await settle()
		expect(el('cms-2').textContent).toBe('Second, longer')
		expect(loadEditsFromStorage()['cms-2']?.newText).toBe('Second, longer')
		expect(saveAllChanges(config)).rejects.toThrow(STRINGS.editor.manifestNotLoaded)
		await settle()
		expect(sentUpdates).toHaveLength(0)
		expect(signals.isSaving.value).toBe(false)

		isPageManifestDown = false
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(lines).toEqual(['New line', 'First', 'Second, longer', 'Third'])
	})

	test('an element located on demand stays editable, with its edit', async () => {
		let located = false
		const pageWith = (first: string) => ({
			html: `<p data-cms-id="cms-0">${first}</p><p data-cms-id="cms-1">Hidden</p>`,
			entries: { 'cms-0': { text: first }, 'cms-1': { text: 'Hidden', sourcePath: located ? 'src/data/hidden.ts' : undefined } },
		})
		page = pageWith('A')
		beforeManifestAnswer = url => {
			if (url.includes('locate=cms-1')) located = true
			page!.entries = pageWith('A').entries
		}
		await open()
		el('cms-1').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
		await settle()
		expect(el('cms-1').contentEditable).toBe('true')
		type('cms-1', 'Hidden, longer')

		// A new render's manifest does not know the place again until asked for it.
		located = false
		page = pageWith('B')
		updatePage()
		await settle()
		expect(el('cms-1').contentEditable).toBe('true')
		expect(el('cms-1').textContent).toBe('Hidden, longer')
		expect(signals.dirtyChangesCount.value).toBe(1)
	})

	test('a colour and an attribute edit are saved to where the new render has them', async () => {
		const linkAt = (line: number, before = '') => {
			const source = { sourcePath: 'src/pages/index.astro', sourceLine: line, sourceSnippet: `line ${line}` }
			return {
				html: `${before}<a data-cms-id="cms-0" class="text-red-500" href="/old">Link</a>`,
				entries: {
					'cms-0': {
						tag: 'a',
						text: 'Link',
						sourceLine: line,
						attributes: { href: { value: '/old', ...source } },
						colorClasses: { text: { value: 'text-red-500', ...source } },
					},
				},
			}
		}
		page = linkAt(4)
		await open()
		handleColorChange(config, 'cms-0', 'text', 'text-red-500', 'text-blue-500')
		handleAttributeChange(config, 'cms-0', 'href', '/new')
		page = linkAt(9, '<hr>')
		updatePage()
		await settle()
		expect(el('cms-0').className).toBe('text-blue-500')
		expect(el('cms-0').getAttribute('href')).toBe('/new')
		await saveAllChanges(config)
		expect(sentUpdates[0]).toHaveLength(2)
		expect(sentUpdates[0]!.map(change => [change.sourceLine, change.sourceSnippet])).toEqual([[9, 'line 9'], [9, 'line 9']])
	})

	test('a refused colour change stays unsaved', async () => {
		page = {
			html: '<p data-cms-id="cms-0" class="text-red-500">A</p>',
			entries: { 'cms-0': { text: 'A', colorClasses: { text: { value: 'text-red-500' } } } },
		}
		await open()
		handleColorChange(config, 'cms-0', 'text', 'text-red-500', 'text-blue-500')
		refuse = ['cms-0']
		expect((await saveAllChanges(config)).success).toBe(false)
		expect(signals.dirtyColorChanges.value).toHaveLength(1)
		updatePage()
		await settle()
		expect(el('cms-0').className).toBe('text-blue-500')
		expect(signals.dirtyColorChanges.value).toHaveLength(1)
	})

	test('a save waits for an update that comes while it waits for another', async () => {
		type('cms-2', 'Mine')
		let release = () => {}
		const held = new Promise<void>(resolve => {
			release = resolve
		})
		beforeManifestAnswer = () => held
		lines = ['New', ...lines]
		updatePage()
		await Promise.resolve()
		await Promise.resolve()
		const save = saveAllChanges(config)
		lines = ['Newer', ...lines]
		updatePage()
		await settle()
		expect(sentUpdates).toHaveLength(0)
		release()
		expect((await save).success).toBe(true)
		expect(lines).toEqual(['Newer', 'New', 'First', 'Second', 'Mine'])
		expect(sentUpdates[0]![0]!.cmsId).toBe('cms-4')
	})

	test('what was saved is marked as saved under the IDs an update gave meanwhile', async () => {
		type('cms-1', 'Saved')
		beforeSaveAnswer = async () => {
			lines = ['New', ...lines]
			updatePage()
			await settle()
		}
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(signals.totalDirtyCount.value).toBe(0)
		expect(signals.getPendingChange('cms-1')!.originalText).toBe('First')
		expect(signals.getPendingChange('cms-2')!.originalText).toBe('Saved')
		expect(toasts()).toEqual([])
	})

	test('edits of an element and of one inside it both stay, with the caret and the undo step', async () => {
		const nested = (other: string) => ({
			html: `<p data-cms-id="cms-0">Read <a data-cms-id="cms-1" href="/a">more</a></p><p data-cms-id="cms-2">${other}</p>`,
			entries: { 'cms-0': { text: 'Read {{cms:cms-1}}' }, 'cms-1': { tag: 'a', text: 'more' }, 'cms-2': { text: other } },
		})
		page = nested('A')
		await open()
		signals.setCurrentEditingId('cms-0')
		el('cms-0').firstChild!.nodeValue = 'Now read '
		el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
		type('cms-1', 'much more')
		writeTextSelection(el('cms-1'), { start: 4, end: 4 })
		document.dispatchEvent(new Event('selectionchange'))

		page = nested('B')
		updatePage()
		await settle()
		expect(el('cms-0').textContent).toBe('Now read much more')
		expect(signals.dirtyChangesCount.value).toBe(2)
		expect(document.activeElement).toBe(el('cms-1'))
		expect(readTextSelection(el('cms-1'))).toEqual({ start: 4, end: 4 })
		performUndo()
		expect(el('cms-1').textContent).toBe('more')
	})

	/** A page with a list edited as a whole and a paragraph after it. */
	const withList = (items: string[], other: string) => ({
		html: `<ul data-cms-id="cms-0">${items.map(item => `\n\t<li>${item}</li>`).join('')}\n</ul><p data-cms-id="cms-1">${other}</p>`,
		entries: { 'cms-0': { tag: 'ul', text: items.join('\n'), isList: true }, 'cms-1': { text: other } },
	})
	/** Add an item at the end of the list, as Enter and typing do. */
	const addItem = (text: string) => {
		signals.setCurrentEditingId('cms-0')
		el('cms-0').focus()
		const item = document.createElement('li')
		item.innerHTML = text || '<br>'
		el('cms-0').append(item)
		el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
		return item
	}

	test('an unsaved edit of a list stays with its caret and its undo step', async () => {
		page = withList(['Spade', 'Rake'], 'A')
		await open()
		addItem('Hose')
		const empty = addItem('')
		getSelection()!.setBaseAndExtent(empty, 0, empty, 0)
		document.dispatchEvent(new Event('selectionchange'))

		page = withList(['Spade', 'Rake'], 'B')
		updatePage()
		await settle()
		expect([...el('cms-0').children].map(item => item.textContent)).toEqual(['Spade', 'Rake', 'Hose', ''])
		expect(signals.getPendingChange('cms-0')).toMatchObject({ isDirty: true, originalText: 'Spade\nRake' })
		expect(el('cms-0').lastElementChild!.contains(getSelection()!.anchorNode)).toBe(true)
		expect(toasts()).toEqual([])

		expect(canUndo.value).toBe(true)
		while (canUndo.value) performUndo()
		expect([...el('cms-0').children].map(item => item.textContent)).toEqual(['Spade', 'Rake'])
		expect(signals.totalDirtyCount.value).toBe(0)
	})

	test('an unsaved edit over formatting someone else added comes with a notice', async () => {
		page = withList(['Spade', 'Rake'], 'A')
		await open()
		addItem('Hose')
		page = withList(['<strong>Spade</strong>', 'Rake'], 'A')
		updatePage()
		await settle()
		expect(toasts()).toEqual([STRINGS.editor.editedElsewhere])
	})

	test('typing in a list between a save and its update is not taken for a change elsewhere', async () => {
		page = withList(['Spade', 'Rake'], 'A')
		await open()
		addItem('Hose')
		addItem('Pot')
		await saveAllChanges(config)
		addItem('Seeds')
		page = withList(['Spade', 'Rake', 'Hose', 'Pot'], 'A')
		updatePage()
		await settle()
		expect([...el('cms-0').children].map(item => item.textContent)).toEqual(['Spade', 'Rake', 'Hose', 'Pot', 'Seeds'])
		expect(signals.totalDirtyCount.value).toBe(1)
		expect(toasts()).toEqual([])
	})

	test('typing on in a list with different items while its save runs sends tags the server knows, with an update, without one and after a reload', async () => {
		const own = encodeURIComponent('<li id="spade" class="first">')
		const plain = encodeURIComponent('<li class="last">')
		const copy = encodeURIComponent('<li class="first">')
		const marked = (marks: string[], items: string[]) => {
			const rendered = withList(items, 'A')
			for (const mark of marks) rendered.html = rendered.html.replace('<li>', `<li data-cms-list-item="${mark}">`)
			return rendered
		}
		for (const after of ['update', 'nothing', 'reload'] as const) {
			sentUpdates = []
			sessionStorage.clear()
			page = marked([own, plain], ['Spade', 'Hose'])
			await open()
			const fork = addItem('Fork')
			el('cms-0').children[0]!.after(fork)
			fork.setAttribute('data-cms-list-item', `+${own}`)
			el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
			beforeSaveAnswer = async () => {
				page = marked([own, copy, plain], ['Spade', 'Fork', 'Hose'])
				if (after === 'update') updatePage()
				await settle()
				el('cms-0').children[1]!.append(' two')
				el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
			}
			await saveAllChanges(config)
			beforeSaveAnswer = () => {}
			await settle()
			if (after === 'reload') await open()

			expect(await saveAllChanges(config)).toMatchObject({ success: true })
			const [{ listItems, listItemMarks, originalListItems, originalListItemMarks } = {}] = sentUpdates.at(-1) as unknown as ChangePayload[]
			expect({ after, listItems, listItemMarks, originalListItems }).toEqual({
				after,
				listItems: ['Spade', 'Fork two', 'Hose'],
				listItemMarks: after === 'update' ? [own, copy, plain] : [own, `+${own}`, plain],
				originalListItems: ['Spade', 'Fork', 'Hose'],
			})
			// The new item goes by the tag it was made from, or by the one it has now: the server takes both for the same.
			expect(originalListItemMarks?.map(mark => mark === `+${own}` ? copy : mark)).toEqual([own, copy, plain])
		}
	})

	test('typing on in a list while its save runs is kept after a reload, whatever editing left in the items', async () => {
		const link = `<a href="/a" data-cms-list-link="${encodeURIComponent('<a href="/a">')}">Spade</a>`
		const leftovers = {
			'the break of a refilled item': (list: HTMLElement) => list.children[1]!.append(' old', document.createElement('br')),
			'the break of a refilled link': (list: HTMLElement) => list.children[0]!.append(document.createElement('br')),
			'an emptied link': (list: HTMLElement) => {
				list.querySelector('a')!.textContent = ''
				list.children[0]!.append('Spade')
			},
			'an empty item': (list: HTMLElement) => list.insertAdjacentHTML('beforeend', '<li><br></li>'),
		}
		for (const [name, leave] of Object.entries(leftovers)) {
			sessionStorage.clear()
			signals.toasts.value = []
			_resetToastThrottles()
			page = withList([link, 'Rake'], 'A')
			Object.assign(page.entries['cms-0']!, { text: 'Spade\nRake' })
			await open()
			signals.setCurrentEditingId('cms-0')
			const input = () => el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
			el('cms-0').children[1]!.prepend('Good ')
			leave(el('cms-0'))
			input()
			beforeSaveAnswer = () => {
				el('cms-0').children[1]!.prepend('Very ')
				input()
			}
			expect(await saveAllChanges(config)).toMatchObject({ success: true })
			beforeSaveAnswer = () => {}
			const { listItems } = (sentUpdates.at(-1) as unknown as ChangePayload[])[0]!
			const saved = listItems!.filter(Boolean).map(item => item.replace(/<a [^>]*>Spade<\/a>/, link))
			page = withList(saved, 'A')
			Object.assign(page.entries['cms-0']!, { text: `Spade\n${saved[1]}` })
			await open()
			expect([name, toasts(), signals.totalDirtyCount.value]).toEqual([name, [], 1])
			expect(el('cms-0').children[1]!.textContent).toStartWith('Very Good Rake')
		}
	})

	describe('an element marked with a prop, with a link beside its text', () => {
		const link = (title: string) => `<a href="#x"><i>#</i><span>Link to ${title}</span></a>`
		const heading = (title: string, more: Partial<ManifestEntry> = {}, place = 0) => ({
			html: `<h2 data-cms-id="cms-0" data-nua-prop="src/components/Title.astro#title" data-cms-own-text="${place}">`
				+ `${place === 0 ? title + link(title) : link(title) + title}</h2>`,
			entries: {
				'cms-0': {
					id: 'cms-0',
					tag: 'h2',
					text: title,
					propAddress: 'src/components/Title.astro#title',
					allowStyling: false,
					sourcePath: 'src/pages/index.astro',
					sourceLine: 3,
					sourceSnippet: `<Title title="${title}" />`,
					...more,
				},
			},
		})
		/** An input as the browser announces it, over what is selected. */
		const input = (inputType: string, data: string | null = null) => {
			const event = new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType, data })
			Object.assign(event, { getTargetRanges: () => [getSelection()!.getRangeAt(0)] })
			el('cms-0').dispatchEvent(event)
			return event.defaultPrevented
		}
		const start = async (place = 0) => {
			page = heading('Garden', {}, place)
			await open()
			el('cms-0').focus()
			signals.setCurrentEditingId('cms-0')
		}
		const text = () => [...el('cms-0').childNodes].filter(node => node instanceof Text).map(node => node.data).join('|')
		const html = () => el('cms-0').innerHTML.replaceAll(' data-cms-disabled="true"', '').replace(/&nbsp;|\u00a0/g, '_')

		test('has only its text edited, wherever the selection reaches, and saves it under the prop', async () => {
			for (const place of [0, 1]) {
				await start(place)
				getSelection()!.selectAllChildren(el('cms-0'))
				expect(input('insertText', 'O')).toBe(true)
				for (const char of 'ur  plot') input('insertText', char)
				expect(html()).toBe(place === 0 ? `Our__plot${link('Garden')}` : `${link('Garden')}Our__plot`)

				getSelection()!.selectAllChildren(el('cms-0'))
				input('deleteContentBackward')
				expect([text(), html()]).toEqual(['', link('Garden')])
				// A repaint, as of an undo, loses the empty text.
				el('cms-0').innerHTML = link('Garden')
				getSelection()!.collapse(el('cms-0').querySelector('span')!.firstChild!, 2)
				for (const char of 'Our plot') input('insertText', char)
				expect(html()).toBe(place === 0 ? `Our plot${link('Garden')}` : `${link('Garden')}Our plot`)

				sentUpdates = []
				await saveAllChanges(config)
				const [sent] = sentUpdates.at(-1) as unknown as ChangePayload[]
				expect(sent).toMatchObject({ propName: 'title', originalValue: 'Garden', newValue: 'Our plot', sourceSnippet: '<Title title="Garden" />' })
				expect(sent).not.toHaveProperty('htmlValue')
			}
		})

		test('takes a paste as one line, and is no longer changed once the text is back', async () => {
			await start()
			getSelection()!.collapse(el('cms-0').querySelector('i')!.firstChild!, 1)
			const data = new DataTransfer()
			data.setData('text/plain', ' in\nMay')
			el('cms-0').dispatchEvent(Object.assign(new Event('paste', { bubbles: true, cancelable: true }), { clipboardData: data }))
			expect(html()).toBe(`Garden in May${link('Garden')}`)
			expect(signals.getPendingChange('cms-0')).toMatchObject({ newText: 'Garden in May', isDirty: true, hasStyledContent: false })
			performUndo()
			expect(html()).toBe(`Garden${link('Garden')}`)
			expect(signals.getPendingChange('cms-0')?.isDirty).toBe(false)
		})

		test('gets back an element that an input method took', async () => {
			await start()
			el('cms-0').dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
			el('cms-0').textContent = 'Zahrada'
			el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
			expect(html()).toBe(`Zahrada${link('Garden')}`)
			expect(signals.getPendingChange('cms-0')).toMatchObject({ newText: 'Zahrada', isDirty: true })
		})

		test('keeps what is typed while a save renders the new text in the link too', async () => {
			await start()
			getSelection()!.collapse(el('cms-0').firstChild!, 6)
			input('insertText', 's')
			beforeSaveAnswer = async () => {
				page = heading('Gardens')
				updatePage()
				await settle()
				getSelection()!.collapse(el('cms-0').firstChild!, 7)
				input('insertText', '!')
			}
			expect(await saveAllChanges(config)).toMatchObject({ success: true })
			beforeSaveAnswer = () => {}
			await settle()
			expect(toasts()).not.toContain(STRINGS.editor.editedElsewhere)
			await saveAllChanges(config)
			expect(sentUpdates.at(-1)).toMatchObject([{ originalValue: 'Gardens', newValue: 'Gardens!' }])
			page = heading('Gardens!')
			updatePage()
			await settle()
			expect(signals.dirtyChanges.value).toEqual([])
			expect(html()).toBe(`Gardens!${link('Gardens!')}`)
		})

		test('says why it cannot be edited, without a search', async () => {
			for (const propLock of ['expression', 'spread', 'default', 'other-text', 'place'] as const) {
				signals.toasts.value = []
				_resetToastThrottles()
				page = heading('Garden', { propLock, sourcePath: undefined, sourceSnippet: undefined })
				await open()
				expect(el('cms-0').contentEditable).toBe('false')
				const requests = manifestRequests
				el('cms-0').click()
				await settle()
				expect(toasts()).toEqual([STRINGS.editor.propLock[propLock]('title')])
				expect(manifestRequests).toBe(requests)
			}
		})
	})

	test('an edit of a list one item of which another person gave a tag of its own says what the page has now, also after a reload', async () => {
		const mark = encodeURIComponent('<li class="a">')
		const wide = encodeURIComponent('<li class="a wide">')
		const marked = (first: string) => {
			const rendered = withList(['Spade', 'Hose'], 'A')
			rendered.html = rendered.html.replace('<li>', `<li class="${first === wide ? 'a wide' : 'a'}" data-cms-list-item="${first}">`)
			rendered.html = rendered.html.replace('<li>', `<li class="a" data-cms-list-item="${mark}">`)
			return rendered
		}
		for (const isReloaded of [false, true]) {
			sentUpdates = []
			sessionStorage.clear()
			page = marked(mark)
			await open()
			el('cms-0').focus()
			el('cms-0').children[1]!.append(' two')
			el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
			page = marked(wide)
			updatePage()
			await settle()
			if (isReloaded) await open()

			expect(await saveAllChanges(config)).toMatchObject({ success: true })
			const [sent] = sentUpdates.at(-1) as unknown as ChangePayload[]
			expect(sent).toMatchObject({ listItems: ['Spade', 'Hose two'], listItemMarks: [mark, mark], originalListItemMarks: [wide, mark] })
		}
	})

	test('a list with a link is saved and undone with its links as the source has them, and an update of the page keeps the edit', async () => {
		const li = encodeURIComponent('<li>')
		const link = encodeURIComponent(`<a href='/a' target=_blank>`)
		const rendered = (other: string) => {
			const list = withList([`<a href="/a" target="_blank" data-cms-list-link="${link}">Spade</a>: old`, 'Hose'], other)
			list.html = list.html.replaceAll('<li>', `<li data-cms-list-item="${li}">`)
			Object.assign(list.entries['cms-0'], { text: 'Spade: old\nHose' })
			return list
		}
		const items = (text: string) => [`<a data-cms-list-link="${link}">${text}</a>: old`, 'Hose']
		page = rendered('A')
		await open()
		el('cms-0').focus()
		el('cms-0').querySelector('a')!.textContent = 'Fork'
		el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
		performUndo()
		expect(el('cms-0').querySelector('a')!.textContent).toBe('Spade')
		expect(signals.totalDirtyCount.value).toBe(0)
		performRedo()
		expect(el('cms-0').querySelector('a')!.outerHTML).toContain(link)

		page = rendered('B')
		updatePage()
		await settle()
		expect(el('cms-1').textContent).toBe('B')
		expect(el('cms-0').querySelector('a')!.textContent).toBe('Fork')

		expect(await saveAllChanges(config)).toMatchObject({ success: true })
		const [sent] = sentUpdates.at(-1) as unknown as ChangePayload[]
		expect(sent).toMatchObject({ listItems: items('Fork'), originalListItems: items('Spade'), listItemMarks: [li, li] })
	})

	describe('a link in a list whose text stays the same', () => {
		const mark = (url: string) => encodeURIComponent(`<a href="${url}">`)
		const rendered = (item: string, other = 'A') => {
			const list = withList([item], other)
			Object.assign(list.entries['cms-0'], { text: 'Spade' })
			return list
		}
		const linked = (url: string, more = '') => `<a href="${url}"${more} data-cms-list-link="${mark(url)}">Spade</a>`
		const link = () => el('cms-0').querySelector('a')
		const edits = {
			'a new URL': () => setLinkUrl(link()!, '/b'),
			'a removed link': () => removeLink(link()!),
		}
		const edit = (name: keyof typeof edits) => {
			signals.setCurrentEditingId('cms-0')
			edits[name]()
			el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
		}
		const leadsTo = { 'a new URL': '/b', 'a removed link': undefined }
		const names = ['a new URL', 'a removed link'] as const

		for (const name of names) {
			test(`${name} survives an update of the page, and is done once the page has it`, async () => {
				page = rendered(linked('/a'))
				await open()
				edit(name)
				page = rendered(linked('/a'), 'B')
				updatePage()
				await settle()
				expect(link()?.getAttribute('href')).toBe(leadsTo[name])
				expect(signals.totalDirtyCount.value).toBe(1)

				page = rendered(name === 'a new URL' ? linked('/b') : 'Spade', 'C')
				updatePage()
				await settle()
				expect(signals.totalDirtyCount.value).toBe(0)
			})

			test(`${name} made while a save runs stays unsaved`, async () => {
				page = rendered(linked('/a'))
				await open()
				el('cms-0').focus()
				link()!.textContent = 'Fork'
				el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
				beforeSaveAnswer = () => edit(name)
				expect(await saveAllChanges(config)).toMatchObject({ success: true })
				beforeSaveAnswer = () => {}
				expect(signals.totalDirtyCount.value).toBe(1)
				expect(Object.keys(loadEditsFromStorage())).toEqual(['cms-0'])

				expect(await saveAllChanges(config)).toMatchObject({ success: true })
				const [sent] = sentUpdates.at(-1) as unknown as ChangePayload[]
				expect(sent!.listItems).toEqual([name === 'a new URL' ? `<a data-cms-list-link="${mark('/b')}">Fork</a>` : 'Fork'])
				expect(signals.totalDirtyCount.value).toBe(0)
			})
		}

		test("another person's router attribute on it is not taken over in silence", async () => {
			page = rendered(linked('/a'))
			await open()
			edit('a new URL')
			signals.toasts.value = []
			_resetToastThrottles()
			page = rendered(linked('/a', ' data-astro-reload'))
			updatePage()
			await settle()
			expect(signals.toasts.value).toHaveLength(1)
		})
	})

	test('a saved list is not taken for another element, and its next edit is kept', async () => {
		page = withList(['Spade', 'Rake'], 'A')
		await open()
		addItem('Hose')
		expect(await saveAllChanges(config)).toMatchObject({ success: true })
		page = withList(['Spade', 'Rake', 'Hose'], 'A')
		updatePage()
		await settle()
		expect(signals.totalDirtyCount.value).toBe(0)
		addItem('Pot')
		updatePage()
		await settle()
		expect(signals.getPendingChange('cms-0')).toMatchObject({ isDirty: true, originalText: 'Spade\nRake\nHose', newText: 'Spade\nRake\nHose\nPot' })
		expect(toasts()).toEqual([])
	})

	test('a replaced image is followed through updates, one that shifts it included', async () => {
		const withImage = (before: string[]) => ({
			html: before.map((text, i) => `<p data-cms-id="cms-${i}">${text}</p>`).join('')
				+ `<img data-cms-id="cms-${before.length}" data-cms-img="true" src="/old.png" alt="Old">`,
			entries: Object.fromEntries([...before, 'Old'].map((text, i) => [`cms-${i}`, { text }])),
		})
		page = withImage(['A'])
		await open()
		signals.updatePendingImageChange('cms-1', change => ({ ...change, newSrc: '/new.png', isDirty: true }))
		el('cms-1').setAttribute('src', '/new.png')
		for (const before of [['B'], ['New', 'B']]) {
			page = withImage(before)
			updatePage()
			await settle()
			expect(document.querySelector('img')!.getAttribute('src')).toBe('/new.png')
		}
		expect(signals.dirtyImageChanges.value.map(([id, change]) => [id, change.originalSrc])).toEqual([['cms-2', '/old.png']])
	})

	test('a replaced image takes over an alt written meanwhile', async () => {
		const withAlt = (alt: string) => ({
			html: `<img data-cms-id="cms-0" data-cms-img="true" src="/old.png" alt="${alt}">`,
			entries: { 'cms-0': { tag: 'img' } },
		})
		page = withAlt('Old')
		await open()
		el('cms-0').click()
		signals.mediaLibraryState.value.insertCallback!('/new.png', '')
		page = withAlt('Theirs')
		updatePage()
		await settle()
		const shown = () => [el('cms-0').getAttribute('src'), el('cms-0').getAttribute('alt')]
		expect(shown()).toEqual(['/new.png', 'Theirs'])
		performUndo()
		expect(shown()).toEqual(['/old.png', 'Theirs'])
		performRedo()
		expect(shown()).toEqual(['/new.png', 'Theirs'])
		await saveAllChanges(config)
		expect(sentUpdates.flat()).toMatchObject([{ cmsId: 'cms-0', newValue: '/new.png' }])
		expect(sentUpdates.flat()[0]).toHaveProperty('imageChange', { newSrc: '/new.png' })
	})

	test('links stay disabled', async () => {
		updatePage()
		const click = new MouseEvent('click', { bubbles: true, cancelable: true })
		document.querySelector('a')!.dispatchEvent(click)
		expect(click.defaultPrevented).toBe(true)
		await settle()
		expect(document.querySelector('a')!.hasAttribute('data-cms-disabled')).toBe(true)
	})

	test('the page stays as it is when edit mode ended, also while the manifest loads', async () => {
		updatePage()
		await Promise.resolve()
		stopEditMode()
		await settle()
		expect(document.querySelectorAll('[contenteditable="true"]')).toHaveLength(0)
		const requests = manifestRequests
		updatePage()
		await settle()
		expect(document.querySelectorAll('[contenteditable="true"]')).toHaveLength(0)
		expect(manifestRequests).toBe(requests)
	})

	test('what the editor changes itself is no update', async () => {
		const requests = manifestRequests
		type('cms-1', 'Edited')
		performUndo()
		await settle()
		expect(manifestRequests).toBe(requests)
	})
})

describe('while a save runs, on a page the server does not update', () => {
	/** A heading, a paragraph and a list edited as a whole; the manifest says what the source has. */
	const withTexts = (heading: string, paragraph: string, items: string[]) => ({
		html: `<h2 data-cms-id="cms-0">${heading}</h2><p data-cms-id="cms-1">${paragraph}</p>`
			+ `<ul data-cms-id="cms-2">${items.map(item => `<li>${item}</li>`).join('')}</ul>`,
		entries: {
			'cms-0': { tag: 'h2', text: heading },
			'cms-1': { text: paragraph },
			'cms-2': { tag: 'ul', text: items.join('\n'), isList: true },
		},
	})
	const typeItem = (text: string) => {
		signals.setCurrentEditingId('cms-2')
		el('cms-2').focus()
		el('cms-2').lastElementChild!.textContent = text
		el('cms-2').dispatchEvent(new Event('input', { bubbles: true }))
	}
	const typeInto = { heading: (text: string) => type('cms-0', text), paragraph: (text: string) => type('cms-1', text), list: typeItem }
	const ids = { heading: 'cms-0', paragraph: 'cms-1', list: 'cms-2' }
	const dirtyIds = () => signals.dirtyChanges.value.map(([id]) => id)
	const names = ['heading', 'paragraph', 'list'] as const

	beforeEach(async () => {
		page = withTexts('Garden', 'Sow in March', ['Peas'])
		await open()
	})

	for (const edited of names) {
		for (const typed of names) {
			test(`what is typed into the ${typed} after the ${edited} was sent stays unsaved`, async () => {
				typeInto[edited]('Sent')
				beforeSaveAnswer = async () => {
					await new Promise(resolve => setTimeout(resolve, 20))
					typeInto[typed]('Sent and more')
				}
				expect(await saveAllChanges(config)).toEqual({ success: true, updated: 1 })
				await settle()
				expect(el(ids[typed]).textContent).toBe('Sent and more')
				expect(dirtyIds()).toEqual([ids[typed]])
				expect(signals.totalDirtyCount.value).toBe(1)
				expect(Object.keys(loadEditsFromStorage())).toEqual([ids[typed]])

				beforeSaveAnswer = () => {}
				expect((await saveAllChanges(config)).success).toBe(true)
				expect(sentUpdates.map(changes => changes.map(({ newValue }) => newValue))).toEqual([['Sent'], ['Sent and more']])
				expect(signals.totalDirtyCount.value).toBe(0)
			})
		}
	}

	test('a save that fails or is refused keeps what was sent and what was typed meanwhile', async () => {
		for (const failure of ['no answer', 'refused'] as const) {
			sessionStorage.clear()
			await open()
			type('cms-0', 'Sent')
			type('cms-1', 'Sent too')
			beforeSaveAnswer = () => {
				type('cms-1', 'Sent too, and more')
				typeItem('Beans')
				if (failure === 'no answer') throw new Error('Offline')
				refuse = ['cms-0', 'cms-1']
			}
			const result = await saveAllChanges(config).catch((error: Error) => error.message)
			expect(result).toEqual(failure === 'no answer' ? 'Offline' : expect.objectContaining({ success: false }))
			await settle()
			expect(dirtyIds().sort()).toEqual(['cms-0', 'cms-1', 'cms-2'])
			expect([0, 1, 2].map(i => el(`cms-${i}`).textContent)).toEqual(['Sent', 'Sent too, and more', 'Beans'])
			expect(Object.keys(loadEditsFromStorage()).sort()).toEqual(['cms-0', 'cms-1', 'cms-2'])
		}
	})

	test('an SEO value changed again stays unsaved, and is saved to where the source has it now', async () => {
		const withTitle = (title: string) => {
			const source = { sourcePath: 'src/pages/index.astro', sourceLine: 3, sourceSnippet: `<title>${title}</title>` }
			return { ...withTexts('Garden', 'Sow in March', ['Peas']), seo: { title: { id: 'cms-seo-0', content: title, ...source } } }
		}
		page = withTitle('Old')
		await open()
		const edit = (newValue: string) => {
			const source = signals.getPendingSeoChange('cms-seo-0')?.source ?? { ...withTitle('Old').seo.title, value: 'Old' }
			signals.setPendingSeoChange('cms-seo-0', { id: 'cms-seo-0', source, originalValue: 'Old', newValue, isDirty: true })
		}
		edit('Sent')
		beforeSaveAnswer = () => {
			page = withTitle('Sent')
			signals.openSeoEditor()
			edit('Sent and more')
		}
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(signals.dirtySeoChanges.value.map(([, { newValue }]) => newValue)).toEqual(['Sent and more'])
		expect(signals.isSeoEditorOpen.value).toBe(true)

		beforeSaveAnswer = () => {}
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(sentUpdates.at(-1)).toMatchObject([{ newValue: 'Sent and more', originalValue: 'Sent', sourceSnippet: '<title>Sent</title>' }])
		expect(signals.totalDirtyCount.value).toBe(0)
	})

	test('an entry opened in the Markdown editor stays open with its text', async () => {
		type('cms-0', 'Sent')
		const entry = { filePath: 'src/content/posts/a.md', slug: 'a', frontmatter: {}, content: 'Typed', isDirty: true }
		beforeSaveAnswer = () => signals.setMarkdownPage(entry)
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(signals.currentMarkdownPage.value).toMatchObject({ content: 'Typed', isDirty: true })
	})

	test('an entry opened while a save runs, or read just before it, has what the save wrote', async () => {
		const filePath = 'src/content/posts/a.md'
		const definition: CollectionDefinition = {
			name: 'posts',
			label: 'Posts',
			path: 'src/content/posts',
			entryCount: 1,
			fields: [],
			fileExtension: 'md',
		}
		for (const opened of ['during', 'before'] as const) {
			await open()
			let title = 'Garden'
			let read = () => {}
			const isRead = new Promise<void>(resolve => {
				read = resolve
			})
			readEntryFile = async () => {
				const file = { filePath, content: 'Body', frontmatter: { title } }
				read()
				await new Promise(resolve => setTimeout(resolve, 5))
				return file
			}
			const openEntry = () => signals.openMarkdownEditorForEntry('posts', 'a', filePath, definition)
			type('cms-0', 'Sent')
			let opening: Promise<void> | undefined
			if (opened === 'before') {
				opening = openEntry()
				await isRead
			}
			beforeSaveAnswer = async () => {
				opening ??= openEntry()
				await new Promise(resolve => setTimeout(resolve, 20))
				title = 'Sent'
			}
			await saveAllChanges(config)
			await opening
			expect(signals.currentMarkdownPage.value).toMatchObject({ frontmatter: { title: 'Sent' }, isDirty: false })
			signals.resetMarkdownEditorState()
		}
	})

	test('an entry clicked while a save runs does not replace an editor opened meanwhile', async () => {
		const definition: CollectionDefinition = {
			name: 'posts',
			label: 'Posts',
			path: 'src/content/posts',
			entryCount: 1,
			fields: [],
			fileExtension: 'md',
		}
		const paths = ['src/content/posts/a.md', 'src/content/posts/b.md'] as const
		readEntryFile = async () => ({ filePath: paths[1], content: 'Body', frontmatter: {} })
		for (const isFormOpened of [true, false]) {
			await open()
			type('cms-0', 'Sent')
			const opening: Array<Promise<void>> = []
			beforeSaveAnswer = () => {
				for (const path of paths) opening.push(signals.openMarkdownEditorForEntry('posts', 'x', path, definition))
				if (!isFormOpened) return
				signals.openMarkdownEditorForNewPage('posts', definition)
				signals.updateMarkdownContent('Typed')
			}
			await saveAllChanges(config)
			await Promise.all(opening)
			expect(signals.markdownEditorState.value).toMatchObject(
				isFormOpened
					? { mode: 'create', currentPage: { content: 'Typed', isDirty: true } }
					// Without one, the entry clicked last opens.
					: { mode: 'edit', currentPage: { filePath: paths[1], content: 'Body' } },
			)
		}
	})

	test('a click on Markdown content that the page update after a save cuts short says so', async () => {
		page = withTexts('Garden', 'Sow in March', ['Peas'])
		page.html += '<div data-cms-id="cms-3" data-cms-markdown><p>Body</p></div>'
		page.entries['cms-3'] = { tag: 'div', text: 'Body', contentPath: 'src/content/posts/a.md' }
		readEntryFile = async () => {
			await new Promise(resolve => setTimeout(resolve, 20))
			return { filePath: 'src/content/posts/a.md', content: 'Body', frontmatter: {} }
		}
		await open()
		type('cms-0', 'Sent')
		beforeSaveAnswer = () => el('cms-3').click()
		await saveAllChanges(config)
		await new Promise(resolve => setTimeout(resolve, 60))
		expect(signals.isMarkdownEditorOpen.value).toBe(false)
		expect(toasts()).toEqual(['The page has just been updated. Click the content once more to edit it'])

		el('cms-3').click()
		await new Promise(resolve => setTimeout(resolve, 60))
		expect(signals.currentMarkdownPage.value).toMatchObject({ content: 'Body' })
	})

	test('an SEO title saved with a space at its end can be changed and saved again', async () => {
		const withTitle = (title: string, content = title.trim()) => {
			const source = { sourcePath: 'src/pages/index.astro', sourceLine: 3, sourceSnippet: `<title>${title}</title>` }
			return { ...withTexts('Garden', 'Sow in March', ['Peas']), seo: { title: { id: 'cms-seo-0', content, ...source } } }
		}
		page = withTitle('Old')
		await open()
		signals.setPendingSeoChange('cms-seo-0', { id: 'cms-seo-0', originalValue: 'Old', newValue: 'Sent ', isDirty: true })
		beforeSaveAnswer = () => {
			page = withTitle('Sent ')
			signals.updatePendingSeoChange('cms-seo-0', change => ({ ...change, newValue: 'Sent and more' }))
		}
		expect((await saveAllChanges(config)).success).toBe(true)
		await settle()
		beforeSaveAnswer = () => {
			page = withTitle('Sent and more')
		}
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(sentUpdates.at(-1)).toMatchObject([{ newValue: 'Sent and more', originalValue: 'Sent', sourceSnippet: '<title>Sent </title>' }])
		await settle()
		// The manifest has it now, so the next edit begins on what the source says, whoever writes it.
		expect(signals.pendingSeoChanges.value.size).toBe(0)
	})

	test('the media library stays open for the SEO editor that stays open', async () => {
		type('cms-0', 'Sent')
		beforeSaveAnswer = () => {
			signals.openSeoEditor()
			signals.setPendingSeoChange('cms-seo-0', { id: 'cms-seo-0', originalValue: 'Old', newValue: 'Typed', isDirty: true })
			signals.openMediaLibraryWithCallback(() => {})
		}
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(signals.isMediaLibraryOpen.value).toBe(true)
	})

	test('undo of an SEO value after a save that was refused in part leaves a change against the saved value', async () => {
		const change = { type: 'seo', cmsId: 'cms-seo-0', previousValue: 'Old', currentValue: 'Sent', originalValue: 'Old', wasDirty: false } as const
		signals.setPendingSeoChange('cms-seo-0', { id: 'cms-seo-0', originalValue: 'Old', newValue: 'Sent', isDirty: true })
		recordChange(change)
		type('cms-0', 'Refused')
		refuse = ['cms-0']
		expect((await saveAllChanges(config)).success).toBe(false)
		expect(signals.dirtySeoChangesCount.value).toBe(0)
		performUndo()
		performUndo()
		expect(signals.getPendingSeoChange('cms-seo-0')).toMatchObject({ originalValue: 'Sent', newValue: 'Old', isDirty: true })
		performRedo()
		expect(signals.dirtySeoChangesCount.value).toBe(0)
	})
})

describe('matchPageElements', () => {
	const page = (html: string) => {
		document.body.innerHTML = html
		return listPageElements(() => ({}))
	}
	const ids = (before: string, after: string) => {
		const old = page(before)
		return Object.fromEntries([...matchPageElements(old, page(after)).matched].map(([id, next]) => [id, next.id]))
	}
	const list = (...texts: string[]) => texts.map((text, i) => `<p data-cms-id="cms-${i}">${text}</p>`).join('')

	test('keeps repeated texts apart when an element is inserted', () => {
		expect(ids(list('More', 'A', 'More', 'B', 'More'), list('More', 'A', 'New', 'More', 'B', 'More'))).toEqual({
			'cms-0': 'cms-0',
			'cms-1': 'cms-1',
			'cms-2': 'cms-3',
			'cms-3': 'cms-4',
			'cms-4': 'cms-5',
		})
	})

	test('follows elements that changed places', () => {
		expect(ids(list('A', 'B', 'C'), list('C', 'B', 'A'))).toEqual({ 'cms-0': 'cms-2', 'cms-1': 'cms-1', 'cms-2': 'cms-0' })
	})

	test('does not match a removed element', () => {
		expect(ids(list('A', 'B', 'C'), list('A', 'C'))).toEqual({ 'cms-0': 'cms-0', 'cms-2': 'cms-1' })
	})

	test('tells links with the same text apart by where they lead', () => {
		const links = (...hrefs: string[]) => hrefs.map((href, i) => `<a data-cms-id="cms-${i}" href="${href}">More</a>`).join('')
		expect(ids(links('/a', '/b'), links('/a', '/new', '/b'))).toEqual({ 'cms-0': 'cms-0', 'cms-1': 'cms-2' })
	})

	test('follows a field by its address, and an item of a list inside its entry', () => {
		const fields = (...marked: Array<[string, string]>) =>
			marked.map(([address, text], i) => `<p data-cms-id="cms-${i}" data-nua-field="${address}">${text}</p>`).join('')
		expect(ids(
			fields(['a/x#title', 'X'], ['a/x#tags.0', 'One'], ['a/x#tags.1', 'Two']),
			fields(['a/y#title', 'X'], ['a/x#tags.0', 'New'], ['a/x#tags.1', 'One'], ['a/x#title', 'X changed'], ['a/x#tags.2', 'Two']),
		)).toEqual({ 'cms-0': 'cms-3', 'cms-1': 'cms-2', 'cms-2': 'cms-4' })
	})

	test('the text to copy has each item and each broken line on its own line', () => {
		expect(readableText('\n\t<li>Dig &amp;\n\t\t<b>sow</b></li><li>Water</li>\n')).toBe('Dig & sow\nWater')
		expect(readableText('Open<br>daily ')).toBe('Open\ndaily')
	})

	test('renames the IDs nested in edited content', () => {
		const { matched } = matchPageElements(page(list('A', 'B')), page(list('New', 'A', 'B')))
		expect(renameNestedIds('{{cms:cms-0}} and <a data-cms-id="cms-1">B</a>', matched)).toBe('{{cms:cms-1}} and <a data-cms-id="cms-2">B</a>')
	})
})
