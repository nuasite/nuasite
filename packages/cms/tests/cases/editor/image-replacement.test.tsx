/** @jsxImportSource preact */
/** An image is replaced the same way through a click on it and through the overlay shown over it: undo, redo and the stored edit included. */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { ImageOverlay } from '../../../src/editor/components/image-overlay'
import { startEditMode, stopEditMode, toggleShowOriginal } from '../../../src/editor/editor'
import { canRedo, canUndo, clearHistory, performRedo, performUndo } from '../../../src/editor/history'
import * as signals from '../../../src/editor/signals'
import { loadImageEditsFromStorage } from '../../../src/editor/storage'
import type { CmsConfig } from '../../../src/editor/types'

const config: CmsConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }
const realFetch = globalThis.fetch
const realElementsFromPoint = document.elementsFromPoint

/** Whether the image is read from an `image()` field of a collection entry. */
let isEntryImage: boolean

const root = () => document.getElementById('editor')!
const image = () => document.querySelector<HTMLImageElement>('[data-cms-id="cms-0"]')!
const shown = () => ['src', 'srcset', 'alt'].map(name => image().getAttribute(name))
const ORIGINAL = ['/old.jpg', '/old-2x.jpg 2x', 'Our garden in May']

/** Load the page anew: only the session storage is left of what was there. */
async function open([src, srcset, alt]: ReadonlyArray<string | null> = ORIGINAL): Promise<void> {
	stopEditMode()
	signals.resetAllState()
	clearHistory()
	document.body.innerHTML = `<img data-cms-id="cms-0" data-cms-img="true" src="${src}" srcset="${srcset}"><div id="editor"></div>`
	if (typeof alt === 'string') image().setAttribute('alt', alt)
	await startEditMode(config)
}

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

async function replace(way: keyof typeof WAYS, url: string): Promise<void> {
	await WAYS[way]()
	await act(() => {
		signals.mediaLibraryState.value.insertCallback!(url, 'From the library')
		signals.resetMediaLibraryState()
	})
}

const undo = () => act(() => performUndo())
const redo = () => act(() => performRedo())

beforeEach(() => {
	isEntryImage = false
	sessionStorage.clear()
	Object.defineProperty(window, 'location', { value: { pathname: '/', href: 'http://localhost/' }, writable: true })
	document.elementsFromPoint = () => []
	const respond = async (): Promise<Response> => {
		const entry = { id: 'cms-0', tag: 'img', text: '', sourcePath: 'src/pages/index.astro', sourceLine: 1, sourceSnippet: '<img>' }
		const owner = { collectionName: 'posts', collectionSlug: 'a', collectionFieldName: 'cover' }
		const fields = [{ name: 'cover', type: 'image', required: false, astroImage: true }]
		const posts = { name: 'posts', label: 'Posts', path: 'src/content/posts', entryCount: 1, fields, fileExtension: 'md' }
		return Response.json({
			entries: { 'cms-0': { ...entry, ...(isEntryImage && owner) } },
			components: {},
			componentDefinitions: {},
			collectionDefinitions: { posts },
		})
	}
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
})

afterEach(async () => {
	await act(() => {
		const editor = document.getElementById('editor')
		if (editor) render(null, editor)
		stopEditMode()
		signals.resetAllState()
		clearHistory()
	})
	globalThis.fetch = realFetch
	document.elementsFromPoint = realElementsFromPoint
	document.body.innerHTML = ''
})

for (const way of ['the image', 'the overlay'] as const) {
	describe(`through ${way}`, () => {
		test('each replacement is a step of undo and redo, with the alt as it was', async () => {
			await open()
			await replace(way, '/a.jpg')
			await replace(way, '/b.jpg')
			const states = [ORIGINAL, ['/a.jpg', null, 'Our garden in May'], ['/b.jpg', null, 'Our garden in May']]
			expect(shown()).toEqual(states[2]!)

			await undo()
			expect(shown()).toEqual(states[1]!)
			expect(signals.totalDirtyCount.value).toBe(1)
			await undo()
			expect(shown()).toEqual(states[0]!)
			expect([signals.totalDirtyCount.value, canUndo.value]).toEqual([0, false])

			await redo()
			expect(shown()).toEqual(states[1]!)
			await redo()
			expect(shown()).toEqual(states[2]!)
			expect([signals.totalDirtyCount.value, canRedo.value]).toEqual([1, false])
		})

		test.each([
			['an empty alt', ['/old.jpg', '/old-2x.jpg 2x', '']],
			['no alt', ['/old.jpg', '/old-2x.jpg 2x', null]],
			['a source relative to the page', ['./photo.jpg', './photo-2x.jpg 2x', 'Our garden in May']],
		])('undo and redo bring back an image with %s', async (_label, original) => {
			await open(original)
			await replace(way, '/a.jpg')
			await undo()
			expect(shown()).toEqual(original)
			expect(signals.totalDirtyCount.value).toBe(0)
			await redo()
			expect(shown()).toEqual(['/a.jpg', null, original[2]!])
			expect(signals.totalDirtyCount.value).toBe(1)
		})

		test('picking the original again is no change, also when redone', async () => {
			await open()
			await replace(way, '/a.jpg')
			await replace(way, '/old.jpg')
			for (const step of [() => {}, async () => void (await undo(), await redo())]) {
				await step()
				expect(shown()).toEqual(ORIGINAL)
				expect([signals.totalDirtyCount.value, loadImageEditsFromStorage()]).toEqual([0, {}])
			}
		})

		test('picking the image that is there already is no step', async () => {
			await open()
			await replace(way, '/old.jpg')
			expect([canUndo.value, shown()]).toEqual([false, ORIGINAL])
		})

		test('an unsaved replacement is there again after a reload, and the undo of a later one leaves it stored', async () => {
			await open()
			await replace(way, '/a.jpg')
			await open()
			expect(shown()).toEqual(['/a.jpg', null, 'Our garden in May'])

			await replace(way, '/b.jpg')
			await undo()
			expect(loadImageEditsFromStorage()['cms-0']?.newSrc).toBe('/a.jpg')
		})

		test('an image uploaded next to its entry, which the page cannot load, leaves the rendered one shown', async () => {
			isEntryImage = true
			await open()
			await WAYS[way]()
			expect(signals.mediaLibraryState.value.uploadContext).toEqual({ collection: 'posts', entry: 'a', field: 'cover' })
			await replace(way, './new.jpg')
			// Without the element: printing one in a failure takes minutes.
			const edit = () => {
				const change = signals.getPendingImageChange('cms-0')
				return { newSrc: change?.newSrc, isDirty: change?.isDirty }
			}
			expect(shown()).toEqual(ORIGINAL)
			expect(edit()).toEqual({ newSrc: './new.jpg', isDirty: true })

			await undo()
			expect(shown()).toEqual(ORIGINAL)
			expect(edit()).toEqual({ newSrc: '/old.jpg', isDirty: false })
			await redo()
			expect(shown()).toEqual(ORIGINAL)
			expect(edit()).toEqual({ newSrc: './new.jpg', isDirty: true })

			await act(() => toggleShowOriginal(config))
			await act(() => toggleShowOriginal(config))
			expect(shown()).toEqual(ORIGINAL)

			await open()
			expect(shown()).toEqual(ORIGINAL)
			expect(edit()).toEqual({ newSrc: './new.jpg', isDirty: true })

			// One from the library can be shown, and takes the place of the upload.
			await replace(way, '/a.jpg')
			expect(shown()).toEqual(['/a.jpg', null, 'Our garden in May'])
		})
	})
}
