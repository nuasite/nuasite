/** @jsxImportSource preact */
/**
 * Saves of one page again and again with no page load between them, as from the toolbar or the SEO editor outside
 * edit mode. The server is strict: it writes a change only where the source still has the snippet the change names,
 * and answers with the manifest of the render it made after the last save.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { SeoEditor } from '../../../src/editor/components/seo-editor'
import { discardAllChanges, handleAttributeChange, handleColorChange, saveAllChanges, startEditMode, stopEditMode } from '../../../src/editor/editor'
import { clearHistory } from '../../../src/editor/history'
import { handleHostFormMessage } from '../../../src/editor/host-forms'
import { notePageShown } from '../../../src/editor/shown-page'
import * as signals from '../../../src/editor/signals'
import type { ChangePayload, CmsConfig } from '../../../src/editor/types'
import type { CmsInboundMessage } from '../../../src/types'

const config: CmsConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }
const realFetch = globalThis.fetch

/** The values of the page's source; each is written on a line of its own. */
const START = {
	title: 'Garden 0',
	description: 'About 0',
	canonical: 'https://example.com/0',
	image: '/og-0.png',
	heading: 'Heading 0',
	item: 'Peas 0',
	src: '/photo-0.png',
	href: '/link-0',
	color: 'text-red-500',
}
type Name = keyof typeof START
let source: Record<Name, string>
/** The values of the last render. */
let rendered: Record<Name, string>
let refusals: string[]
/** Otherwise the new render comes a moment after the answer. */
let isRenderedAtOnce: boolean

/** The title and the description are written on one line, as the props of a layout can be. */
let isOneLine: boolean
/** The page each save names. */
let savedUrls: string[]
/** Runs when the manifest is asked for, before the answer. */
let onManifestLoad: (() => void) | undefined

const names = Object.keys(START) as Name[]
const line = (name: Name, values: Record<Name, string>) => {
	const shared: Name[] = isOneLine && (name === 'title' || name === 'description') ? ['title', 'description'] : [name]
	return shared.map(each => `<x-${each}>${values[each]}</x-${each}>`).join('')
}

function write(change: ChangePayload): string | undefined {
	const attribute = change.attributeChanges?.[0]
	const snippet = attribute?.sourceSnippet ?? change.styleChange?.sourceSnippet ?? change.sourceSnippet
	const places = names.filter(candidate => line(candidate, source) === snippet)
	const name = places.length > 1 ? places.find(place => source[place] === change.originalValue) : places[0]
	if (!name) return `No "${snippet}" in the source`
	source[name] = attribute?.newValue ?? change.styleChange?.newClass ?? change.imageChange?.newSrc ?? change.listItems?.join('\n') ?? change.newValue
	return undefined
}

function pageManifest() {
	const at = (name: Name) => ({ sourcePath: 'src/pages/index.astro', sourceLine: names.indexOf(name) + 1, sourceSnippet: line(name, rendered) })
	return {
		entries: {
			'cms-0': { id: 'cms-0', tag: 'h1', text: rendered.heading, ...at('heading') },
			'cms-1': { id: 'cms-1', tag: 'ul', text: rendered.item, isList: true, ...at('item') },
			'cms-2': { id: 'cms-2', tag: 'img', text: '', imageMetadata: { src: rendered.src }, ...at('src') },
			'cms-3': {
				id: 'cms-3',
				tag: 'a',
				text: 'Link',
				...at('href'),
				attributes: { href: { value: rendered.href, ...at('href') } },
				colorClasses: { text: { value: rendered.color, ...at('color') } },
			},
		},
		components: {},
		componentDefinitions: {},
		seo: {
			title: { id: 'seo-title', content: rendered.title, ...at('title') },
			description: { id: 'seo-description', content: rendered.description, ...at('description') },
			canonical: { id: 'seo-canonical', href: rendered.canonical, ...at('canonical') },
			openGraph: { image: { id: 'seo-image', content: rendered.image, ...at('image') } },
		},
	}
}

function pageHtml(): string {
	return `<h1 data-cms-id="cms-0">${rendered.heading}</h1><ul data-cms-id="cms-1"><li>${rendered.item}</li></ul>`
		+ `<img data-cms-id="cms-2" data-cms-img="true" src="${rendered.src}" alt="">`
		+ `<a data-cms-id="cms-3" class="${rendered.color}" href="${rendered.href}">Link</a><div id="editor"></div>`
}

beforeEach(async () => {
	source = { ...START }
	rendered = { ...START }
	refusals = []
	isRenderedAtOnce = false
	isOneLine = false
	savedUrls = []
	onManifestLoad = undefined
	sessionStorage.clear()
	Object.defineProperty(window, 'location', { value: { pathname: '/', href: 'http://localhost/' }, writable: true })
	const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input)
		if (url.includes('/update')) {
			const { changes, meta }: { changes: ChangePayload[]; meta: { url: string } } = JSON.parse(String(init?.body))
			savedUrls.push(meta.url)
			const errors = changes.flatMap(change => {
				const error = write(change)
				return error ? [{ cmsId: change.cmsId, error }] : []
			})
			refusals.push(...errors.map(({ error }) => error))
			if (isRenderedAtOnce) rendered = { ...source }
			else {
				setTimeout(() => {
					rendered = { ...source }
				}, 5)
			}
			return Response.json({ updated: changes.length - errors.length, ...(errors.length > 0 && { errors }) })
		}
		onManifestLoad?.()
		return Response.json(pageManifest())
	}
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
	signals.resetAllState()
	clearHistory()
	document.body.innerHTML = pageHtml()
	await signals.loadManifest()
})

afterEach(async () => {
	await act(() => {
		const root = document.getElementById('editor')
		if (root) render(null, root)
		stopEditMode()
		signals.resetAllState()
	})
	globalThis.fetch = realFetch
	document.body.innerHTML = ''
})

const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 20)))
const el = (id: string) => document.querySelector<HTMLElement>(`[data-cms-id="${id}"]`)!

describe('SEO values', () => {
	const fields: Array<[Name, (n: number) => string]> = [
		['title', n => `Garden ${n}`],
		['description', n => `About ${n}`],
		['canonical', n => `https://example.com/${n}`],
		['image', n => `/og-${n}.png`],
	]
	const root = () => document.getElementById('editor')!
	const openForm = () =>
		act(() => {
			signals.openSeoEditor()
			render(<SeoEditor />, root())
		})
	const typeOver = (shown: string, value: string) =>
		act(() => {
			// An image is picked, not typed.
			if (root().querySelector(`img[src="${shown}"]`)) {
				;[...root().querySelectorAll('button')].find(({ textContent }) => /from library/i.test(textContent ?? ''))!.click()
				signals.mediaLibraryState.value.insertCallback!(value, '')
				signals.resetMediaLibraryState()
				return
			}
			const field = [...root().querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].find(input => input.value === shown)
			if (!field) throw new Error(`No field shows "${shown}"`)
			field.value = value
			field.dispatchEvent(new Event('input', { bubbles: true }))
		})
	const saveForm = () => act(() => [...root().querySelectorAll('button')].find(button => button.textContent === 'Save Changes')!.click())

	for (const savedWith of ['the toolbar', 'the SEO editor', 'both in turn'] as const) {
		for (const [name, valueOf] of fields) {
			test(`the ${name} is changed and saved three times with ${savedWith}`, async () => {
				for (const n of [1, 2, 3]) {
					await openForm()
					await typeOver(valueOf(n - 1), valueOf(n))
					const isToolbar = savedWith === 'the toolbar' || (savedWith === 'both in turn' && n % 2 === 1)
					if (isToolbar) await act(() => saveAllChanges(config).then(() => {}))
					else await saveForm()
					await settle()
					expect(refusals).toEqual([])
					expect(source[name]).toBe(valueOf(n))
					expect(signals.totalDirtyCount.value).toBe(0)
				}
				expect(source).toEqual({ ...START, [name]: valueOf(3) })
			})
		}
	}

	test('after a save, discarding a later change shows the saved value, and the next save goes through', async () => {
		await openForm()
		await typeOver('Garden 0', 'Garden 1')
		await act(() => saveAllChanges(config).then(() => {}))
		await openForm()
		await typeOver('Garden 1', 'Garden 2')
		await act(() => discardAllChanges())
		expect(signals.totalDirtyCount.value).toBe(0)
		await settle()
		await openForm()
		await typeOver('Garden 1', 'Garden 3')
		await saveForm()
		await settle()
		expect(source.title).toBe('Garden 3')
	})

	test('a host with its own SEO form saves again and again', async () => {
		for (const n of [1, 2, 3]) {
			const changes = [{ id: 'seo-title', value: `Garden ${n}` }]
			const message = { type: 'cms-set-seo', pathname: '/', changes } as CmsInboundMessage
			expect(await handleHostFormMessage(message)).toMatchObject({ success: true, updated: 1 })
			await settle()
			expect(source.title).toBe(`Garden ${n}`)
		}
	})

	test('a change is not written into the page opened while its place is looked up', async () => {
		signals.setManifest({ ...signals.manifest.value, seo: {} } as typeof signals.manifest.value)
		const change = { id: 'seo-title', originalValue: 'Garden 0', newValue: 'Garden 1', isDirty: true }
		const placed = signals.placeSeoChanges([change])
		notePageShown()
		const other = pageManifest()
		const title = { ...other.seo.title, sourcePath: 'src/pages/other.astro' }
		signals.setManifest({ ...signals.manifest.value, seo: { ...other.seo, title } } as typeof signals.manifest.value)
		expect(await placed).toMatchObject([{ cmsId: 'seo-title', sourcePath: 'src/pages/index.astro' }])
	})

	test('a value someone else changed meanwhile is not overwritten', async () => {
		await openForm()
		await typeOver('Garden 0', 'Garden 1')
		await act(() => saveAllChanges(config).then(() => {}))
		await settle()
		await openForm()
		await typeOver('Garden 1', 'Garden 2')
		source.title = 'Theirs'
		rendered = { ...source }
		await saveForm()
		await settle()
		expect(source.title).toBe('Theirs')
		expect(signals.totalDirtyCount.value).toBe(1)

		await act(() => discardAllChanges())
		await openForm()
		await typeOver('Theirs', 'Garden 3')
		await saveForm()
		await settle()
		expect(source.title).toBe('Garden 3')
	})

	test('a value someone else changed before the first save can be edited after Discard', async () => {
		source.title = 'Theirs'
		rendered = { ...source }
		for (const value of ['Garden 1', 'Garden 2']) {
			await openForm()
			await typeOver('Garden 0', value)
			await saveForm()
			await settle()
			expect(source.title).toBe('Theirs')
			await act(() => discardAllChanges())
		}
		await openForm()
		await typeOver('Theirs', 'Garden 3')
		await saveForm()
		await settle()
		expect(source.title).toBe('Garden 3')
	})

	for (const savedWith of ['the toolbar', 'the SEO editor', 'a host'] as const) {
		test(`two values on one line are saved one after the other with ${savedWith}`, async () => {
			isOneLine = true
			await signals.loadManifest()
			for (const n of [1, 2]) {
				for (const [name, label] of [['title', 'Garden'], ['description', 'About']] as const) {
					if (savedWith === 'a host') {
						const changes = [{ id: `seo-${name}`, value: `${label} ${n}` }]
						await handleHostFormMessage({ type: 'cms-set-seo', pathname: '/', changes } as CmsInboundMessage)
					} else {
						await openForm()
						await typeOver(`${label} ${n - 1}`, `${label} ${n}`)
						if (savedWith === 'the toolbar') await act(() => saveAllChanges(config).then(() => {}))
						else await saveForm()
					}
					await settle()
					expect(refusals).toEqual([])
					expect(source[name]).toBe(`${label} ${n}`)
				}
			}
		})

		test(`a save with ${savedWith} names the page it began on, and leaves the values of the page opened meanwhile`, async () => {
			const save = async (value: string, shown: string) => {
				if (savedWith === 'a host') {
					const changes = [{ id: 'seo-title', value }]
					await handleHostFormMessage({ type: 'cms-set-seo', pathname: '/', changes } as CmsInboundMessage)
					return settle()
				}
				await openForm()
				await typeOver(shown, value)
				if (savedWith === 'the toolbar') await act(() => saveAllChanges(config).then(() => {}))
				else await saveForm()
				await settle()
			}
			await save('Garden 1', 'Garden 0')
			const other = { id: 'seo-title', originalValue: 'Other', newValue: 'Other, edited', isDirty: true }
			onManifestLoad = () => {
				onManifestLoad = undefined
				Object.defineProperty(window, 'location', { value: { pathname: '/other', href: 'http://localhost/other' }, writable: true })
				notePageShown()
				signals.pendingSeoChanges.value = new Map([['seo-title', other]])
			}
			await save('Garden 2', 'Garden 1')
			expect(savedUrls).toEqual(['http://localhost/', 'http://localhost/'])
			expect(source.title).toBe('Garden 2')
			expect(signals.getPendingSeoChange('seo-title')).toEqual(other)
		})
	}
})

describe('edits of the page, saved after edit mode has ended', () => {
	const type = (id: string, target: HTMLElement, text: string) => {
		signals.setCurrentEditingId(id)
		target.textContent = text
		el(id).dispatchEvent(new Event('input', { bubbles: true }))
	}
	const kinds: Array<[Name, (n: number) => string, (value: string) => void]> = [
		['heading', n => `Heading ${n}`, value => type('cms-0', el('cms-0'), value)],
		['item', n => `Peas ${n}`, value => type('cms-1', el('cms-1').querySelector('li')!, value)],
		['src', n => `/photo-${n}.png`, value => {
			signals.updatePendingImageChange('cms-2', change => ({ ...change, newSrc: value, isDirty: true }))
			el('cms-2').setAttribute('src', value)
		}],
		['href', n => `/link-${n}`, value => handleAttributeChange(config, 'cms-3', 'href', value)],
		['color', n => ['text-red-500', 'text-blue-500', 'text-green-500', 'text-black'][n]!, value => {
			const shown = [...el('cms-3').classList].find(name => name.startsWith('text-'))!
			handleColorChange(config, 'cms-3', 'text', shown, value)
		}],
	]
	for (const isPatched of [true, false]) {
		for (const [name, valueOf, edit] of kinds) {
			test(`the ${name} is changed and saved three times, on a page the server ${isPatched ? 'updates' : 'leaves as it is'}`, async () => {
				for (const n of [1, 2, 3]) {
					await startEditMode(config)
					edit(valueOf(n))
					stopEditMode()
					expect(signals.totalDirtyCount.value).toBe(1)
					expect((await saveAllChanges(config)).success).toBe(true)
					await settle()
					expect(refusals).toEqual([])
					expect(source[name]).toBe(valueOf(n))
					expect(signals.totalDirtyCount.value).toBe(0)
					if (isPatched) document.body.innerHTML = pageHtml()
				}
				expect(source).toEqual({ ...START, [name]: valueOf(3) })
			})
		}
	}

	test('edit mode started while such a save runs knows what the save wrote', async () => {
		isRenderedAtOnce = true
		await startEditMode(config)
		type('cms-0', el('cms-0'), 'Heading 1')
		stopEditMode()
		const save = saveAllChanges(config)
		await startEditMode(config)
		await save
		await settle()
		type('cms-0', el('cms-0'), 'Heading 2')
		await saveAllChanges(config)
		expect(refusals).toEqual([])
		expect(source.heading).toBe('Heading 2')
	})
})
