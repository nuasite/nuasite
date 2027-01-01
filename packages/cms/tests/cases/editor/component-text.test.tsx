/** @jsxImportSource preact */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { getComponentRect } from '../../../src/editor/component-elements'
import { BlockEditor } from '../../../src/editor/components/block-editor'
import { startEditMode, stopEditMode } from '../../../src/editor/editor'
import { useBlockEditorHandlers } from '../../../src/editor/hooks/useBlockEditorHandlers'
import { useComponentClickHandler, useElementDetection } from '../../../src/editor/hooks/useElementDetection'
import * as signals from '../../../src/editor/signals'
import type { CmsConfig, CmsManifest, ComponentInstance, ManifestEntry } from '../../../src/editor/types'

// A component whose outermost elements are texts: they are edited as texts, and the component is
// reached around them. See `component-placement.test.ts` for where its actions write.

const config: CmsConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }

/** The page: each element with its box, `[left, top, width, height]`. */
const PAGE = `
<main>
	<h2 id="head" data-cms-component-id="title" data-cms-id="t-head">How it works</h2>
	<p id="intro" data-cms-component-id="steps" data-cms-render="shown" data-cms-id="t-intro">First we look at the garden.</p>
	<ul id="list" data-cms-component-id="steps" data-cms-id="t-list"><li>Measure</li><li>Draw</li></ul>
	<section id="card" data-cms-component-id="card" data-cms-id="t-card"><p id="inner" data-cms-id="t-inner">One card.</p></section>
	<h2 id="plain" data-cms-component-id="plain" data-cms-id="t-plain">Heading</h2>
</main>`
const BOXES: Record<string, [number, number, number, number]> = {
	head: [100, 40, 300, 30],
	intro: [100, 100, 400, 60],
	list: [100, 200, 300, 80],
	card: [100, 400, 400, 200],
	inner: [180, 480, 200, 30],
	plain: [100, 700, 400, 40],
}

const entry = (id: string, tag: string, text: string, more: Partial<ManifestEntry> = {}): ManifestEntry => ({
	id,
	tag,
	text,
	sourcePath: 'src/components/Steps.astro',
	sourceLine: 1,
	sourceSnippet: text,
	...more,
})
const instance = (id: string, componentName: string, placement?: ComponentInstance['placement']): ComponentInstance => ({
	id,
	componentName,
	placement,
	placementHash: placement && 'file',
	// The manifest may be of a newer render than the page.
	renderHash: 'newer',
	file: '/',
	sourcePath: `src/components/${componentName}.astro`,
	sourceLine: 1,
	props: {},
})
const definition = (name: string, props: string[] = []) => ({
	name,
	file: `src/components/${name}.astro`,
	props: props.map(prop => ({ name: prop, type: 'string', required: false })),
})
const manifestWith = (steps: ComponentInstance['placement'], card: ComponentInstance['placement'] = 'tag'): CmsManifest => ({
	entries: {
		't-head': entry('t-head', 'h2', 'How it works'),
		't-intro': entry('t-intro', 'p', 'First we look at the garden.'),
		't-list': entry('t-list', 'ul', 'Measure\nDraw', { isList: true }),
		't-card': entry('t-card', 'section', '{{cms:t-inner}}'),
		't-inner': entry('t-inner', 'p', 'One card.'),
		't-plain': entry('t-plain', 'h2', 'Heading'),
	},
	components: {
		title: { ...instance('title', 'Title'), parentId: 'steps' },
		steps: instance('steps', 'Steps', steps),
		card: instance('card', 'Card', card),
		plain: instance('plain', 'Plain'),
	},
	componentDefinitions: { Steps: definition('Steps'), Card: definition('Card', ['size']), Plain: definition('Plain') },
})

let manifest: CmsManifest
let requests: Array<{ url: string; body: Record<string, unknown> }> = []
let outline: ReturnType<typeof useElementDetection>
let editor: ReturnType<typeof useBlockEditorHandlers>
let root: HTMLElement
const realFetch = globalThis.fetch
const realElementsFromPoint = document.elementsFromPoint

function Editor() {
	outline = useElementDetection()
	editor = useBlockEditorHandlers({ config, showToast: () => {} })
	const { handleComponentSelect, handleBlockEditorClose, handleInsertComponent, handleRemoveBlock, blockEditorCursor } = editor
	useComponentClickHandler({ onComponentSelect: handleComponentSelect, onComponentDeselect: handleBlockEditorClose })
	const { isOpen, currentComponentId } = signals.blockEditorState.value
	return (
		<BlockEditor
			visible={isOpen}
			componentId={currentComponentId}
			cursor={blockEditorCursor}
			onClose={handleBlockEditorClose}
			onUpdateProps={() => {}}
			onInsertComponent={handleInsertComponent}
			onRemoveBlock={handleRemoveBlock}
		/>
	)
}

async function open(page: CmsManifest): Promise<void> {
	manifest = page
	document.body.innerHTML = PAGE
	for (const [id, box] of Object.entries(BOXES)) document.getElementById(id)!.getBoundingClientRect = () => new DOMRect(...box)
	await startEditMode(config)
	root = document.body.appendChild(document.createElement('div'))
	root.setAttribute('data-cms-ui', '')
	await act(() => render(<Editor />, root))
}

beforeEach(() => {
	requests = []
	sessionStorage.clear()
	signals.resetAllState()
	Object.defineProperty(window, 'location', { value: { pathname: '/', href: 'http://localhost/' }, writable: true })
	const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method === 'POST') {
			requests.push({ url: String(input), body: JSON.parse(String(init.body)) })
			return Response.json({ success: true })
		}
		return Response.json(manifest)
	}
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
	document.elementsFromPoint = (x, y) =>
		['inner', 'card', 'plain', 'list', 'intro', 'head'].filter(id => {
			const [left, top, width, height] = BOXES[id]!
			return x >= left && x <= left + width && y >= top && y <= top + height
		}).map(id => document.getElementById(id)!)
})

afterEach(async () => {
	await act(() => render(null, root))
	stopEditMode()
	signals.resetAllState()
	globalThis.fetch = realFetch
	document.elementsFromPoint = realElementsFromPoint
	document.body.innerHTML = ''
})

const at = (clientX: number, clientY: number, altKey = false) => ({ clientX, clientY, altKey, bubbles: true, cancelable: true })
/** Click at a point; the component whose block editor it opened, if any. */
async function click(...point: Parameters<typeof at>): Promise<string | null> {
	await act(() => {
		signals.setCurrentComponentId(null)
		signals.setBlockEditorOpen(false)
	})
	await act(() => {
		document.querySelector('main')!.dispatchEvent(new MouseEvent('click', at(...point)))
	})
	return signals.blockEditorState.value.isOpen ? signals.currentComponentId.value : null
}
async function hover(...point: Parameters<typeof at>): Promise<string> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 30))
		document.querySelector('main')!.dispatchEvent(new MouseEvent('mousemove', at(...point)))
	})
	return outline.visible ? (outline.isComponent ? `component ${outline.componentName}` : `text ${outline.cmsId} <${outline.tagName}>`) : 'nothing'
}
const buttons = () => [...root.querySelectorAll('button')].map(button => button.textContent!.replace(/[↑↓✕]/g, '').trim()).filter(Boolean)
const press = (label: string) => act(() => [...root.querySelectorAll('button')].find(button => button.textContent!.includes(label))!.click())

describe('an outermost element of a component that holds text', () => {
	test('is edited as text, a list as a whole; a component with elements inside is not', async () => {
		await open(manifestWith('tag'))
		const editable = ['intro', 'list', 'plain', 'inner', 'card'].map(id => document.getElementById(id)!.contentEditable === 'true')
		expect(editable).toEqual([true, true, true, true, false])
	})

	test('is never the component on a click inside it, not at its edge either', async () => {
		await open(manifestWith('tag'))
		for (const [x, y] of [[300, 130], [101, 101], [499, 159], [105, 240]] as const) expect(await click(x, y)).toBeNull()
		expect(await hover(101, 101)).toBe('text t-intro <p>')
	})

	test('marked with a prop that cannot be written says so on a click, and leaves its component to Alt and to a click beside it', async () => {
		const page = manifestWith('tag')
		page.entries['t-intro'] = {
			...page.entries['t-intro']!,
			sourcePath: undefined,
			propAddress: 'src/components/Steps.astro#intro',
			propLock: 'expression',
		}
		await open(page)
		expect(await click(101, 101)).toBeNull()
		expect(await hover(101, 101)).toBe('nothing')
		expect(await click(101, 101, true)).toBe('steps')
		expect(await click(300, 180)).toBe('steps')
	})

	test('leaves its component to a click between and around the texts, and to Alt', async () => {
		await open(manifestWith('tag'))
		expect(await click(300, 180)).toBe('steps')
		expect(await click(95, 130)).toBe('steps')
		expect(await click(300, 130, true)).toBe('steps')
		expect(await click(300, 320)).toBeNull()
		expect(await hover(300, 180)).toBe('component Steps')
	})

	test('is outlined together with the rest of its component, a component in its template included', async () => {
		await open(manifestWith('tag'))
		await hover(300, 180)
		expect([outline.rect, getComponentRect('steps')].map(rect => [rect!.left, rect!.top, rect!.width, rect!.height])).toEqual([
			[100, 40, 400, 240],
			[100, 40, 400, 240],
		])
	})

	test('a component with an element around it is selected near its edge, as before', async () => {
		await open(manifestWith('tag'))
		expect(await click(105, 500)).toBe('card')
		expect(await click(450, 495)).toBeNull()
		expect(await click(450, 495, true)).toBe('card')
		expect(await click(250, 490)).toBeNull()
	})
})

describe('the block editor', () => {
	test('of a component written as a tag inserts and removes the component', async () => {
		await open(manifestWith('tag'))
		await click(300, 180)
		expect(root.textContent).toContain('Edit Steps')
		expect(root.textContent).not.toMatch(/item|Properties/i)
		expect(buttons()).toEqual(['Insert before', 'Insert after', 'Remove', 'Cancel'])
		await press('Remove')
		expect(root.querySelector<HTMLElement>('[data-cms-remove-overlay]')!.style.height).toBe('240px')
		await press('Confirm remove')
		expect(requests.map(({ url, body }) => [url, body.componentId])).toEqual([['/_nua/cms/remove-component', 'steps']])
		expect(['head', 'intro', 'list'].map(id => document.getElementById(id)!.style.opacity)).toEqual(['0', '0', '0'])
	})

	test('of an item of a loop adds and removes items', async () => {
		await open(manifestWith('array-item'))
		await click(300, 180)
		expect(root.textContent).toContain('Edit Steps Item')
		expect(buttons()).toEqual(['Add item before', 'Add item after', 'Remove item', 'Cancel'])
		await press('Remove item')
		await press('Confirm remove item')
		expect(requests.map(({ url }) => url)).toEqual(['/_nua/cms/remove-array-item'])
	})

	test.each<['tag' | 'array-item', string]>([
		['tag', 'remove-component'],
		['array-item', 'remove-array-item'],
	])('says which render the element on the page is from (%s)', async (placement, route) => {
		await open(manifestWith(placement))
		await click(300, 180)
		await press('Remove')
		await press('Confirm remove')
		expect(requests).toMatchObject([{ url: `/_nua/cms/${route}`, body: { componentId: 'steps', renderHash: 'shown', placementHash: 'file' } }])
	})

	test.each<['tag' | 'array-item', string]>([
		['tag', 'insert-component'],
		['array-item', 'add-array-item'],
	])('says it for a neighbour too (%s)', async (placement, route) => {
		await open(manifestWith(placement))
		await act(() => editor.handleInsertComponent('after', 'steps', 'Card', {}))
		expect(requests).toMatchObject([{ url: `/_nua/cms/${route}`, body: { referenceComponentId: 'steps', renderHash: 'shown', placementHash: 'file' } }])
	})

	test('without a certain place shows properties only, and nothing when there are none', async () => {
		await open({ ...manifestWith(undefined), components: { ...manifestWith(undefined).components, card: instance('card', 'Card') } })
		expect(await click(105, 500)).toBe('card')
		expect(root.textContent).toContain('Properties')
		expect(buttons()).toEqual(['Cancel', 'Save'])
		expect(await click(300, 180)).toBeNull()
		expect(await click(300, 130, true)).toBeNull()
		expect(await hover(300, 180)).toBe('nothing')
		expect(await click(95, 720)).toBeNull()
	})
})

describe('the block editor over a page server older than 0.73', () => {
	const meta = { source: 'inline-editor', url: 'http://localhost/' }
	/** A component as 0.72.6 sends it: where it is used, and nothing about its place or render. */
	const olderInstance = (id: string, componentName: string, invocationIndex = 0): ComponentInstance => ({
		id,
		componentName,
		file: '/',
		sourcePath: `src/components/${componentName}.astro`,
		sourceLine: 1,
		props: {},
		invocationSourcePath: 'src/pages/index.astro',
		invocationIndex,
	})
	async function openOlder(other: ComponentInstance, cardProps: string[] = ['size']): Promise<void> {
		await open({
			...manifestWith(undefined),
			components: { card: olderInstance('card', 'Card'), plain: other },
			componentDefinitions: { Card: definition('Card', cardProps), Plain: definition('Plain') },
		})
		for (const el of document.querySelectorAll('[data-cms-render]')) el.removeAttribute('data-cms-render')
	}

	test('inserts next to a component shown once and removes it', async () => {
		await openOlder(olderInstance('plain', 'Plain'))
		expect(await click(105, 500)).toBe('card')
		expect(buttons()).toEqual(['Insert before', 'Insert after', 'Remove', 'Cancel', 'Save'])
		await act(() => editor.handleInsertComponent('after', 'card', 'Plain', {}))
		await press('Remove')
		await press('Confirm remove')
		expect(requests).toEqual([
			{ url: '/_nua/cms/insert-component', body: { position: 'after', referenceComponentId: 'card', componentName: 'Plain', props: {}, meta } },
			{ url: '/_nua/cms/remove-component', body: { componentId: 'card', meta } },
		])
	})

	test('adds and removes items of a component one file shows more than once', async () => {
		await openOlder(olderInstance('plain', 'Card', 1))
		expect(await click(105, 500)).toBe('card')
		expect(buttons()).toEqual(['Add item before', 'Add item after', 'Remove item', 'Cancel', 'Save'])
		await act(() => editor.handleInsertComponent('before', 'card', 'Card', { size: 'big' }))
		await press('Remove item')
		await press('Confirm remove item')
		expect(requests).toEqual([
			{ url: '/_nua/cms/add-array-item', body: { referenceComponentId: 'card', position: 'before', props: { size: 'big' }, meta } },
			{ url: '/_nua/cms/remove-array-item', body: { componentId: 'card', meta } },
		])
	})

	test('takes the same component of two files for two tags', async () => {
		await openOlder({ ...olderInstance('plain', 'Card'), invocationSourcePath: 'src/layouts/Base.astro' })
		expect(await click(105, 500)).toBe('card')
		expect(buttons()).toEqual(['Insert before', 'Insert after', 'Remove', 'Cancel', 'Save'])
	})

	test('opens for a component without properties', async () => {
		await openOlder(olderInstance('plain', 'Plain'), [])
		expect(await click(105, 500)).toBe('card')
		expect(root.textContent).not.toContain('Properties')
		expect(buttons()).toEqual(['Insert before', 'Insert after', 'Remove', 'Cancel'])
	})
})
