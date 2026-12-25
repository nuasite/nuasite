import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { saveAllChanges, startEditMode, stopEditMode } from '../../../src/editor/editor'
import { canUndo, clearHistory, performUndo } from '../../../src/editor/history'
import { listPageElements, matchPageElements, readTextSelection, renameNestedIds, writeTextSelection } from '../../../src/editor/page-update'
import * as signals from '../../../src/editor/signals'
import type { CmsConfig, CmsManifest } from '../../../src/editor/types'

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
}

/** The server: the lines of one page, rendered with counted IDs, and the manifest of the last render. */
const realFetch = globalThis.fetch
let lines: string[] = []
let manifestRequests = 0
let sentUpdates: Update[][] = []
let beforeSaveAnswer: () => Promise<void> | void = () => {}

function renderLines(): string {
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

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

beforeEach(async () => {
	lines = ['First', 'Second', 'Third']
	manifestRequests = 0
	sentUpdates = []
	beforeSaveAnswer = () => {}
	sessionStorage.clear()
	signals.resetAllState()
	signals.toasts.value = []
	clearHistory()
	Object.defineProperty(window, 'location', { value: { pathname: '/', href: 'http://localhost/' }, writable: true })
	const respond = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = input instanceof Request ? input.url : input.toString()
		if (url.includes('/update')) {
			const { changes }: { changes: Update[] } = JSON.parse(String(init?.body))
			sentUpdates.push(changes)
			// As the source writer does: an edit is placed by the source the manifest named.
			for (const { cmsId, sourceSnippet, newValue } of changes) {
				const at = lines.indexOf(sourceSnippet)
				if (at === -1) return Response.json({ updated: 0, errors: [{ cmsId, error: `No "${sourceSnippet}" in the source` }] })
				lines[at] = newValue
			}
			await beforeSaveAnswer()
			return Response.json({ updated: changes.length })
		}
		if (url.includes('/index.json')) manifestRequests++
		const entries: CmsManifest['entries'] = {}
		lines.forEach((text, i) => {
			entries[`cms-${i}`] = { id: `cms-${i}`, tag: 'p', text, sourcePath: 'src/pages/index.astro', sourceLine: i + 1, sourceSnippet: text }
		})
		return Response.json({ entries, components: {}, componentDefinitions: {} })
	}
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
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
})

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
		expect(signals.toasts.value).toHaveLength(1)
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
		expect(Object.keys(JSON.parse(sessionStorage.getItem('cms-pending-edits') ?? '{}')).sort()).toEqual(['cms-0', 'cms-1'])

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
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(lines[1]).toBe('Mine')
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

describe('matchPageElements', () => {
	const page = (html: string) => {
		document.body.innerHTML = html
		return listPageElements(() => undefined)
	}
	const ids = (before: string, after: string) => {
		const old = page(before)
		return Object.fromEntries([...matchPageElements(old, page(after))].map(([id, next]) => [id, next.id]))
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

	test('renames the IDs nested in edited content', () => {
		const matched = matchPageElements(page(list('A', 'B')), page(list('New', 'A', 'B')))
		expect(renameNestedIds('{{cms:cms-0}} and <a data-cms-id="cms-1">B</a>', matched)).toBe('{{cms:cms-1}} and <a data-cms-id="cms-2">B</a>')
	})
})
