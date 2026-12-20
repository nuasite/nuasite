import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
// Importing the editor starts it, as on a page: the widget renders into the document.
import '../../../src/editor/index'
import {
	closeRedirectsManager,
	isBgImageOverlayOpen,
	isRedirectsManagerOpen,
	isSelectMode,
	selectModeElement,
	setFeatures,
	setManifest,
} from '../../../src/editor/signals'
import type { CmsManifest, CmsPostMessage } from '../../../src/types'

// What the host reads as the user's selection: `cms-element-selected` for the element picked with
// Select Element, `cms-element-deselected` once it is let go. Hovering is not a selection.

const MANIFEST: CmsManifest = {
	entries: {
		'title': { id: 'title', tag: 'h1', text: 'Hello', sourcePath: 'src/pages/index.astro', sourceLine: 3 },
		'claim': { id: 'claim', tag: 'p', text: 'Claim', sourcePath: 'src/pages/index.astro', sourceLine: 4 },
	},
	components: {},
	componentDefinitions: {},
}

let posted: Array<'cms-element-selected' | 'cms-element-deselected'> = []
/** Pathnames of `cms-page-navigated`: a host drops the selection on each. */
let navigated: string[] = []
const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')

/** Point the widget at another page, as a navigation does. */
function setPageUrl(url: string): void {
	Object.defineProperty(window, 'location', { value: new URL(url), configurable: true, writable: true })
}
const originalParent = Object.getOwnPropertyDescriptor(window, 'parent')
const originalElementsFromPoint = document.elementsFromPoint

/** A message from the embedding window, on the site's own origin (listed as `'self'` below). */
const fromHost = (data: unknown, origin = 'http://localhost') =>
	new MessageEvent('message', { data, origin, source: window.parent as unknown as MessageEventSource })

beforeAll(() => {
	setPageUrl('http://localhost/')
	window.NuaCmsConfig = { hostOrigins: ['self'] }
	Object.defineProperty(window, 'parent', {
		value: {
			postMessage: (message: CmsPostMessage) => {
				if (message.type === 'cms-element-selected' || message.type === 'cms-element-deselected') posted.push(message.type)
				if (message.type === 'cms-page-navigated') navigated.push(message.page.pathname)
			},
		},
		configurable: true,
	})
})

// The widget is unmounted again, so its document listeners do not reach the files run after this one.
afterAll(() => {
	const appRoot = document.getElementById('cms-app-host')?.shadowRoot?.getElementById('cms-app-root')
	if (appRoot) render(null, appRoot)
	document.getElementById('cms-app-host')?.remove()
	document.querySelectorAll('[data-cms-id]').forEach(el => el.remove())
	selectModeElement.value = null
	isSelectMode.value = false
	if (originalParent) Object.defineProperty(window, 'parent', originalParent)
	delete window.NuaCmsConfig
	document.elementsFromPoint = originalElementsFromPoint
	if (originalLocation) Object.defineProperty(window, 'location', originalLocation)
})

beforeEach(async () => {
	document.querySelectorAll('[data-cms-id]').forEach(el => el.remove())
	document.body.insertAdjacentHTML('beforeend', '<h1 data-cms-id="title">Hello</h1><p data-cms-id="claim">Claim</p>')
	await act(() => {
		setManifest(MANIFEST)
		selectModeElement.value = null
		isSelectMode.value = true
	})
	posted = []
	navigated = []
})

const element = (cmsId: string): HTMLElement => {
	const el = document.querySelector<HTMLElement>(`[data-cms-id="${cmsId}"]`)
	if (!el) throw new Error(`no element ${cmsId}`)
	return el
}

/** Move the pointer over an element, as the outline's hit test sees it. */
const hover = async (el: HTMLElement) => {
	document.elementsFromPoint = () => [el]
	await act(() => {
		document.dispatchEvent(new MouseEvent('mousemove', { clientX: 10, clientY: 10, bubbles: true }))
	})
}

// The widget started before this file framed it, so it has no host until one speaks from a listed origin.
const toolbar = () => document.getElementById('cms-app-host')?.shadowRoot?.querySelector('.fixed.bottom-4')

test('toolbar: false hides the toolbar only once the host has spoken from a listed origin', async () => {
	await act(() => {
		isSelectMode.value = false
	})
	expect(toolbar()).toBeTruthy()

	// From another window, or from the parent on an origin not listed: ignored, the toolbar stays.
	await act(async () => {
		window.dispatchEvent(
			new MessageEvent('message', { data: { type: 'cms-set-features', features: { toolbar: false } }, origin: 'http://localhost', source: window }),
		)
		window.dispatchEvent(fromHost({ type: 'cms-set-features', features: { toolbar: false } }, 'https://framer.example'))
	})
	expect(toolbar()).toBeTruthy()

	await act(async () => {
		window.dispatchEvent(fromHost({ type: 'cms-set-features', features: { toolbar: false } }))
	})
	expect(toolbar()).toBeFalsy()

	await act(async () => {
		window.dispatchEvent(fromHost({ type: 'cms-set-features', features: { toolbar: true } }))
	})
	expect(toolbar()).toBeTruthy()
})

test('hovering in select mode reports no selection', async () => {
	await hover(element('title'))
	await hover(element('claim'))
	expect(posted).toEqual([])
})

test('a picked element stays selected for the host after the hover outline goes away', async () => {
	await hover(element('title'))
	await act(() => {
		element('title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
	})
	await hover(element('claim'))

	expect(selectModeElement.value?.id).toBe('title')
	expect(posted).toEqual(['cms-element-selected'])
})

test('letting the picked element go deselects it for the host', async () => {
	await hover(element('title'))
	await act(() => {
		element('title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
	})
	await act(() => {
		document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
	})

	expect(posted).toEqual(['cms-element-selected', 'cms-element-deselected'])
})

test('after the host lets the picked element go, picking it again selects it again', async () => {
	await hover(element('title'))
	await act(() => {
		element('title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
	})
	await act(async () => {
		window.dispatchEvent(fromHost({ type: 'cms-deselect-element' }))
	})
	expect(selectModeElement.value).toBeNull()

	await hover(element('title'))
	await act(() => {
		element('title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
	})
	expect(posted).toEqual(['cms-element-selected', 'cms-element-deselected', 'cms-element-selected'])
})

test('a host without the toolbar enters and leaves Select Element, and only with the feature on', async () => {
	await act(() => {
		isSelectMode.value = false
		setFeatures({ selectElement: false })
	})
	await act(async () => {
		window.dispatchEvent(fromHost({ type: 'cms-set-select-mode', selecting: true }))
	})
	expect(isSelectMode.value).toBe(false)

	await act(() => setFeatures({ selectElement: true }))
	await act(async () => {
		window.dispatchEvent(fromHost({ type: 'cms-set-select-mode', selecting: true }))
	})
	expect(isSelectMode.value).toBe(true)
	await act(async () => {
		window.dispatchEvent(fromHost({ type: 'cms-set-select-mode', selecting: 'false' }))
	})
	expect(isSelectMode.value).toBe(true)
	await act(async () => {
		window.dispatchEvent(fromHost({ type: 'cms-set-select-mode', selecting: false }))
	})
	expect(isSelectMode.value).toBe(false)
})

test('a message from another window, or from the parent on an origin not listed, is ignored', async () => {
	await hover(element('title'))
	await act(() => {
		element('title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
	})
	await act(async () => {
		window.dispatchEvent(new MessageEvent('message', { data: { type: 'cms-deselect-element' }, origin: 'http://localhost', source: window }))
		window.dispatchEvent(fromHost({ type: 'cms-deselect-element' }, 'https://framer.example'))
	})
	expect(selectModeElement.value?.id).toBe('title')
})

test('hovering and picking an element is no page navigation', async () => {
	await hover(element('title'))
	await act(() => {
		element('title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
	})
	await hover(element('claim'))
	expect(navigated).toEqual([])
})

test('a manifest reload for the same page is no navigation, a load for another page is one', async () => {
	await act(() => setManifest({ ...MANIFEST }))
	expect(navigated).toEqual([])

	setPageUrl('http://localhost/other')
	await act(() => setManifest({ ...MANIFEST }))
	await act(() => setManifest({ ...MANIFEST }))
	expect(navigated).toEqual(['/other'])
})

test('a View Transitions navigation lets the picked element go', async () => {
	await hover(element('title'))
	await act(() => {
		element('title').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
	})
	await act(() => {
		document.dispatchEvent(new Event('astro:after-swap'))
	})
	expect(selectModeElement.value).toBeNull()
	expect(posted).toEqual(['cms-element-selected', 'cms-element-deselected'])
})

// A host that offers redirects in its own navigation opens the redirects manager with `cms-open-redirects`.
// These tests live here because only this file starts the widget, which listens for host messages.

/** Open the manager from the host, answering the rules request it makes. Returns the requested URLs. */
const openRedirectsFromHost = async (): Promise<string[]> => {
	const requested: string[] = []
	const originalFetch = globalThis.fetch
	globalThis.fetch = Object.assign(
		async (input: RequestInfo | URL) => {
			requested.push(String(input))
			return Response.json({ rules: [] })
		},
		// Another file may leave `fetch` unset, so the stub does not borrow from it.
		{ preconnect: () => {} },
	)
	try {
		await act(async () => {
			window.dispatchEvent(fromHost({ type: 'cms-open-redirects' }))
			// Let the rules request answer before `fetch` is restored.
			await Bun.sleep(0)
		})
	} finally {
		globalThis.fetch = originalFetch
	}
	return requested
}

test('the host opens the redirects manager, which loads the rules', async () => {
	const requested = await openRedirectsFromHost()
	expect(isRedirectsManagerOpen.value).toBe(true)
	expect(requested.some(url => url.endsWith('/redirects'))).toBe(true)
	await act(() => closeRedirectsManager())
})

test('a host that switched editing off cannot open redirects', async () => {
	await act(() => setFeatures({ inlineEditing: false }))
	try {
		await openRedirectsFromHost()
		expect(isRedirectsManagerOpen.value).toBe(false)
	} finally {
		await act(() => setFeatures({ inlineEditing: true }))
	}
})

test('the host cannot open redirects over an open editor panel', async () => {
	await act(() => {
		isBgImageOverlayOpen.value = true
	})
	try {
		await openRedirectsFromHost()
		expect(isRedirectsManagerOpen.value).toBe(false)
	} finally {
		await act(() => {
			isBgImageOverlayOpen.value = false
		})
	}
})
