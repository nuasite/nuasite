import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { type ComponentType, h, render } from 'preact'
import { act } from 'preact/test-utils'
import { CollectionsBrowser } from '../../../src/editor/components/collections-browser'
import { CreatePageModal } from '../../../src/editor/components/create-page-modal'
import { Toolbar } from '../../../src/editor/components/toolbar'
import { DEFAULT_CONFIG } from '../../../src/editor/config'
import {
	config,
	isBgImageOverlayOpen,
	isMarkdownPreview,
	isSelectMode,
	manifest,
	openCollectionsBrowser,
	resetAllState,
	selectBrowserCollection,
	setCreatePageMode,
	setCreatePageOpen,
	toasts,
} from '../../../src/editor/signals'
import type { CollectionDefinition } from '../../../src/editor/types'

// The three places the in-page editor lists collections, rendered and read back from the DOM:
// the collections browser, the toolbar's Content menu and the "New Page" picker. All three
// list by the shared arrangement and the *project's* locale — the page under edit here is
// English on purpose, and the project is Czech.

const collection = (name: string, extra: Partial<CollectionDefinition> = {}): CollectionDefinition => ({
	name,
	label: name,
	path: `src/content/${name}`,
	entryCount: 0,
	fields: [],
	fileExtension: 'md',
	...extra,
})

/** Keyed the way a scan hands them over: in no useful order, a hidden one among them. */
const DEFINITIONS: Record<string, CollectionDefinition> = {
	'news-en': collection('news-en', { label: 'News', group: 'English' }),
	redirects: collection('redirects', { label: 'Redirects', hidden: true }),
	chaty: collection('chaty', { label: 'Chaty' }),
	'faq-items': collection('faq-items', { label: 'Otázky', parentCollection: 'faq' }),
	cukr: collection('cukr', { label: 'Cukr' }),
	faq: collection('faq', { label: 'FAQ', order: 1 }),
	hry: collection('hry', { label: 'Hry' }),
	cisla: collection('cisla', { label: 'Čísla' }),
}
const ALL_HIDDEN: Record<string, CollectionDefinition> = {
	redirects: collection('redirects', { label: 'Redirects', hidden: true }),
	tags: collection('tags', { label: 'Tags', hidden: true }),
}

/** `order` first with its nested collection, then labels as Czech sorts them, then the group. No hidden one. */
const IN_CZECH = ['FAQ', '> Otázky', 'Cukr', 'Čísla', 'Hry', 'Chaty', 'News']

let container: HTMLElement
// Editor state is module-level signals shared by every test file in the run. Each test here
// starts from a known state rather than from whatever the previous file left, and puts back
// what it found.
let found: { config: typeof config.value; manifest: typeof manifest.value; lang: string }

/** Everything that decides whether the toolbar renders, and with a Menu button. */
function resetEditorState(): void {
	resetAllState()
	isSelectMode.value = false
	isMarkdownPreview.value = false
	isBgImageOverlayOpen.value = false
}

beforeEach(() => {
	found = { config: config.value, manifest: manifest.value, lang: document.documentElement.lang }
	resetEditorState()
	container = document.createElement('div')
	document.body.appendChild(container)
	document.documentElement.lang = 'en'
})

afterEach(() => {
	render(null, container)
	container.remove()
	resetEditorState()
	config.value = found.config
	manifest.value = found.manifest
	document.documentElement.lang = found.lang
})

/** Set what the editor knows of the project: its collections, and its language (`undefined`: none declared). */
function project(collectionDefinitions: Record<string, CollectionDefinition>, locale: string | undefined): void {
	manifest.value = { entries: {}, components: {}, componentDefinitions: {}, collectionDefinitions }
	config.value = { ...DEFAULT_CONFIG, locale }
}

async function mount<P extends object>(component: ComponentType<P>, props: P): Promise<void> {
	await act(() => render(h(component, props), container))
}

describe('CollectionsBrowser', () => {
	/** The list as rendered: `## heading`, `> nested collection`, or a top-level label. */
	const rows = () =>
		[...container.querySelectorAll('.overflow-y-auto > *')].map((element) => {
			if (element.tagName !== 'BUTTON') return `## ${element.textContent}`
			const label = element.querySelector('.font-medium')?.textContent ?? ''
			return element.className.includes('ml-8') ? `> ${label}` : label
		})

	test('lists collections by the shared arrangement, with a heading per group', async () => {
		project(DEFINITIONS, 'cs')
		openCollectionsBrowser()
		await mount(CollectionsBrowser, {})
		expect(rows()).toEqual(['FAQ', '> Otázky', 'Cukr', 'Čísla', 'Hry', 'Chaty', '## English', 'News'])
	})

	test('orders by the project locale, not the language of the page under edit', async () => {
		project(DEFINITIONS, 'cs')
		document.documentElement.lang = 'en'
		openCollectionsBrowser()
		await mount(CollectionsBrowser, {})
		const onEnglishPage = rows()

		document.documentElement.lang = 'cs'
		await mount(CollectionsBrowser, {})
		expect(rows()).toEqual(onEnglishPage)

		// A project with no declared language is compared as English on every page, Czech ones included.
		await act(() => project(DEFINITIONS, undefined))
		expect(rows()).toEqual(['FAQ', '> Otázky', 'Chaty', 'Čísla', 'Cukr', 'Hry', '## English', 'News'])
	})

	test('with every collection hidden it lists nothing, and does not say to add files', async () => {
		project(ALL_HIDDEN, 'cs')
		openCollectionsBrowser()
		await mount(CollectionsBrowser, {})
		expect(rows()).toEqual([])
		expect(container.textContent).toContain('No collections to show here.')
		expect(container.textContent).not.toContain('Add markdown files')
	})

	test('an entry leaves the list only when the server deleted it; a refusal is shown', async () => {
		const entries = [{ slug: 'site', sourcePath: 'src/content/site/site.json' }]
		const button = (text: string) => [...container.querySelectorAll('button')].find(({ textContent, title }) => textContent === text || title === text)
		const confirmDelete = async () => {
			await act(() => button('Delete entry')?.click())
			await act(async () => {
				button('Delete')?.click()
				await Bun.sleep(0)
			})
		}
		const realFetch = globalThis.fetch
		let answer = Response.json({ success: false, error: 'It cannot be deleted.' }, { status: 400 })
		globalThis.fetch = Object.assign(async () => answer, { preconnect: realFetch.preconnect })
		try {
			project({ site: collection('site', { entries, entryCount: 1 }) }, 'en')
			openCollectionsBrowser()
			selectBrowserCollection('site')
			await mount(CollectionsBrowser, {})

			await confirmDelete()
			expect(toasts.value.map(({ message, type }) => [message, type])).toEqual([['It cannot be deleted.', 'error']])
			expect(button('Delete entry')).toBeDefined()

			answer = Response.json({ success: true })
			await confirmDelete()
			expect(button('Delete entry')).toBeUndefined()
			expect(manifest.value.collectionDefinitions?.['site']?.entries).toEqual([])
		} finally {
			globalThis.fetch = realFetch
		}
	})

	test('a project with no collections at all keeps the hint', async () => {
		project({}, 'cs')
		openCollectionsBrowser()
		await mount(CollectionsBrowser, {})
		expect(container.textContent).toContain('No content collections found.')
		expect(container.textContent).toContain('Add markdown files')
	})
})

describe('Toolbar — Content menu', () => {
	const callbacks = { onEdit() {}, onCompare() {}, onSave() {}, onDiscard() {}, onOpenCollection() {} }

	/** Open the menu and read the Content section: `> ` marks an indented (nested) collection. */
	async function contentMenu(): Promise<string[]> {
		await act(() => container.querySelector<HTMLButtonElement>('button[aria-label="Menu"]')?.click())
		const header = [...container.querySelectorAll('button')].find(button => button.textContent === 'Content')
		const items = header?.parentElement?.querySelectorAll<HTMLButtonElement>('.overflow-hidden button') ?? []
		return [...items].map(item => `${item.className.includes('pl-16') ? '> ' : ''}${item.textContent}`)
	}

	test('lists collections by the shared arrangement and the project locale', async () => {
		project(DEFINITIONS, 'cs')
		config.value = { ...config.value, features: { collectionManagement: true } }
		await mount(Toolbar, { callbacks, collectionDefinitions: DEFINITIONS })
		expect(await contentMenu()).toEqual(IN_CZECH)
	})
})

describe('CreatePageModal', () => {
	const modeCards = () => [...container.querySelectorAll('button .font-medium')].map(element => element.textContent)

	test('"Collection Entry" is offered when there is a collection to pick', async () => {
		project(DEFINITIONS, 'cs')
		setCreatePageOpen(true)
		await mount(CreatePageModal, {})
		expect(modeCards()).toEqual(['Blank Page', 'Duplicate Page', 'Collection Entry'])
	})

	test('"Collection Entry" is not offered when every collection is hidden', async () => {
		project(ALL_HIDDEN, 'cs')
		setCreatePageOpen(true)
		await mount(CreatePageModal, {})
		expect(modeCards()).toEqual(['Blank Page', 'Duplicate Page'])
	})

	test('the collection picker lists what the browser lists, in the same order', async () => {
		project(DEFINITIONS, 'cs')
		setCreatePageOpen(true)
		setCreatePageMode('collection')
		await mount(CreatePageModal, {})
		// Flat here — the picker draws no nesting — so only the order and the absence of the hidden one.
		expect(modeCards()).toEqual(IN_CZECH.map(row => row.replace('> ', '')))
	})
})
