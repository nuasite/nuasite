import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { handleAttributeChange, handleColorChange, handlePageChange, saveAllChanges, startEditMode, stopEditMode } from '../../../src/editor/editor'
import { canUndo, clearHistory } from '../../../src/editor/history'
import { notePageShown } from '../../../src/editor/shown-page'
import * as signals from '../../../src/editor/signals'
import {
	loadColorEditsFromStorage,
	loadEditsFromStorage,
	loadImageEditsFromStorage,
	saveAttributeEditsToStorage,
	saveBgImageEditsToStorage,
} from '../../../src/editor/storage'
import { STRINGS } from '../../../src/editor/strings'
import type { ChangePayload, CmsConfig, ManifestEntry } from '../../../src/editor/types'

const config: CmsConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }

interface Page {
	path?: string
	html: string
	/** What the manifest says of each element besides its ID. */
	entries: Record<string, Partial<ManifestEntry>>
}

const realFetch = globalThis.fetch
const realLocation = Object.getOwnPropertyDescriptor(window, 'location')
let page: Page
let isManifestDown = false
let isSaveRefused = false
let beforeManifest: () => Promise<void> | void = () => {}
let beforeAnswer: () => Promise<void> | void = () => {}
let sent: ChangePayload[] = []
/** An element whose source the server finds only when asked for it. */
let locatable = 'none'

/** Put a page in the document, as a full load or a client router does. */
function show(next: Page): void {
	page = next
	const pathname = next.path ?? '/'
	Object.defineProperty(window, 'location', { value: { pathname, href: `http://localhost${pathname}` }, configurable: true, writable: true })
	document.body.innerHTML = next.html
}

/** Load the page anew: only the session storage is left of what was there. */
function reload(next: Page): void {
	stopEditMode()
	signals.resetAllState()
	clearHistory()
	show(next)
}

async function open(next: Page): Promise<void> {
	reload(next)
	await startEditMode(config)
}

function el(id: string): HTMLElement {
	const found = document.querySelector(`[data-cms-id="${id}"]`)
	if (!(found instanceof HTMLElement)) throw new Error(`No element ${id}`)
	return found
}

function type(id: string, html: string): void {
	signals.setCurrentEditingId(id)
	el(id).innerHTML = html
	el(id).dispatchEvent(new Event('input', { bubbles: true }))
}

const messages = () => signals.toasts.value.map(toast => toast.message)
const paragraphs = (...texts: string[]): Page => ({
	html: texts.map((text, i) => `<p data-cms-id="cms-${i}">${text}</p>`).join(''),
	entries: Object.fromEntries(texts.map((text, i) => [`cms-${i}`, { text }])),
})

beforeEach(() => {
	sessionStorage.clear()
	isManifestDown = false
	isSaveRefused = false
	beforeManifest = () => {}
	beforeAnswer = () => {}
	sent = []
	locatable = 'none'
	const respond = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = input instanceof Request ? input.url : input.toString()
		if (url.includes('/update')) {
			const { changes }: { changes: ChangePayload[] } = JSON.parse(String(init?.body))
			sent.push(...changes)
			await beforeAnswer()
			const errors = changes.map(({ cmsId }) => ({ cmsId, error: 'Refused' }))
			return Response.json(isSaveRefused ? { updated: 0, errors } : { updated: changes.length })
		}
		const shown = page
		await beforeManifest()
		if (isManifestDown || !url.includes('.json')) return new Response('Down', { status: 503 })
		const file = `src/pages${shown.path ?? '/index'}.astro`
		const entries = Object.entries(shown.entries).map((
			[id, entry],
		) => [id, { id, tag: 'p', text: '', sourcePath: file, sourceLine: 1, ...entry, ...(url.includes(`locate=${locatable}`) && { sourcePath: file }) }])
		return Response.json({ entries: Object.fromEntries(entries), components: {}, componentDefinitions: {} })
	}
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
})

afterEach(() => {
	stopEditMode()
	signals.resetAllState()
	clearHistory()
	globalThis.fetch = realFetch
	if (realLocation) Object.defineProperty(window, 'location', realLocation)
	sessionStorage.clear()
	document.body.innerHTML = ''
})

describe('an unsaved edit after the page was loaded again', () => {
	test('comes back where the element is as it was', async () => {
		await open(paragraphs('Welcome', 'More'))
		type('cms-0', 'Edited')
		await open(paragraphs('Welcome', 'More'))
		expect(el('cms-0').textContent).toBe('Edited')
		expect(signals.getPendingChange('cms-0')).toMatchObject({ isDirty: true, originalText: 'Welcome', newText: 'Edited' })
		expect(messages()).toEqual([])
	})

	test('is dropped, with a message, where the element is another, gone or from another file', async () => {
		const changed: Page[] = [
			paragraphs('About us', 'More'),
			paragraphs('More'),
			{ ...paragraphs('Welcome', 'More'), html: paragraphs('<strong>Welcome</strong>', 'More').html },
			{ html: '<h1 data-cms-id="cms-0">Welcome</h1>', entries: { 'cms-0': { tag: 'h1', text: 'Welcome' } } },
			{ ...paragraphs('Welcome', 'More'), entries: { 'cms-0': { text: 'Welcome', sourcePath: 'src/components/Hero.astro' } } },
		]
		for (const next of changed) {
			await open(paragraphs('Welcome', 'More'))
			type('cms-0', 'Edited')
			await open(next)
			expect(document.body.textContent).not.toContain('Edited')
			expect(signals.totalDirtyCount.value).toBe(0)
			expect(messages()).toEqual([STRINGS.editor.unsavedEditDropped])
			expect(signals.toasts.value[0]?.copyText).toBe('Edited')
			expect(loadEditsFromStorage()).toEqual({})
		}
	})

	test('follows its element when something was added above it, with what is inside', async () => {
		const linked = (id: number) => `See <a data-cms-id="cms-${id + 1}">this</a> now`
		const nested = (above: string[]): Page => {
			const id = above.length
			const top = paragraphs(...above)
			return {
				html: `${top.html}<p data-cms-id="cms-${id}">${linked(id)}</p>`,
				entries: { ...top.entries, [`cms-${id}`]: { text: `See {{cms:cms-${id + 1}}} now` }, [`cms-${id + 1}`]: { tag: 'a', text: 'this' } },
			}
		}
		await open(nested([]))
		type('cms-1', 'that')
		type('cms-0', 'Look at <a data-cms-id="cms-1">that</a> now')
		for (const above of [['One'], ['One', 'Two']]) {
			await open(nested(above))
			const [outer, inner] = [`cms-${above.length}`, `cms-${above.length + 1}`]
			expect(document.body.textContent).toBe(`${above.join('')}Look at that now`)
			const texts = [outer, inner].map(id => signals.getPendingChange(id)).map(change => [change?.isDirty, change?.originalText, change?.newText])
			expect(texts).toEqual([[true, `See {{cms:${inner}}} now`, `Look at {{cms:${inner}}} now`], [true, 'this', 'that']])
			expect(Object.keys(loadEditsFromStorage()).sort()).toEqual([outer, inner])
			expect(messages()).toEqual([])
		}
	})

	test('takes the ID of an element whose own edit is dropped', async () => {
		await open(paragraphs('Welcome', 'More'))
		type('cms-0', 'Welcome, edited')
		type('cms-1', 'More, edited')
		await open(paragraphs('New', 'Welcome'))
		expect(document.body.textContent).toBe('NewWelcome, edited')
		expect(Object.keys(loadEditsFromStorage())).toEqual(['cms-1'])
		expect(signals.toasts.value.map(toast => toast.copyText)).toEqual(['More, edited'])
	})

	test('is not put on another element with the same text', async () => {
		await open(paragraphs('Read more', 'Read more'))
		type('cms-1', 'Edited')
		await open(paragraphs('Read more', 'Read more', 'Read more'))
		expect(document.body.textContent).not.toContain('Edited')
		expect(messages()).toEqual([STRINGS.editor.unsavedEditDropped])
	})

	test('outlives a start of edit mode that did not finish', async () => {
		await open(paragraphs('Welcome'))
		type('cms-0', 'Edited')
		const kept = () => expect(signals.getPendingChange('cms-0')).toMatchObject({ isDirty: true, originalText: 'Welcome', newText: 'Edited' })

		reload(paragraphs('Welcome'))
		await Promise.all([startEditMode(config), startEditMode(config)])
		kept()

		reload(paragraphs('Welcome'))
		const stopped = startEditMode(config)
		stopEditMode()
		expect(el('cms-0').textContent).toBe('Welcome')
		await Promise.all([stopped, startEditMode(config)])
		kept()

		reload(paragraphs('Welcome'))
		isManifestDown = true
		await startEditMode(config)
		isManifestDown = false
		await startEditMode(config)
		kept()
		expect(messages()).toEqual([])
	})

	test('is dropped when only an attribute inside its element was changed', async () => {
		const opening = (time: string, added = '') => `Open from <time datetime="${time}"${added}>nine</time>`
		await open(paragraphs(opening('09:00')))
		type('cms-0', `${opening('09:00')} on`)
		await open(paragraphs(opening('09:00', ' data-astro-source-loc="4:1"')))
		expect(el('cms-0').textContent).toBe('Open from nine on')
		await open(paragraphs(opening('21:00')))
		expect(el('cms-0').innerHTML).toBe(opening('21:00'))
		expect(messages()).toEqual([STRINGS.editor.unsavedEditDropped])
	})

	test('comes back when an earlier text was refused, or saved with formatting', async () => {
		await open(paragraphs('Welcome'))
		type('cms-0', 'Refused')
		isSaveRefused = true
		await saveAllChanges(config)
		type('cms-0', 'Corrected')
		await open(paragraphs('Welcome'))
		expect(el('cms-0').textContent).toBe('Corrected')

		isSaveRefused = false
		type('cms-0', 'Very <strong>welcome</strong>')
		await saveAllChanges(config)
		type('cms-0', 'Very <strong>welcome</strong> here')
		await open(paragraphs('Very <strong>welcome</strong>'))
		expect(el('cms-0').textContent).toBe('Very welcome here')
		expect(messages()).toEqual([])
	})

	test.each([
		['/new.jpg', '/new.jpg', true],
		['./my photo.jpg', '/src/content/posts/my%20photo.jpg?origWidth=4', true],
		['./my photo.jpg', '/@image?href=%2F%40fs%2Fsite%2Fmy%2520photo.jpg%3ForigWidth%3D4&w=800', true],
		['./new.jpg', '/@image?href=%2F%40fs%2Fsite%2Ftheirs.jpg', false],
	])('of an image to %s is known to be written by %s: %p', async (newSrc, src, isWritten) => {
		const image = (shown: string): Page => ({
			html: `<img data-cms-id="cms-0" data-cms-img="true" src="${shown.replaceAll('&', '&amp;')}" alt="">`,
			entries: { 'cms-0': { tag: 'img', imageMetadata: { src: shown, alt: '' } } },
		})
		await open(image('/a.jpg'))
		el('cms-0').click()
		signals.mediaLibraryState.value.insertCallback!(newSrc, '')
		await open(image(src))
		expect([signals.totalDirtyCount.value, loadImageEditsFromStorage()]).toEqual([0, {}])
		expect(messages()).toEqual(isWritten ? [] : [STRINGS.editor.unsavedEditDropped])
	})

	test('is forgotten without a message when the save reloads the page before its answer', async () => {
		const image = (src: string): Page => ({
			html: `<img data-cms-id="cms-0" data-cms-img="true" src="${src}" alt=""><p data-cms-id="cms-1">${src === '/a.jpg' ? 'Welcome' : 'Edited'}</p>`,
			entries: { 'cms-0': { tag: 'img', imageMetadata: { src, alt: '' } }, 'cms-1': { text: 'Welcome' } },
		})
		await open(image('/a.jpg'))
		type('cms-1', 'Edited')
		const place = { key: 'IMG||/a.jpg||', nth: 0, count: 1 }
		sessionStorage.setItem(
			'cms-pending-image-edits:/',
			JSON.stringify({ 'cms-0': { originalSrc: '/a.jpg', newSrc: '/new.jpg', originalAlt: '', newAlt: '', originalSrcSet: '', place } }),
		)
		await open(image('/new.jpg'))
		expect(signals.totalDirtyCount.value).toBe(0)
		expect({ ...loadEditsFromStorage(), ...loadImageEditsFromStorage() }).toEqual({})
		expect(messages()).toEqual([])
	})

	test('is not taken for saved when another element with its content got the ID', async () => {
		await open(paragraphs('Welcome'))
		type('cms-0', 'Edited')
		await open(paragraphs('Edited', 'Welcome'))
		expect(signals.totalDirtyCount.value).toBe(0)
		expect(messages()).toEqual([STRINGS.editor.unsavedEditDropped])
	})

	test('is not put on a text that another edit wrote', async () => {
		const edit = async (first: string, second: string) => {
			await open(paragraphs('Dig', 'Sow'))
			type('cms-0', first)
			type('cms-1', second)
		}
		const shown = () => [...document.querySelectorAll('p')].map(p => p.textContent)
		// Both written, one text further or swapped: nothing is left to save.
		for (const [first, second] of [['Sow', 'Water'], ['Sow', 'Dig']] as const) {
			await edit(first, second)
			await open(paragraphs(first, second))
			expect(shown()).toEqual([first, second])
			expect(signals.totalDirtyCount.value).toBe(0)
			expect(loadEditsFromStorage()).toEqual({})
			expect(messages()).toEqual([])

			// With a text added above, an edit can even find its old text under its old ID.
			await edit(first, second)
			await open(paragraphs('New', first, second))
			expect(shown()).toEqual(['New', first, second])
			expect(signals.totalDirtyCount.value).toBe(0)
			expect(signals.toasts.value.map(toast => toast.copyText)).toEqual([`${first}\n\n${second}`])

			// Not written: both come back.
			await edit(first, second)
			await open(paragraphs('Dig', 'Sow'))
			expect(shown()).toEqual([first, second])
			expect(signals.totalDirtyCount.value).toBe(2)
			expect(messages()).toEqual([])
		}
	})

	test('of a colour stays off an element that got its text or address from another edit', async () => {
		interface Shown {
			text: string
			href?: string
			color?: string
		}
		const links = (...shown: Shown[]): Page => ({
			html: shown.map(({ text, href = '/x', color = 'text-red-500' }, i) => `<a data-cms-id="cms-${i}" href="${href}" class="${color}">${text}</a>`)
				.join(''),
			entries: Object.fromEntries(shown.map(({ text, href = '/x', color = 'text-red-500' }, i) => [`cms-${i}`, {
				tag: 'a',
				text,
				attributes: { href: { value: href } },
				colorClasses: { text: { value: color } },
			}])),
		})
		const colors = () => [...document.querySelectorAll('a')].map(link => link.className)
		const [red, blue] = ['text-red-500', 'text-blue-500']
		const paint = () => handleColorChange(config, 'cms-1', 'text', red, blue)
		const texts = async () => {
			await open(links({ text: 'Dig' }, { text: 'Sow' }))
			type('cms-0', 'Sow')
			type('cms-1', 'Water')
			paint()
		}
		const addresses = async () => {
			await open(links({ text: 'Read', href: '/a' }, { text: 'Read', href: '/b' }))
			handleAttributeChange(config, 'cms-0', 'href', '/b')
			handleAttributeChange(config, 'cms-1', 'href', '/c')
			paint()
		}
		const cases: Array<[edit: () => Promise<void>, first: Shown, second: Shown]> = [
			[texts, { text: 'Sow' }, { text: 'Water' }],
			[addresses, { text: 'Read', href: '/b' }, { text: 'Read', href: '/c' }],
		]
		for (const [edit, first, second] of cases) {
			// The colour was written along with the rest.
			await edit()
			await open(links(first, { ...second, color: blue }))
			expect(colors()).toEqual([red, blue])
			expect(signals.totalDirtyCount.value).toBe(0)
			expect(loadColorEditsFromStorage()).toEqual({})
			expect(messages()).toEqual([])

			// It was refused: it stays on its own element, also after another reload.
			await edit()
			for (let i = 0; i < 2; i++) {
				await open(links(first, second))
				expect(colors()).toEqual([red, blue])
				expect(signals.dirtyColorChanges.value.map(([id]) => id)).toEqual(['cms-1'])
				expect(messages()).toEqual([])
			}

			// Something was added above as well: which element is which is not certain.
			await edit()
			await open(links({ text: 'New' }, first, second))
			expect(colors()).toEqual([red, red, red])
			expect(signals.totalDirtyCount.value).toBe(0)
			expect(messages()).toEqual([STRINGS.editor.unsavedEditDropped])
		}
	})

	test('of a background is not put on an element with another one', async () => {
		const box = (id: number, image: string) => `<div data-cms-id="cms-${id}" data-cms-bg-img="true" class="${image}"></div>`
		const page = (above: string, image: string): Page => {
			const id = above ? 1 : 0
			return {
				html: `${above && `<p data-cms-id="cms-0">${above}</p>`}${box(id, image)}`,
				entries: {
					...(above && { 'cms-0': { text: above } }),
					[`cms-${id}`]: { tag: 'div', backgroundImage: { bgImageClass: image, imageUrl: '/a.jpg' } },
				},
			}
		}
		const [garden, shed] = ["bg-[url('/garden.jpg')]", "bg-[url('/shed.jpg')]"]
		for (const [image, kept] of [[garden, true], [shed, false]] as const) {
			await open(page('', garden))
			const change = signals.getPendingBgImageChange('cms-0')
			signals.setPendingBgImageChange('cms-0', { ...change!, newBgSize: 'bg-cover', isDirty: true })
			saveBgImageEditsToStorage(signals.pendingBgImageChanges.value)
			await open(page('Above', image))
			expect(el('cms-1').classList.contains('bg-cover')).toBe(kept)
			expect(signals.totalDirtyCount.value).toBe(kept ? 1 : 0)
			expect(messages()).toEqual(kept ? [] : [STRINGS.editor.unsavedEditDropped])
		}
	})

	test('is dropped with a message where its element can not be edited any more, and what is inside stays', async () => {
		const linked = (entry: Partial<ManifestEntry>): Page => ({
			html: '<p data-cms-id="cms-0">See <a data-cms-id="cms-1">this</a> now</p>',
			entries: { 'cms-0': { text: 'See {{cms:cms-1}} now', ...entry }, 'cms-1': { tag: 'a', text: 'this' } },
		})
		for (const entry of [{ sourcePath: undefined }, { textResolved: false }]) {
			await open(linked({}))
			type('cms-1', 'that')
			type('cms-0', 'Look at <a data-cms-id="cms-1">that</a> now')
			await open(linked(entry))
			expect(el('cms-0').textContent).toBe('See that now')
			expect(signals.getPendingChange('cms-1')?.element).toBe(el('cms-1'))
			expect(Object.keys(loadEditsFromStorage())).toEqual(['cms-1'])
			expect(signals.toasts.value.map(toast => toast.copyText)).toEqual(['Look at that now'])
		}
	})

	test('stays stored when the manifest has nothing of the page', async () => {
		await open(paragraphs('Welcome'))
		type('cms-0', 'Edited')
		await open({ ...paragraphs('Welcome'), entries: {} })
		expect(el('cms-0').textContent).toBe('Welcome')
		expect(messages()).toEqual([])
		await open(paragraphs('Welcome'))
		expect(el('cms-0').textContent).toBe('Edited')
	})

	test('comes back where the source has to be looked up again', async () => {
		await open(paragraphs('Welcome'))
		type('cms-0', 'Edited')
		locatable = 'cms-0'
		const hidden = paragraphs('Welcome')
		hidden.entries['cms-0']!.sourcePath = undefined
		await open(hidden)
		expect(signals.getPendingChange('cms-0')).toMatchObject({ isDirty: true, newText: 'Edited' })
		expect(messages()).toEqual([])
	})

	test('comes back in a paragraph and in the link inside it', async () => {
		const nested: Page = {
			html: '<p data-cms-id="cms-0">See <a data-cms-id="cms-1">this</a> now</p>',
			entries: { 'cms-0': { text: 'See {{cms:cms-1}} now' }, 'cms-1': { tag: 'a', text: 'this' } },
		}
		await open(nested)
		type('cms-1', 'that')
		await open(nested)
		type('cms-0', 'Look at <a data-cms-id="cms-1">that</a> now')
		for (let i = 0; i < 2; i++) {
			await open(nested)
			expect(el('cms-0').textContent).toBe('Look at that now')
			expect(signals.getPendingChange('cms-0')?.originalText).toBe('See {{cms:cms-1}} now')
			expect(signals.getPendingChange('cms-1')).toMatchObject({ isDirty: true, originalText: 'this', newText: 'that' })
			expect(messages()).toEqual([])
			type('cms-1', 'that')
		}
	})

	test('of one kind is dropped without the others of the element', async () => {
		const colored = (color: string): Page => ({
			html: `<p data-cms-id="cms-0" class="${color}">Welcome</p>`,
			entries: { 'cms-0': { text: 'Welcome', colorClasses: { text: { value: color, sourcePath: 'src/pages/index.astro', sourceLine: 1 } } } },
		})
		await open(colored('text-red-500'))
		type('cms-0', 'Edited')
		handleColorChange(config, 'cms-0', 'text', 'text-red-500', 'text-blue-500')
		expect(Object.keys(loadColorEditsFromStorage())).toEqual(['cms-0'])
		await open(colored('text-green-500'))
		expect(el('cms-0').textContent).toBe('Edited')
		expect(el('cms-0').className).toBe('text-green-500')
		expect(loadColorEditsFromStorage()).toEqual({})
		expect(messages()).toEqual([STRINGS.editor.unsavedEditDropped])
	})
})

describe('an unsaved edit an editor before 0.73 left', () => {
	const KEY = 'cms-pending-edits'
	const edit = (originalText: string, newText: string, currentHTML = newText) => ({ originalText, newText, currentHTML, hasStyledContent: false })
	/** Store edits as that editor did: under a key without the page, and without the place each was made on. */
	const leave = (edits: Record<string, object>, key = KEY) => sessionStorage.setItem(key, JSON.stringify(edits))
	const isLeft = () => [...Array(sessionStorage.length)].some((_, i) => /^cms-pending-[a-z-]+$/.test(sessionStorage.key(i) ?? ''))
	const copied = () => signals.toasts.value.map(toast => toast.copyText)
	const close = () => signals.toasts.value.forEach(({ id }) => signals.removeToast(id))
	const { earlierEditsBack, earlierEditsLeft } = STRINGS.editor

	test('comes back on its element, is stored for the page and saved to its source', async () => {
		leave({ 'cms-1': edit('More', 'Edited') })
		await open(paragraphs('Welcome', 'More'))
		expect(el('cms-1').textContent).toBe('Edited')
		expect(messages()).toEqual([earlierEditsBack])
		expect(isLeft()).toBe(false)
		expect(loadEditsFromStorage()['cms-1']).toMatchObject({ originalText: 'More', newText: 'Edited' })

		await open(paragraphs('Welcome', 'More'))
		expect(el('cms-1').textContent).toBe('Edited')
		expect(messages()).toEqual([])
		await saveAllChanges(config)
		expect(sent.map(({ cmsId, originalValue, newValue }) => [cmsId, originalValue, newValue])).toEqual([['cms-1', 'More', 'Edited']])
	})

	test('is told of with its text where its element is not certain, and put on nothing', async () => {
		const pages: Page[] = [
			// Another page, a changed one, and one with the text elsewhere or more than once.
			paragraphs('About us', 'Team'),
			paragraphs('Welcome', 'New'),
			paragraphs('More', 'Welcome'),
			paragraphs('Welcome', 'More', 'More'),
			{ path: '/about', ...paragraphs('New', 'Welcome', 'More') },
		]
		for (const next of pages) {
			leave({ 'cms-1': edit('More', 'Edited') })
			await open(next)
			expect(document.body.innerHTML).not.toContain('Edited')
			expect(signals.totalDirtyCount.value).toBe(0)
			expect(messages()).toEqual([earlierEditsLeft])
			expect(copied()).toEqual(['Edited'])
			close()
		}
	})

	test('stays stored until the person closes the message, and still comes back on its own page', async () => {
		leave({ 'cms-1': edit('More', 'Edited') })
		await open({ path: '/about', ...paragraphs('About us', 'Team') })
		expect(copied()).toEqual(['Edited'])
		expect(isLeft()).toBe(true)
		// The same page again tells it once, not twice.
		stopEditMode()
		await startEditMode(config)
		expect(messages()).toEqual([earlierEditsLeft])

		const kept = sessionStorage.getItem(KEY)!
		stopEditMode()
		signals.resetAllState()
		sessionStorage.setItem(KEY, kept)
		show(paragraphs('Welcome', 'More'))
		await startEditMode(config)
		expect(el('cms-1').textContent).toBe('Edited')
		expect(isLeft()).toBe(false)

		leave({ 'cms-1': edit('Gone', 'Lost') })
		await open(paragraphs('Welcome', 'More'))
		expect(isLeft()).toBe(true)
		close()
		expect(isLeft()).toBe(false)
		await open(paragraphs('Welcome', 'More'))
		expect(messages()).toEqual([])
	})

	test('is not put back beside one made on something this page does not have', async () => {
		leave({ 'cms-0': edit('Welcome', 'Hello'), 'cms-1': edit('Prices', 'Our prices') })
		await open(paragraphs('Welcome', 'More'))
		expect(document.body.textContent).toBe('WelcomeMore')
		expect(copied()).toEqual(['Hello\n\nOur prices'])
	})

	test('is found by the place it had before a list was one element', async () => {
		// Numbered before: h1 0, the items 1 and 2, the link and its item 3 and 4, the last paragraph 5.
		const page: Page = {
			html: '<h1 data-cms-id="cms-1">Bakery</h1><ul data-cms-id="cms-0"><li>Bread</li><li>Rolls</li><li>All <a href="/x">cakes</a></li></ul>'
				+ '<p data-cms-id="cms-2">Open daily</p>',
			entries: { 'cms-0': { tag: 'ul', text: 'Bread', isList: true }, 'cms-1': { tag: 'h1', text: 'Bakery' }, 'cms-2': { text: 'Open daily' } },
		}
		leave({ 'cms-0': edit('Bakery', 'Our bakery'), 'cms-1': edit('Bread', 'Rye bread'), 'cms-5': edit('Open daily', 'Open always') })
		await open(page)
		expect(el('cms-1').textContent).toBe('Our bakery')
		expect(el('cms-2').textContent).toBe('Open always')
		expect(el('cms-0').textContent).toBe('BreadRollsAll cakes')
		expect(messages()).toEqual([earlierEditsBack, earlierEditsLeft])
		expect(copied()).toEqual([undefined, 'Rye bread'])
	})

	test('is found where each outermost element of a component had a number', async () => {
		const page: Page = {
			html: '<div data-cms-component-id="cms-0"></div><div data-cms-component-id="cms-0"></div><p data-cms-id="cms-1">Welcome</p>',
			entries: { 'cms-1': { text: 'Welcome' } },
		}
		leave({ 'cms-2': edit('Welcome', 'Edited') })
		await open(page)
		expect(el('cms-1').textContent).toBe('Edited')
	})

	test('comes back with the link inside it', async () => {
		const nested: Page = {
			html: '<ul data-cms-id="cms-0"><li>One</li><li>Two</li></ul><p data-cms-id="cms-1">See <a data-cms-id="cms-2">this</a> now</p>',
			entries: {
				'cms-0': { tag: 'ul', text: 'One', isList: true },
				'cms-1': { text: 'See {{cms:cms-2}} now' },
				'cms-2': { tag: 'a', text: 'this' },
			},
		}
		leave({
			'cms-2': edit('See {{cms:cms-3}} now', 'Look at {{cms:cms-3}} now', 'Look at <a data-cms-id="cms-3">that</a> now'),
			'cms-3': edit('this', 'that'),
		})
		await open(nested)
		expect(el('cms-1').textContent).toBe('Look at that now')
		expect(signals.getPendingChange('cms-1')).toMatchObject({ originalText: 'See {{cms:cms-2}} now', newText: 'Look at {{cms:cms-2}} now' })
		expect(signals.getPendingChange('cms-2')).toMatchObject({ isDirty: true, originalText: 'this', newText: 'that' })
		expect(messages()).toEqual([earlierEditsBack])
	})

	test('that the page shows already is forgotten without a message', async () => {
		leave({ 'cms-1': edit('More', 'Edited') })
		await open(paragraphs('Welcome', 'Edited'))
		expect(messages()).toEqual([])
		expect(signals.totalDirtyCount.value).toBe(0)
		expect(isLeft()).toBe(false)
	})

	test('gives way to an edit made on the element since', async () => {
		await open(paragraphs('Welcome', 'More'))
		type('cms-1', 'Newer')
		leave({ 'cms-1': edit('More', 'Older') })
		await open(paragraphs('Welcome', 'More'))
		expect(el('cms-1').textContent).toBe('Newer')
		expect(copied()).toEqual(['Older'])
	})

	test('of an image comes back only where the image is the same one', async () => {
		const image = (...sources: string[]): Page => ({
			html: sources.map((src, i) => `<img data-cms-id="cms-${i}" data-cms-img="true" src="${src}" alt="">`).join(''),
			entries: Object.fromEntries(sources.map((src, i) => [`cms-${i}`, { tag: 'img', imageMetadata: { src, alt: '' } }])),
		})
		const change = { originalSrc: '/a.jpg', newSrc: '/new.jpg', originalAlt: '', newAlt: 'Bread', originalSrcSet: '' }
		leave({ 'cms-0': change }, 'cms-pending-image-edits')
		await open(image('/a.jpg', '/b.jpg'))
		expect(el('cms-0').getAttribute('src')).toBe('/new.jpg')
		expect(messages()).toEqual([earlierEditsBack])
		sessionStorage.clear()

		leave({ 'cms-0': change }, 'cms-pending-image-edits')
		await open(image('/a.jpg', '/a.jpg'))
		expect(el('cms-0').getAttribute('src')).toBe('/a.jpg')
		expect(copied()).toEqual(['/new.jpg\nBread'])
	})

	test('of a colour comes back with a text of its element, and alone is told of', async () => {
		const colored: Page = {
			html: '<p data-cms-id="cms-0" class="text-red-500">Welcome</p>',
			entries: { 'cms-0': { text: 'Welcome', colorClasses: { text: { value: 'text-red-500' } } } },
		}
		const change = { originalClasses: { text: { value: 'text-red-500' } }, newClasses: { text: { value: 'text-blue-500' } } }
		leave({ 'cms-0': change }, 'cms-pending-color-edits')
		await open(colored)
		expect(el('cms-0').className).toBe('text-red-500')
		expect(copied()).toEqual(['text: text-blue-500'])
		close()

		leave({ 'cms-0': change }, 'cms-pending-color-edits')
		leave({ 'cms-0': edit('Welcome', 'Edited') })
		await open(colored)
		expect(el('cms-0').className).toBe('text-blue-500')
		expect(el('cms-0').textContent).toBe('Edited')
		expect(messages()).toEqual([earlierEditsBack])
	})

	test('stays as it was while the manifest can not be loaded or has nothing of the page', async () => {
		leave({ 'cms-0': edit('Welcome', 'Edited') })
		isManifestDown = true
		await open(paragraphs('Welcome'))
		isManifestDown = false
		await open({ ...paragraphs('Welcome'), entries: {} })
		expect(messages()).toEqual([])
		expect(el('cms-0').textContent).toBe('Welcome')
		expect(isLeft()).toBe(true)
		await open(paragraphs('Welcome'))
		expect(el('cms-0').textContent).toBe('Edited')
	})

	test('is told of where its element can not be edited any more', async () => {
		leave({ 'cms-0': edit('Welcome', 'Edited') })
		await open({ ...paragraphs('Welcome'), entries: { 'cms-0': { text: 'Welcome', textResolved: false } } })
		expect(el('cms-0').textContent).toBe('Welcome')
		expect(messages()).toEqual([earlierEditsLeft])
		expect(copied()).toEqual(['Edited'])
		expect(isLeft()).toBe(true)

		// Closed by nobody before a reload, it is still there for the page that can take it.
		const kept = sessionStorage.getItem(KEY)!
		reload(paragraphs('Welcome'))
		sessionStorage.setItem(KEY, kept)
		await startEditMode(config)
		expect(el('cms-0').textContent).toBe('Edited')
		expect(isLeft()).toBe(false)
	})

	test('of an address the manifest does not have is told of, and stays stored until the message is closed', async () => {
		const linked: Page = { html: '<a data-cms-id="cms-0" href="/a">More</a>', entries: { 'cms-0': { tag: 'a', text: 'More' } } }
		leave({ 'cms-0': edit('More', 'Edited') })
		leave({ 'cms-0': { originalAttributes: { href: { value: '/a' } }, newAttributes: { href: { value: '/b' } } } }, 'cms-pending-attribute-edits')
		await open(linked)
		expect(el('cms-0').textContent).toBe('Edited')
		expect(messages()).toEqual([earlierEditsBack, earlierEditsLeft])
		expect(copied()).toEqual([undefined, 'href: /b'])
		expect(sessionStorage.getItem(KEY)).toBeNull()
		expect(sessionStorage.getItem('cms-pending-attribute-edits')).toContain('/b')
		close()
		expect(isLeft()).toBe(false)
	})

	test('that removes something is told of as well, and not forgotten on another page', async () => {
		const removals: Array<[string, object, string]> = [
			[KEY, edit('More', ''), 'Removed: More'],
			['cms-pending-attribute-edits', { originalAttributes: { rel: { value: 'me' } }, newAttributes: { rel: { value: '' } } }, 'Removed: rel: me'],
			['cms-pending-color-edits', { originalClasses: { bg: { value: 'bg-red-500' } }, newClasses: { bg: { value: '' } } }, 'Removed: bg: bg-red-500'],
		]
		for (const [key, change, text] of removals) {
			leave({ 'cms-1': change }, key)
			await open(paragraphs('About us', 'Team'))
			expect(copied()).toEqual([text])
			expect(isLeft()).toBe(true)
			close()
			expect(isLeft()).toBe(false)
		}

		leave({ 'cms-1': edit('More', '') })
		await open(paragraphs('Welcome', 'More'))
		expect(el('cms-1').textContent).toBe('')
		expect(messages()).toEqual([earlierEditsBack])
	})

	test('is not taken for saved on another page, or by an image', async () => {
		leave({ 'cms-0': edit('More', 'Team'), 'cms-1': edit('Prices', 'Our prices') })
		await open(paragraphs('Team', 'Contact'))
		expect(copied()).toEqual(['Team\n\nOur prices'])
		close()

		leave({ 'cms-0': edit('More', '') })
		await open({ html: '<img data-cms-id="cms-0" data-cms-img="true" src="/a.jpg" alt="">', entries: { 'cms-0': { tag: 'img' } } })
		expect(copied()).toEqual(['Removed: More'])
	})

	test('is not put back where another one was made on a part of a text, or on another address or class', async () => {
		leave({ 'cms-0': edit('Welcome', 'Hello'), 'cms-1': edit('Contact', 'Write to us') })
		await open(paragraphs('Welcome', 'Contacts'))
		expect(el('cms-0').textContent).toBe('Welcome')
		expect(copied()).toEqual(['Hello\n\nWrite to us'])
		close()
		sessionStorage.clear()

		const link: Page = {
			html: '<a data-cms-id="cms-0" href="/other" class="text-red-500">Read more</a><a data-cms-id="cms-1" href="/a">Home</a>',
			entries: {
				'cms-0': { tag: 'a', text: 'Read more', attributes: { href: { value: '/other' } }, colorClasses: { text: { value: 'text-red-500' } } },
				'cms-1': { tag: 'a', text: 'Home', attributes: { href: { value: '/a' } } },
			},
		}
		leave({ 'cms-0': edit('Read more', 'Details') })
		leave({ 'cms-0': { originalAttributes: { href: { value: '/a' } }, newAttributes: { href: { value: '/b' } } } }, 'cms-pending-attribute-edits')
		await open(link)
		expect(el('cms-0').textContent).toBe('Read more')
		expect(copied()).toEqual(['Details\n\nhref: /b'])
		close()

		leave({ 'cms-0': edit('Read more', 'Details') })
		const recolored = { originalClasses: { text: { value: 'text-green-500' } }, newClasses: { text: { value: 'text-blue-500' } } }
		leave({ 'cms-0': recolored }, 'cms-pending-color-edits')
		await open(link)
		expect(el('cms-0').textContent).toBe('Read more')
		expect(copied()).toEqual(['Details\n\ntext: text-blue-500'])
	})

	test('stays under its earlier key when it can not be stored for the page', async () => {
		leave({ 'cms-1': edit('More', 'Edited') })
		const real = globalThis.sessionStorage
		const full = {
			getItem: (key: string) => real.getItem(key),
			removeItem: (key: string) => real.removeItem(key),
			setItem: (key: string, value: string) => {
				if (key.startsWith(`${KEY}:`)) throw new Error('Quota exceeded')
				real.setItem(key, value)
			},
		}
		Object.defineProperty(globalThis, 'sessionStorage', { value: full, configurable: true, writable: true })
		try {
			await open(paragraphs('Welcome', 'More'))
		} finally {
			Object.defineProperty(globalThis, 'sessionStorage', { value: real, configurable: true, writable: true })
		}
		expect(el('cms-1').textContent).toBe('Edited')
		expect(isLeft()).toBe(true)

		await open(paragraphs('Welcome', 'More'))
		expect(el('cms-1').textContent).toBe('Edited')
		expect(isLeft()).toBe(false)
	})

	test('that is damaged does not stop the others', async () => {
		sessionStorage.setItem(KEY, JSON.stringify({ 'cms-0': null, 'cms-1': edit('More', 'Edited'), 'cms-2': { originalText: 'x' } }))
		leave({ 'cms-1': { originalClasses: { text: null }, newClasses: {} } }, 'cms-pending-color-edits')
		await open(paragraphs('Welcome', 'More'))
		expect(el('cms-1').textContent).toBe('Edited')
	})

	test('that is damaged is shown with what is left of it, and stays stored until the message is closed', async () => {
		const damaged: Array<[string, string]> = [
			['{"cms-0":{"originalText":"Welc', '{"cms-0":{"originalText":"Welc'],
			['"Hello"', 'Hello'],
			[JSON.stringify({ 'cms-0': { newText: 'Hello' }, 'cms-1': { currentHTML: '<b>Edited</b>' }, 'cms-2': null }), 'Hello\n\nEdited'],
			[JSON.stringify({ 'cms-0': { other: 1 } }), '{"other":1}'],
		]
		for (const [stored, text] of damaged) {
			let kept = stored
			// The second time as after a reload that took the message away unread.
			for (let i = 0; i < 2; i++) {
				reload(paragraphs('Welcome', 'More'))
				sessionStorage.setItem(KEY, kept)
				await startEditMode(config)
				expect(document.body.textContent).toBe('WelcomeMore')
				expect(messages()).toEqual([earlierEditsLeft])
				expect(copied()).toEqual([text])
				kept = sessionStorage.getItem(KEY)!
			}
			close()
			expect(isLeft()).toBe(false)
		}
	})

	test('that is damaged is shown beside one that comes back', async () => {
		leave({ 'cms-0': { newText: 'Hello' }, 'cms-1': edit('More', 'Edited') })
		await open(paragraphs('Welcome', 'More'))
		expect(el('cms-1').textContent).toBe('Edited')
		expect(messages()).toEqual([earlierEditsBack, earlierEditsLeft])
		expect(copied()).toEqual([undefined, 'Hello'])
		expect(sessionStorage.getItem(KEY)).toBe(JSON.stringify({ 'cms-0': { newText: 'Hello' } }))
	})

	test('of any other kind that is damaged is shown as it is, and not put on the page beside a text of its element', async () => {
		const background = {
			originalBgImageClass: "bg-[url('/a.jpg')]",
			newBgImageClass: "bg-[url('/b.jpg')]",
			originalBgSize: '',
			newBgSize: '',
			originalBgPosition: '',
			newBgPosition: '',
			originalBgRepeat: '',
			newBgRepeat: '',
		}
		const { originalBgImageClass, ...withoutOriginal } = background
		const { newBgRepeat, ...withoutNew } = background
		const damaged: Array<[string, object]> = [
			['cms-pending-bg-image-edits', { other: 1 }],
			['cms-pending-bg-image-edits', { newBgImageClass: background.newBgImageClass }],
			['cms-pending-bg-image-edits', withoutOriginal],
			['cms-pending-bg-image-edits', withoutNew],
			['cms-pending-color-edits', { originalClasses: { text: {} }, newClasses: { text: {} } }],
			['cms-pending-color-edits', { originalClasses: { text: { value: 'text-red-500' } }, newClasses: { text: {} } }],
			['cms-pending-attribute-edits', { originalAttributes: { title: {} }, newAttributes: { title: {} } }],
			['cms-pending-attribute-edits', { originalAttributes: { title: { value: 'Old' } }, newAttributes: { title: { value: 1 } } }],
			['cms-pending-image-edits', { newSrc: '/new.jpg' }],
			['cms-pending-image-edits', { originalSrc: '/a.jpg', newSrc: '/new.jpg' }],
		]
		for (const [key, change] of damaged) {
			leave({ 'cms-0': edit('Welcome', 'Edited') })
			leave({ 'cms-0': change }, key)
			await open(paragraphs('Welcome', 'More'))
			expect(el('cms-0').outerHTML).not.toMatch(/bg-|text-|title=|src=/)
			expect(el('cms-0').textContent).toBe('Edited')
			expect(copied()).toEqual([undefined, JSON.stringify(change)])
			expect(sessionStorage.getItem(key)).toBe(JSON.stringify({ 'cms-0': change }))
			close()
			expect(isLeft()).toBe(false)
			sessionStorage.clear()
		}
	})

	test('of a background that is whole is told of with its classes', async () => {
		const [garden, shed] = ["bg-[url('/garden.jpg')]", "bg-[url('/shed.jpg')]"]
		const none = { originalBgSize: '', newBgSize: '', originalBgPosition: '', newBgPosition: '', originalBgRepeat: '', newBgRepeat: '' }
		leave({ 'cms-0': { originalBgImageClass: garden, newBgImageClass: shed, ...none } }, 'cms-pending-bg-image-edits')
		await open(paragraphs('Welcome', 'More'))
		expect(copied()).toEqual([shed])
	})

	test('that is damaged keeps the text as it was typed', async () => {
		const damaged: Array<[object, string]> = [
			[{ newText: 'Write to <name>  today<br>or call' }, 'Write to <name>  today\nor call'],
			[{ newText: 'Fish &amp; chips', hasStyledContent: false }, 'Fish &amp; chips'],
			[{ newText: 'Fish &amp; <b>chips</b><br>daily', hasStyledContent: true }, 'Fish & chips\ndaily'],
			[{ newText: 'Typed', currentHTML: 'Shown &lt;here&gt;' }, 'Shown <here>'],
		]
		for (const [change, text] of damaged) {
			leave({ 'cms-0': change })
			await open(paragraphs('Welcome', 'More'))
			expect(copied()).toEqual([text])
			close()
		}
	})

	test('is not told of when there is none', async () => {
		for (const stored of [null, '{}', 'null', '', '""', '{"cms-0":""}']) {
			if (stored !== null) sessionStorage.setItem(KEY, stored)
			await open(paragraphs('Welcome', 'More'))
			expect(document.body.textContent).toBe('WelcomeMore')
			expect(messages()).toEqual([])
			expect(signals.totalDirtyCount.value).toBe(0)
		}
	})
})

describe('where a save writes', () => {
	const lines = (...texts: string[]): Page => {
		const next = paragraphs(...texts)
		texts.forEach((text, i) => Object.assign(next.entries[`cms-${i}`]!, { sourceLine: i + 1, sourceSnippet: `<p>${text}</p>` }))
		return next
	}
	const places = () => sent.map(({ sourceLine, originalValue, newValue, origin }) => [sourceLine, originalValue, newValue, origin?.text])

	test('an element another one got the ID of while edit mode was off is not edited', async () => {
		await open(lines('Welcome', 'More'))
		type('cms-0', 'Edited')
		stopEditMode()
		// The dev server patches the page in place.
		page = lines('New', 'Welcome', 'More')
		document.body.innerHTML = page.html
		await startEditMode(config)
		expect(el('cms-0').textContent).toBe('New')
		await saveAllChanges(config)
		expect(places()).toEqual([[2, 'Welcome', 'Edited', 'Welcome']])
		expect(messages()).toEqual([])
	})

	test('stays with an edit around another element, or of any attribute, when edit mode is switched off and on', async () => {
		await open({
			html: '<p data-cms-id="cms-0">See <a data-cms-id="cms-1">this</a> now</p>',
			entries: { 'cms-0': { text: 'See {{cms:cms-1}} now' }, 'cms-1': { tag: 'a', text: 'this' } },
		})
		signals.setCurrentEditingId('cms-0')
		el('cms-0').firstChild!.textContent = 'Look at '
		el('cms-0').dispatchEvent(new Event('input', { bubbles: true }))
		type('cms-1', 'that')
		for (let i = 0; i < 2; i++) {
			stopEditMode()
			await startEditMode(config)
			const tracked = ['cms-0', 'cms-1'].map(id => signals.getPendingChange(id)).map(
				change => [i, change?.isDirty, change?.originalText, change?.newText],
			)
			expect(tracked).toEqual([[i, true, 'See {{cms:cms-1}} now', 'Look at {{cms:cms-1}} now'], [i, true, 'this', 'that']])
		}
		expect(messages()).toEqual([])
	})

	test('of a class or an attribute is its line and file of the current render, after a reload and after edit mode was off', async () => {
		const template = 'src/components/Card.astro'
		const render = (line: number): Page => {
			const at = (value: string) => ({ value, sourcePath: template, sourceLine: line, sourceSnippet: '<p>', sourceFileHash: `template ${line}` })
			return {
				html: '<p data-cms-id="cms-0" class="text-red-500" title="Old">Welcome</p>',
				entries: {
					'cms-0': { text: 'Welcome', sourceFileHash: 'texts', colorClasses: { text: at('text-red-500') }, attributes: { title: at('Old') } },
				},
			}
		}
		for (const again of ['reload', 'restart']) {
			sent = []
			await open(render(5))
			handleColorChange(config, 'cms-0', 'text', 'text-red-500', 'text-blue-500')
			const { title } = render(5).entries['cms-0']!.attributes!
			el('cms-0').setAttribute('title', 'New')
			signals.setPendingAttributeChange('cms-0', {
				element: el('cms-0'),
				cmsId: 'cms-0',
				originalAttributes: { title: title! },
				newAttributes: { title: { ...title!, value: 'New' } },
				isDirty: true,
			})
			saveAttributeEditsToStorage(signals.pendingAttributeChanges.value)
			if (again === 'reload') {
				await open(render(7))
			} else {
				stopEditMode()
				page = render(7)
				await startEditMode(config)
			}
			await saveAllChanges(config)
			expect(sent.map(change => [change.sourcePath, change.sourceLine, change.sourceFileHash])).toEqual([
				[template, 7, 'template 7'],
				[template, 7, 'template 7'],
			])
		}
	})

	test('of the first colour change is the current line when that moved while edit mode was off', async () => {
		const colored = (line: number): Page => ({
			html: '<p data-cms-id="cms-0" class="text-red-500">Welcome</p>',
			entries: {
				'cms-0': { text: 'Welcome', colorClasses: { text: { value: 'text-red-500', sourcePath: 'src/pages/index.astro', sourceLine: line } } },
			},
		})
		await open(colored(5))
		stopEditMode()
		page = colored(7)
		await startEditMode(config)
		expect(signals.totalDirtyCount.value).toBe(0)
		handleColorChange(config, 'cms-0', 'text', 'text-red-500', 'text-blue-500')
		await saveAllChanges(config)
		expect(sent.map(change => change.sourceLine)).toEqual([7])
	})

	test('an attribute the page does not show any more is forgotten', async () => {
		await open(lines('Welcome'))
		const change = (label: string) =>
			signals.setPendingAttributeChange('cms-0', {
				element: el('cms-0'),
				cmsId: 'cms-0',
				originalAttributes: { 'aria-label': { value: 'Old' } },
				newAttributes: { 'aria-label': { value: label } },
				isDirty: true,
			})
		el('cms-0').setAttribute('aria-label', 'New')
		change('New')
		stopEditMode()
		await startEditMode(config)
		expect(signals.getPendingAttributeChange('cms-0')).toBeDefined()
		stopEditMode()
		el('cms-0').setAttribute('aria-label', 'Old')
		await startEditMode(config)
		expect(signals.getPendingAttributeChange('cms-0')).toBeUndefined()
	})

	test('stays the rendered text when the source was changed before edit mode started again, or for the first time', async () => {
		await open(lines('Welcome'))
		type('cms-0', 'Edited')
		stopEditMode()
		page = { ...lines('Changed by someone'), html: page.html }
		await startEditMode(config)
		await saveAllChanges(config)
		expect(places()).toEqual([[1, 'Welcome', 'Edited', 'Welcome']])

		sent = []
		await open({ ...lines('Welcome'), entries: lines('Changed by someone').entries })
		type('cms-0', 'Edited')
		await saveAllChanges(config)
		expect(places()).toEqual([[1, 'Welcome', 'Edited', 'Welcome']])
	})

	test('comes from the render the edit began on, not from a manifest that came later', async () => {
		await open(lines('Welcome', 'More'))
		type('cms-1', 'Edited')
		page = lines('New', 'Welcome', 'More')
		await signals.loadManifest()
		await saveAllChanges(config)
		expect(places()).toEqual([[2, 'More', 'Edited', 'More']])
	})

	test('is not known where the manifest describes another element from the start', async () => {
		const shown = lines('Welcome', 'More')
		await open({ ...shown, entries: lines('New', 'Welcome', 'More').entries })
		expect(el('cms-1').contentEditable).not.toBe('true')
		expect(el('cms-1').hasAttribute('data-cms-locked')).toBe(true)
	})

	test('is the new line when the same text is saved twice without a page update', async () => {
		await open(lines('Welcome', 'More'))
		type('cms-1', 'Edited')
		page = lines('Welcome', 'Edited')
		page.entries['cms-1']!.sourceLine = 5
		await saveAllChanges(config)
		type('cms-1', 'Again')
		await saveAllChanges(config)
		expect(places()).toEqual([[2, 'More', 'Edited', 'More'], [5, 'Edited', 'Again', 'Edited']])
	})

	test('stays the old text when it was changed by someone else, and the refused edit stays', async () => {
		await open(lines('Welcome'))
		type('cms-0', 'Edited')
		isSaveRefused = true
		page = lines('Changed by someone')
		await saveAllChanges(config)
		await saveAllChanges(config)
		expect(places()).toEqual([[1, 'Welcome', 'Edited', 'Welcome'], [1, 'Welcome', 'Edited', 'Welcome']])
		expect(el('cms-0').textContent).toBe('Edited')
		expect(loadEditsFromStorage()['cms-0']?.newText).toBe('Edited')
	})
})

describe('an unsaved edit when a client router shows another page', () => {
	const about: Page = { path: '/about', ...paragraphs('About us') }
	const home = paragraphs('Welcome')
	const settle = () => new Promise<void>(resolve => setTimeout(resolve, 5))

	test('stays with its page, in edit mode and out of it', async () => {
		for (const isEditing of [true, false]) {
			await open(about)
			type('cms-0', 'Edited')
			if (!isEditing) stopEditMode()
			show(home)
			handlePageChange(config)
			await settle()
			expect(signals.isEditing.value).toBe(isEditing)
			expect(signals.totalDirtyCount.value).toBe(0)
			expect(canUndo.value).toBe(false)
			expect(el('cms-0').textContent).toBe('Welcome')
			await saveAllChanges(config)
			expect(sent).toEqual([])
			expect(loadEditsFromStorage()).toEqual({})

			show(about)
			handlePageChange(config)
			if (!isEditing) await startEditMode(config)
			await settle()
			expect(el('cms-0').textContent).toBe('Edited')
			expect(signals.manifest.value.entries['cms-0']!.sourcePath).toBe('src/pages/about.astro')
			await saveAllChanges(config)
			expect(sent.map(({ sourcePath, newValue }) => [sourcePath, newValue])).toEqual([['src/pages/about.astro', 'Edited']])
			sent = []
		}
	})

	test('stays with its page while Back has changed the location and the old page is still there', async () => {
		await open(home)
		type('cms-0', 'Hello')
		await open(about)
		notePageShown()
		Object.defineProperty(window, 'location', { value: { pathname: '/', href: 'http://localhost/' }, configurable: true, writable: true })
		type('cms-0', 'Edited')
		show(home)
		handlePageChange(config)
		await settle()
		expect(el('cms-0').textContent).toBe('Hello')
	})

	test('a manifest of the page left is not set by any of its loads', async () => {
		await open(about)
		beforeManifest = settle
		const late = signals.loadManifest()
		beforeManifest = () => {}
		show(home)
		handlePageChange(config)
		await late
		await settle()
		expect(signals.manifest.value.entries['cms-0']!.text).toBe('Welcome')
	})

	test('is not touched by a manifest or a save of the page left', async () => {
		await open(about)
		type('cms-0', 'Edited')
		beforeAnswer = () => {
			show(home)
			handlePageChange(config)
			return settle()
		}
		await saveAllChanges(config)
		await settle()
		type('cms-0', 'Hello')
		expect(signals.getPendingChange('cms-0')).toMatchObject({ isDirty: true, originalText: 'Welcome' })
		expect(loadEditsFromStorage()['cms-0']?.newText).toBe('Hello')

		// The old page's manifest arrives after the new one's.
		reload(about)
		beforeManifest = settle
		const late = startEditMode(config)
		beforeManifest = () => {}
		show(home)
		handlePageChange(config)
		await late
		await settle()
		expect(signals.manifest.value.entries['cms-0']!.text).toBe('Welcome')
		expect(el('cms-0').textContent).toBe('Hello')
	})
})
