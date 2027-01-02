/** @jsxImportSource preact */
/**
 * Replacing an image on the page keeps its alt, whatever the media library knows about the new one. A picked item goes
 * through the dialog, the save and the source writer, so what is checked is the source that comes out.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { ImageOverlay } from '../../../src/editor/components/image-overlay'
import { MediaLibrary } from '../../../src/editor/components/media-library'
import { saveAllChanges, startEditMode, stopEditMode } from '../../../src/editor/editor'
import { clearHistory, performRedo, performUndo } from '../../../src/editor/history'
import * as markdownApi from '../../../src/editor/markdown-api'
import * as signals from '../../../src/editor/signals'
import type { ChangePayload, CmsConfig } from '../../../src/editor/types'
import { applyImageChange } from '../../../src/handlers/source-writer'

const config: CmsConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }
const realFetch = globalThis.fetch
const realElementsFromPoint = document.elementsFromPoint

const ITEMS = [
	{ id: 'plain', url: '/uploads/IMG_2041.jpg', filename: 'IMG_2041.jpg', contentType: 'image/jpeg' },
	{ id: 'described', url: '/uploads/oak.jpg', filename: 'oak.jpg', annotation: 'An oak in the fog', contentType: 'image/jpeg' },
]

let source: string
let sent: ChangePayload[]

/** Show the page with an image, in edit mode. `altInSource` is how the source writes the alt the page shows. */
async function open(alt: string | null, altInSource = alt === null ? '' : ` alt="${alt}"`): Promise<void> {
	source = `<img src="/old.jpg"${altInSource} class="w-full" />`
	const shownAlt = alt === null ? '' : ` alt="${alt}"`
	document.body.innerHTML = `<img data-cms-id="cms-0" data-cms-img="true" src="/old.jpg"${shownAlt}><div id="editor"></div>`
	await startEditMode(config)
}

const root = () => document.getElementById('editor')!
const image = () => document.querySelector<HTMLImageElement>('[data-cms-id="cms-0"]')!
const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 10)))

/** The two ways to the dialog: the image itself, and the overlay shown over it. */
const WAYS = {
	'the image': () => act(() => image().click()),
	'the overlay': async () => {
		await act(() => render(<ImageOverlay visible rect={new DOMRect(0, 0, 100, 100)} element={image()} cmsId="cms-0" />, root()))
		await act(() => {
			const overlay = root().firstElementChild!.shadowRoot!.querySelector('.image-overlay')!
			overlay.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
		})
	},
}

async function pick(way: keyof typeof WAYS, url: string): Promise<void> {
	await WAYS[way]()
	await act(() => render(<MediaLibrary />, root()))
	await settle()
	await act(() => root().querySelector(`img[src="${url}"]`)!.closest('button')!.click())
	await act(() => render(null, root()))
}

beforeEach(() => {
	sent = []
	sessionStorage.clear()
	signals.resetAllState()
	clearHistory()
	Object.defineProperty(window, 'location', { value: { pathname: '/', href: 'http://localhost/' }, writable: true })
	document.elementsFromPoint = () => []
	const respond = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = String(input)
		if (url.includes('/media/list')) return Response.json({ items: ITEMS, hasMore: false })
		if (url.includes('/media/project-images')) return Response.json({ items: [] })
		if (url.includes('/update')) {
			const { changes }: { changes: ChangePayload[] } = JSON.parse(String(init?.body))
			sent.push(...changes)
			for (const change of changes) {
				const result = await applyImageChange(source, change)
				if (!result.success) return Response.json({ updated: 0, errors: [{ cmsId: change.cmsId, error: result.error }] })
				source = result.content
			}
			return Response.json({ updated: changes.length })
		}
		const entry = { id: 'cms-0', tag: 'img', text: '', sourcePath: 'src/pages/index.astro', sourceLine: 1, sourceSnippet: source }
		return Response.json({ entries: { 'cms-0': entry }, components: {}, componentDefinitions: {} })
	}
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
})

afterEach(async () => {
	await act(() => {
		const editor = document.getElementById('editor')
		if (editor) render(null, editor)
		stopEditMode()
		signals.resetAllState()
	})
	globalThis.fetch = realFetch
	document.elementsFromPoint = realElementsFromPoint
	document.body.innerHTML = ''
})

for (const way of ['the image', 'the overlay'] as const) {
	describe(`an image replaced through ${way}`, () => {
		for (const { id, url } of ITEMS) {
			test.each([
				['a written alt', 'Our garden in May', undefined],
				['an empty alt', '', undefined],
				['no alt', null, undefined],
				['an alt from an expression', 'Our garden in May', ' alt={`${place} in May`}'],
			])(`by a ${id} item keeps %s`, async (_label, alt, altInSource) => {
				await open(alt, altInSource)
				const before = source
				await pick(way, url)
				expect(image().getAttribute('src')).toBe(url)
				expect(image().getAttribute('alt')).toBe(alt)

				await act(() => saveAllChanges(config).then(() => {}))
				expect(source).toBe(before.replace('/old.jpg', url))
				expect(sent.map(change => change.imageChange)).toEqual([{ newSrc: url }])
				expect(signals.totalDirtyCount.value).toBe(0)
			})
		}
	})
}

test.each([['a written alt', 'Our garden in May'], ['no alt', null]])('undo and redo of a replacement leave %s', async (_label, alt) => {
	await open(alt)
	await pick('the image', '/uploads/oak.jpg')
	for (const [step, src] of [[performUndo, '/old.jpg'], [performRedo, '/uploads/oak.jpg']] as const) {
		await act(() => {
			step()
		})
		expect([image().getAttribute('src'), image().getAttribute('alt')]).toEqual([src, alt])
	}
})

test('an unsaved replacement stored with a file name as its alt comes back without it', async () => {
	await open('Our garden in May')
	await pick('the image', '/uploads/IMG_2041.jpg')
	const key = 'cms-pending-image-edits'
	const stored = Object.keys(sessionStorage).find(name => name.startsWith(key))!
	const edits = JSON.parse(sessionStorage.getItem(stored)!)
	edits['cms-0'].newAlt = 'IMG_2041.jpg'
	sessionStorage.setItem(stored, JSON.stringify(edits))
	stopEditMode()
	signals.resetAllState()

	await open('Our garden in May')
	expect([image().getAttribute('src'), image().getAttribute('alt')]).toEqual(['/uploads/IMG_2041.jpg', 'Our garden in May'])
	await act(() => saveAllChanges(config).then(() => {}))
	expect(source).toBe('<img src="/uploads/IMG_2041.jpg" alt="Our garden in May" class="w-full" />')
	expect(signals.totalDirtyCount.value).toBe(0)
})

test('the dialog passes the description of an item to who inserts it, and none for an item without one', async () => {
	await open('')
	const picked: string[][] = []
	for (const { url } of ITEMS) {
		signals.openMediaLibraryWithCallback((...args) => picked.push(args))
		await act(() => render(<MediaLibrary />, root()))
		await settle()
		await act(() => root().querySelector(`img[src="${url}"]`)!.closest('button')!.click())
	}
	expect(picked).toEqual([['/uploads/IMG_2041.jpg', ''], ['/uploads/oak.jpg', 'An oak in the fog']])
})

test('a library item of the site picked for an `image()` field is copied next to the entry, and nothing is picked when that fails', async () => {
	await open('')
	ITEMS.push({ id: 'remote', url: 'https://cdn.example/elm.jpg', filename: 'elm.jpg', contentType: 'image/jpeg' })
	const context = { collection: 'posts', entry: 'a', field: 'cover' }
	const upload = spyOn(markdownApi, 'uploadMedia')
	try {
		const picked: string[] = []
		for (const result of [{ success: true, url: './a-oak.jpg' }, { success: false, error: 'No space left' }]) {
			upload.mockResolvedValue(result)
			signals.openMediaLibraryWithCallback(url => picked.push(url), context)
			await act(() => render(<MediaLibrary />, root()))
			await settle()
			await act(() => root().querySelector('img[src="/uploads/oak.jpg"]')!.closest('button')!.click())
			await settle()
			expect(upload.mock.lastCall?.[1].name).toBe('oak.jpg')
			expect(upload.mock.lastCall?.[3]).toEqual({ context })
			expect(picked).toEqual(['./a-oak.jpg'])
		}
		expect(signals.mediaLibraryState.value.isOpen).toBe(true)

		// A dialog opened for another field while the copy is made is not closed, and the first field stays.
		const copied = Promise.withResolvers<{ success: boolean; url: string }>()
		upload.mockReturnValue(copied.promise)
		await act(() => root().querySelector('img[src="/uploads/oak.jpg"]')!.closest('button')!.click())
		signals.resetMediaLibraryState()
		signals.openMediaLibraryWithCallback(() => {})
		copied.resolve({ success: true, url: './a-oak-2.jpg' })
		await settle()
		expect(picked).toEqual(['./a-oak.jpg'])
		expect(signals.mediaLibraryState.value.isOpen).toBe(true)

		// Astro does not import an address on another host, and the browser may not read the file there.
		upload.mockClear()
		signals.openMediaLibraryWithCallback(url => picked.push(url), context)
		await settle()
		await act(() => root().querySelector('img[src="https://cdn.example/elm.jpg"]')!.closest('button')!.click())
		expect(picked).toEqual(['./a-oak.jpg', 'https://cdn.example/elm.jpg'])
		expect(upload).not.toHaveBeenCalled()
	} finally {
		ITEMS.pop()
		upload.mockRestore()
	}
})
