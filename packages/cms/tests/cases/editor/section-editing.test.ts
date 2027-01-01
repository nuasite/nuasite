import { refusalOfAddresses } from '@nuasite/cms-types'
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { h, render } from 'preact'
import { act } from 'preact/test-utils'
import { SectionSettings } from '../../../src/editor/components/section-settings'
import { saveAllChanges, startEditMode, stopEditMode } from '../../../src/editor/editor'
import { canRedo, canUndo, clearHistory, performRedo, performUndo } from '../../../src/editor/history'
import {
	changeSection,
	lastOperation,
	moveSection,
	readSection,
	removeSection,
	type SectionChanges,
	setSectionHidden,
	watchSections,
} from '../../../src/editor/section-editing'
import * as signals from '../../../src/editor/signals'
import { STRINGS } from '../../../src/editor/strings'
import type { CmsConfig, CmsManifest } from '../../../src/editor/types'

// Operations on a page's sections against a server with one file: each is written under the hash of the file
// the page shows, so nothing done here, an undo included, is written over somebody else's change.

const config: CmsConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }
/** No other test file writes to this entry: after a list item action the editor writes no more to one until the page loads anew. */
const ENTRY = 'composed/composed#'
const LIST = `${ENTRY}sections`

type Section = { type: string; title: string; background?: string; page?: string; columns?: number; hidden?: boolean }

let file: Section[] = []
let revision = 0
let isOffline = false
let reloads = 0
let writes: string[] = []
/** Runs once, between a write's request and its answer. */
let beforeAnswer: (() => Promise<void> | void) | null = null
/** Runs once, before the page is rendered the next time. */
let beforeRender: (() => void) | null = null
let stop = () => {}
const realFetch = globalThis.fetch
const realLocation = window.location

const hash = () => `h${revision}`
/** Somebody else writes the file. */
function change(edit: (sections: Section[]) => void): void {
	edit(file)
	revision++
}

const changeFirst = (values: Partial<Section>) => change(sections => void Object.assign(sections[0]!, values))

const isMissing = ({ type }: Section) => type === 'retired'

function renderBody(): string {
	const sections = file.map((section, at) =>
		`<div data-nua-item="${LIST}.${at}" data-nua-section="${section.type}"${isMissing(section) ? ' data-nua-section-missing="true"' : ''}`
		+ `${section.hidden ? ' data-nua-section-hidden="true"' : ''}${section.hidden || isMissing(section) ? ' hidden' : ''}>`
		+ `<p class="${section.background ?? ''}" data-cms-id="cms-${at}" data-nua-field="${LIST}.${at}.title">${section.title}</p></div>`
	)
	return `<main data-nua-sections data-nua-list="${LIST}">${sections.join('')}</main>`
}

function manifest(): CmsManifest {
	const entries: CmsManifest['entries'] = {}
	file.forEach(({ title }, at) => {
		const id = `cms-${at}`
		const fieldPath = `sections.${at}.title`
		const source = { sourcePath: 'src/content/composed.yaml', sourceLine: at + 1 }
		entries[id] = { id, tag: 'p', text: title, ...source, fieldAddress: `${ENTRY}${fieldPath}`, fieldPath }
	})
	const texts = ['title', 'background'].map(name => ({ name, type: 'text' as const, required: false }))
	const columns = { name: 'columns', type: 'number' as const, required: true, requiredDeclared: true }
	const fields = [...texts, { name: 'page', type: 'url' as const, required: false }, columns]
	const sections = ['hero', 'cards'].map(type => ({ type, fields }))
	const composed = { name: 'composed', fields: [{ name: 'sections', type: 'array' as const, required: true, sections }] }
	return { entries, components: {}, componentDefinitions: {}, collectionDefinitions: { composed } } as unknown as CmsManifest
}

/** The field routes, for what the tests use of them. */
function write(route: string, body: { address: string; index?: number; value?: unknown }): void {
	const [, at, name] = body.address.slice(ENTRY.length).split('.')
	const index = Number(at)
	if (route === 'move-item') file.splice(body.index!, 0, ...file.splice(index, 1))
	else if (route === 'remove-item') file.splice(index, 1)
	else if (route === 'add-item') file.splice(body.index!, 0, body.value as Section)
	else if (at === undefined) file = body.value as Section[]
	else if (name === undefined) file[index] = body.value as Section
	else if (name === 'hidden' && body.value === false) delete file[index]!.hidden
	else Object.assign(file[index]!, { [name]: body.value })
}

async function respond(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
	const url = input instanceof Request ? input.url : input.toString()
	if (isOffline) throw new TypeError('Failed to fetch')
	if (init?.method === 'POST') {
		const { baseHash, ...body } = JSON.parse(String(init.body))
		await beforeAnswer?.()
		beforeAnswer = null
		if (baseHash !== hash()) return Response.json({ error: 'The file changed' }, { status: 409 })
		const route = url.split('/field/')[1]!
		const refusal = body.value?.page ? refusalOfAddresses([{ address: body.value.page, field: 'sections > page' }], () => []) : null
		if (refusal) return Response.json({ error: refusal }, { status: 400 })
		writes.push(route)
		write(route, body)
		revision++
		return Response.json({ success: true, sourceHash: hash() })
	}
	if (url.includes('/field?address=')) {
		const [, at] = decodeURIComponent(url.split('address=')[1]!).slice(ENTRY.length).split('.')
		return Response.json({ value: at === undefined ? file : file[Number(at)], sourceHash: hash() })
	}
	if (url.endsWith('.json') || url.includes('.json?')) return Response.json(manifest())
	beforeRender?.()
	beforeRender = null
	return new Response(`<html><head><title>Home</title></head><body>${renderBody()}</body></html>`, { headers: { 'Content-Type': 'text/html' } })
}

/** Load the page, as a browser does: what is kept is in the session's storage. */
async function open(): Promise<void> {
	stop()
	stopEditMode()
	signals.resetAllState()
	signals.toasts.value = []
	clearHistory()
	document.body.innerHTML = renderBody()
	await startEditMode(config)
	stop = watchSections(config.apiBase)
	await idle()
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const idle = () => sleep(20)

/** Wait for something the editor does in its own time. */
async function until(isTrue: () => boolean, ms = 4500): Promise<void> {
	for (const end = Date.now() + ms; !isTrue(); await sleep(10)) if (Date.now() > end) throw new Error('It did not happen')
}

const elements = () => [...document.querySelectorAll<HTMLElement>('[data-nua-section]')]
const titles = () => elements().map(el => el.textContent)
const inFile = () => file.map(({ title }) => title)
const section = (at: number) => readSection(signals.manifest.value, elements()[at]!)!
const toasts = () => signals.toasts.value.map(({ message }) => message)
const isShown = () => titles().join() === inFile().join()

function type(at: number, text: string): void {
	const el = elements()[at]!.querySelector('p')!
	el.focus()
	signals.setCurrentEditingId(el.getAttribute('data-cms-id'))
	el.textContent = text
	el.dispatchEvent(new Event('input', { bubbles: true }))
}

async function setUp(): Promise<void> {
	file = [{ type: 'hero', title: 'A', background: 'plain' }, { type: 'cards', title: 'B' }, { type: 'hero', title: 'C' }]
	revision = 1
	isOffline = false
	reloads = 0
	writes = []
	beforeAnswer = null
	beforeRender = null
	sessionStorage.clear()
	Object.defineProperty(window, 'location', {
		value: { pathname: '/', href: 'http://localhost/', reload: () => void reloads++ },
		writable: true,
		configurable: true,
	})
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
	await open()
}

async function tearDown(): Promise<void> {
	isOffline = false
	stop()
	stop = () => {}
	stopEditMode()
	await idle()
	globalThis.fetch = realFetch
	Object.defineProperty(window, 'location', { value: realLocation, writable: true, configurable: true })
	document.body.innerHTML = ''
	signals.toasts.value = []
}

beforeEach(setUp)
afterEach(tearDown)

// The editor goes on asking for the page after the last write. Left running, it would ask the server of another test
// file, and there reload the page or keep a save waiting. A save waits for it; a reported change ends it sooner.
afterAll(async () => {
	await setUp()
	window.dispatchEvent(new CustomEvent('nua:external-change', { cancelable: true }))
	await saveAllChanges(config)
	await tearDown()
}, 15000)

describe('an operation', () => {
	test('is written, undone and done again, each under the hash the one before it left', async () => {
		moveSection(section(0), 1)
		expect(titles()).toEqual(['B', 'A', 'C'])
		await until(() => writes.length === 1)
		performUndo()
		performRedo()
		await until(() => writes.length === 3)
		expect(inFile()).toEqual(['B', 'A', 'C'])
		await until(isShown)
		expect(toasts()).toEqual([])
		expect(reloads).toBe(0)
	})

	test('several in a row reach the file in order, and all can be taken back', async () => {
		moveSection(section(0), 1)
		removeSection(section(2))
		setSectionHidden(section(0), true)
		await until(() => writes.length === 3)
		expect(file.map(({ title, hidden }) => [title, hidden])).toEqual([['B', true], ['A', undefined]])
		for (let i = 0; i < 3; i++) performUndo()
		await until(() => writes.length === 6)
		expect(file).toEqual([{ type: 'hero', title: 'A', background: 'plain' }, { type: 'cards', title: 'B' }, { type: 'hero', title: 'C' }])
	})

	test('refused, puts the page back with all done after it, and says why', async () => {
		changeFirst({ title: 'Theirs' })
		moveSection(section(0), 1)
		setSectionHidden(section(2), true)
		await until(() => toasts().length > 0)
		expect(toasts()).toEqual(['The file changed'])
		expect(titles()).toEqual(['A', 'B', 'C'])
		expect(elements().some(el => el.hidden)).toBe(false)
		expect(canUndo.value).toBe(false)
		await until(isShown)
		expect(titles()).toEqual(['Theirs', 'B', 'C'])
		expect(writes).toEqual([])
		expect(reloads).toBe(0)
	})

	test('is never written under a hash newer than the page it was done on', async () => {
		// Somebody puts a section in front between the click and the write; the hash is then read anew.
		beforeAnswer = () => change(sections => sections.unshift({ type: 'hero', title: 'New' }))
		setSectionHidden(section(0), true)
		await until(() => toasts().length > 0)
		// Before the new page is shown the places are still the old ones.
		if (titles().length === 3) setSectionHidden(section(0), true)
		await until(isShown)
		expect(file.some(({ hidden }) => hidden)).toBe(false)
		setSectionHidden(section(1), true)
		await until(() => writes.length === 1)
		expect(file[1]).toMatchObject({ title: 'A', hidden: true })
	})

	test('after a change that landed between reading the hash and the render, the next one is refused, and then goes on', async () => {
		moveSection(section(0), 1)
		await until(() => writes.length === 1)
		await sleep(200)
		beforeRender = () => change(sections => sections.reverse())
		expect(window.dispatchEvent(new CustomEvent('nua:external-change', { cancelable: true }))).toBe(false)
		await until(() => titles()[0] === 'C')
		setSectionHidden(section(0), true)
		await until(() => toasts().length > 0)
		expect(file.some(({ hidden }) => hidden)).toBe(false)
		// The page is asked for again, now with the hash of what it shows.
		await sleep(1800)
		setSectionHidden(section(0), true)
		await until(() => writes.length === 2)
		expect(file[0]).toMatchObject({ title: 'C', hidden: true })
	})

	test('a settings form learns that its values were refused', async () => {
		expect(await changeSection(section(0), { values: { background: 'dark' }, without: [] })).toBe(true)
		expect(file[0]).toMatchObject({ title: 'A', background: 'dark' })
		await until(() => document.querySelector('p.dark') !== null)
		await sleep(50)
		changeFirst({ background: 'tint' })
		expect(await changeSection(section(0), { values: { background: 'plain' }, without: [] })).toBe(false)
		expect(file[0]!.background).toBe('tint')
	})

	test('a refused address is named, and stays in the settings form to be corrected', async () => {
		const host = document.body.appendChild(document.createElement('div'))
		const hero = section(0)
		const onSave = (changes: SectionChanges) => changeSection(hero, changes)
		await act(() => render(h(SectionSettings, { apiBase: config.apiBase, section: hero, onSave, onClose: () => {} }), host))
		await act(async () => {
			await idle()
		})
		const page = () => host.querySelector<HTMLInputElement>('input[placeholder^="https"]')!
		const save = () => [...host.querySelectorAll('button')].find(button => button.textContent!.trim() === STRINGS.section.save)!
		const submit = async (address: string) => {
			await act(() => {
				page().value = address
				page().dispatchEvent(new Event('input', { bubbles: true }))
			})
			await act(() => save().click())
		}

		await submit('javascript:alert(1)')
		await act(() => until(() => toasts().length > 0))
		expect(toasts()).toEqual([expect.stringContaining('This address can\'t be used: "javascript:alert(1)" in the field "sections > page"')])
		expect(file[0]!.page).toBeUndefined()
		expect(page().value).toBe('javascript:alert(1)')
		expect(save().disabled).toBe(false)

		await submit('/contact')
		await act(() => until(() => file[0]!.page === '/contact'))
		await act(() => render(null, host))
	})

	test('settings with a required number cleared are refused by its name', async () => {
		file[0]!.columns = 3
		await open()
		const host = document.body.appendChild(document.createElement('div'))
		const saved: SectionChanges[] = []
		const onSave = async (changes: SectionChanges) => saved.push(changes) > 0
		await act(() => render(h(SectionSettings, { apiBase: config.apiBase, section: section(0), onSave, onClose: () => {} }), host))
		await act(async () => {
			await idle()
		})
		await act(() => {
			const columns = host.querySelector<HTMLInputElement>('input[type="number"]')!
			columns.value = ''
			columns.dispatchEvent(new Event('input', { bubbles: true }))
		})
		await act(() => [...host.querySelectorAll('button')].find(button => button.textContent!.trim() === STRINGS.section.save)!.click())
		expect(saved).toEqual([])
		expect(toasts()).toEqual(['Field "Columns" is required'])
		await act(() => render(null, host))
	})

	test('hiding a section with no component is undone to what the file said', async () => {
		file = [{ type: 'retired', title: 'Old', hidden: true }, { type: 'hero', title: 'A' }]
		await open()
		expect(section(0).hidden).toBe(true)
		setSectionHidden(section(0), false)
		expect(elements()[0]!.hidden).toBe(true)
		await until(() => writes.length === 1)
		expect(file[0]!.hidden).toBeUndefined()
		performUndo()
		await until(() => writes.length === 2)
		expect(file[0]!.hidden).toBe(true)
		await until(() => !signals.isSaving.value)
		expect(section(0).hidden).toBe(true)
		expect(reloads).toBe(0)
	})
})

describe('undo and somebody else', () => {
	const setBackground = async (background: string) => {
		await changeSection(section(0), { values: { background }, without: [] })
		await until(() => document.querySelector(`p.${background}`) !== null)
		await sleep(50)
	}

	test('survives a reload of the page', async () => {
		await setBackground('dark')
		await open()
		expect(canUndo.value).toBe(true)
		performUndo()
		await until(() => file[0]!.background === 'plain')
	})

	test('is not offered after a reload when the file changed since', async () => {
		await setBackground('dark')
		changeFirst({ background: 'tint' })
		await open()
		expect(canUndo.value).toBe(false)
		performUndo()
		await idle()
		expect(file[0]!.background).toBe('tint')
	})

	test('refused, does not go through on the second try either', async () => {
		await setBackground('dark')
		changeFirst({ background: 'tint' })
		performUndo()
		await until(() => toasts().length > 0)
		performUndo()
		await until(() => document.querySelector('p.tint') !== null)
		performUndo()
		await sleep(100)
		expect(file[0]!.background).toBe('tint')
		expect(canUndo.value).toBe(false)
		expect(lastOperation.value).toBeNull()
	})

	test('goes on after a text saved here: that moves the hash too', async () => {
		await setBackground('dark')
		type(1, 'B, mine')
		expect((await saveAllChanges(config)).success).toBe(true)
		expect(file[1]!.title).toBe('B, mine')
		performUndo()
		await until(() => file[0]!.background === 'plain')
		expect(file[1]!.title).toBe('B, mine')
		expect(toasts()).toEqual([])
	})

	test('a save during an operation waits, and writes the text to the section it was typed in', async () => {
		type(0, 'A, mine')
		let release = () => {}
		beforeAnswer = () => new Promise(resolve => void (release = resolve))
		moveSection(section(0), 1)
		const save = saveAllChanges(config)
		await idle()
		expect(signals.isSaving.value).toBe(true)
		expect(writes).toEqual([])
		release()
		expect((await save).success).toBe(true)
		expect(writes).toEqual(['move-item', 'update'])
		expect(inFile()).toEqual(['B', 'A, mine', 'C'])
	})
})

describe('with nothing to take back', () => {
	test('undo and redo do nothing, and keep what the other can take', async () => {
		performUndo()
		performRedo()
		expect(toasts()).toEqual([])
		moveSection(section(0), 1)
		performRedo()
		expect(canUndo.value).toBe(true)
		performUndo()
		performUndo()
		expect(canRedo.value).toBe(true)
		expect(toasts()).toEqual([])
		await until(() => writes.length === 2)
	})

	test('a page without sections says nothing', async () => {
		stop()
		document.body.innerHTML = '<p>Text</p>'
		stop = watchSections(config.apiBase)
		performUndo()
		performRedo()
		expect(toasts()).toEqual([])
	})

	test('steps that do not fit the page are dropped with a word', async () => {
		moveSection(section(0), 1)
		await until(() => writes.length === 1)
		elements()[0]!.remove()
		performUndo()
		expect(toasts()).toEqual([STRINGS.section.nothingToUndo])
		expect(canUndo.value).toBe(false)
	})
})

test('while the server cannot be reached the page stays, and goes on once it is back', async () => {
	isOffline = true
	moveSection(section(0), 1)
	await until(() => toasts().length > 0)
	expect(titles()).toEqual(['A', 'B', 'C'])
	await sleep(200)
	expect(reloads).toBe(0)
	isOffline = false
	moveSection(section(0), 1)
	await until(() => writes.length === 1)
	expect(inFile()).toEqual(['B', 'A', 'C'])
	expect(reloads).toBe(0)
})
