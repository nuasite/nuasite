import { parse } from '@astrojs/compiler'
import { createEditorHost } from '@nuasite/cms/editor-host'
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
// Importing the editor starts it, as on a page: the widget renders into the document.
import '../../../src/editor/index'
import {
	blockEditorState,
	closeRedirectsManager,
	closeSeoEditor,
	createPageState,
	deletePageState,
	isBgImageOverlayOpen,
	isRedirectsManagerOpen,
	isSaving,
	isSelectMode,
	resetCreatePageState,
	resetDeletePageState,
	selectModeElement,
	seoEditorState,
	setFeatures,
	setManifest,
	setShowEditableHighlights,
	settings,
	toasts,
} from '../../../src/editor/signals'
import { nodeCompileAstro } from '../../../src/project/default-node.ts'
import type { CmsEditorState, CmsManifest, CmsPostMessage } from '../../../src/types'
import { createMemoryFileSystem } from '../../utils/memory-fs'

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
/** The last `cms-state-changed` state, what a host's bar shows. */
let lastState: CmsEditorState | null = null
/** Request ids of `cms-layouts` answers. */
let layoutReplies: string[] = []
/** `success` of each `cms-save-result`. */
let saveReplies: boolean[] = []
/** `success` or `code` of each `cms-page-result`. */
let pageReplies: Array<true | string> = []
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
				if (message.type === 'cms-state-changed') lastState = message.state
				if (message.type === 'cms-layouts') layoutReplies.push(message.requestId ?? '')
				if (message.type === 'cms-save-result') saveReplies.push(message.success)
				if (message.type === 'cms-page-result') pageReplies.push(message.success || (message.code ?? 'failed'))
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

/** Let the widget work until `done`, for at most two seconds; what is expected is checked after it. */
const waitFor = (done: () => boolean) =>
	act(async () => {
		for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10)
	})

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

// A host with its own bar opens the toolbar menu's dialogs and sets the outlines (`host-actions`).

const sendFromHost = async (data: unknown, origin?: string) => {
	await act(() => {
		window.dispatchEvent(fromHost(data, origin))
	})
}

const closeDialogs = async () => {
	await act(() => {
		resetCreatePageState()
		resetDeletePageState()
		closeSeoEditor()
	})
}

test('the host opens New Page, and Delete Page for the page in the frame', async () => {
	try {
		await sendFromHost({ type: 'cms-open-create-page' })
		expect(createPageState.value.isOpen).toBe(true)
		await closeDialogs()
		await sendFromHost({ type: 'cms-open-delete-page' })
		expect(deletePageState.value.isOpen).toBe(true)
		expect(deletePageState.value.targetPage?.pathname).toBe(window.location.pathname)
	} finally {
		await closeDialogs()
	}
})

test('the host opens the SEO editor only on a page with SEO data', async () => {
	try {
		await sendFromHost({ type: 'cms-open-seo' })
		expect(seoEditorState.value.isOpen).toBe(false)
		expect(lastState?.hasSeo).toBe(false)
		await act(() => setManifest({ ...MANIFEST, seo: {} } as CmsManifest))
		expect(lastState?.hasSeo).toBe(true)
		await sendFromHost({ type: 'cms-open-seo' })
		expect(seoEditorState.value.isOpen).toBe(true)
	} finally {
		await closeDialogs()
		await act(() => setManifest(MANIFEST))
	}
})

test('the host cannot open a dialog while saving, over an open panel, from an unlisted origin, or without editing', async () => {
	const tryAll = async (origin?: string) => {
		await sendFromHost({ type: 'cms-open-create-page' }, origin)
		await sendFromHost({ type: 'cms-open-delete-page' }, origin)
		expect(createPageState.value.isOpen).toBe(false)
		expect(deletePageState.value.isOpen).toBe(false)
	}
	try {
		await act(() => {
			isSaving.value = true
		})
		await tryAll()
		await act(() => {
			isSaving.value = false
			isBgImageOverlayOpen.value = true
		})
		await tryAll()
		await act(() => {
			isBgImageOverlayOpen.value = false
		})
		await tryAll('https://framer.example')
		await act(() => setFeatures({ inlineEditing: false }))
		expect(lastState?.canCreatePage).toBe(false)
		expect(lastState?.canDeletePage).toBe(false)
		await tryAll()
	} finally {
		await act(() => {
			isSaving.value = false
			isBgImageOverlayOpen.value = false
			setFeatures({ inlineEditing: true })
		})
		await closeDialogs()
	}
	expect(lastState?.canCreatePage).toBe(true)
	expect(lastState?.canDeletePage).toBe(true)
})

test('a dialog already open is neither reset nor covered by another one from the host', async () => {
	// The New Page form loads the site's layouts.
	const originalFetch = globalThis.fetch
	globalThis.fetch = Object.assign(async () => Response.json({ layouts: [] }), { preconnect: () => {} })
	try {
		// A delete under way, with the redirect the user typed.
		await act(() => {
			deletePageState.value = { isOpen: true, isDeleting: true, targetPage: { pathname: '/' }, redirectTo: '/news', createRedirect: true }
		})
		expect(lastState?.isDialogOpen).toBe(true)
		await sendFromHost({ type: 'cms-open-delete-page' })
		await sendFromHost({ type: 'cms-open-create-page' })
		await openRedirectsFromHost()
		expect(deletePageState.value.isDeleting).toBe(true)
		expect(deletePageState.value.redirectTo).toBe('/news')
		expect(createPageState.value.isOpen).toBe(false)
		expect(isRedirectsManagerOpen.value).toBe(false)
		await closeDialogs()

		// A half-filled New Page form stays as it is.
		await act(() => {
			createPageState.value = { isOpen: true, isCreating: false, selectedCollection: null, mode: 'new' }
		})
		await sendFromHost({ type: 'cms-open-create-page' })
		await sendFromHost({ type: 'cms-open-seo' })
		expect(createPageState.value.mode).toBe('new')
		expect(seoEditorState.value.isOpen).toBe(false)
	} finally {
		await closeDialogs()
		globalThis.fetch = originalFetch
	}
	expect(lastState?.isDialogOpen).toBe(false)
})

test('a host-form request is answered to the listed host only (the requests themselves: host-forms.test.ts)', async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = Object.assign(async () => Response.json({ layouts: [] }), { preconnect: () => {} })
	layoutReplies = []
	try {
		await act(async () => {
			window.dispatchEvent(fromHost({ type: 'cms-get-layouts', requestId: 'from-host' }))
			window.dispatchEvent(fromHost({ type: 'cms-get-layouts', requestId: 'from-stranger' }, 'https://framer.example'))
			await Bun.sleep(0)
		})
		expect(layoutReplies).toEqual(['from-host'])
	} finally {
		globalThis.fetch = originalFetch
	}
})

test('a save or discard the host asked for shows no toast: the host shows its own notice', async () => {
	toasts.value = []
	saveReplies = []
	await sendFromHost({ type: 'cms-save' })
	await sendFromHost({ type: 'cms-discard' })
	expect(saveReplies).toEqual([true])
	expect(toasts.value).toEqual([])
})

test("a host's save waits while a page operation from its forms writes files", async () => {
	const originalFetch = globalThis.fetch
	let release = () => {}
	const held = new Promise<void>(resolve => {
		release = resolve
	})
	globalThis.fetch = Object.assign(async () => {
		await held
		return Response.json({ success: true })
	}, { preconnect: () => {} })
	saveReplies = []
	pageReplies = []
	try {
		await sendFromHost({ type: 'cms-delete-page', pathname: window.location.pathname })
		await sendFromHost({ type: 'cms-save' })
		expect(pageReplies).toEqual([])
		expect(saveReplies).toEqual([false])
		release()
		await act(async () => {
			await Bun.sleep(0)
		})
		expect(pageReplies).toEqual([true])
	} finally {
		release()
		globalThis.fetch = originalFetch
	}
})

test('a text that is an outermost element of its component is edited under a host and saved into its template', async () => {
	const template = '<h2>How it works</h2>\n<p>First we look at the garden.</p>\n<p>Then we draw.</p>\n'
	const page = "---\nimport Steps from '../components/Steps.astro'\n---\n<main>\n\t<Steps />\n</main>\n"
	const fs = createMemoryFileSystem({ 'src/components/Steps.astro': template, 'src/pages/index.astro': page })
	const host = await createEditorHost({ root: '/project', fs, parseAstro: parse, compileAstro: nodeCompileAstro })
	const at = (file: string, loc: string) => `data-astro-source-file="/project/src/${file}" data-astro-source-loc="${loc}"`
	const steps = (loc: string) => at('components/Steps.astro', loc)
	const marked = await host.processPage(
		'/',
		`<html><head></head><body><main ${at('pages/index.astro', '4:1')}><h2 ${steps('1:1')}>How it works</h2><p ${
			steps('2:1')
		}>First we look at the garden.</p><p ${steps('3:1')}>Then we draw.</p></main></body></html>`,
	)
	const originalFetch = globalThis.fetch
	const answer = async (input: RequestInfo | URL, init?: RequestInit) =>
		await host.fetch(new Request(new URL(String(input), 'http://localhost'), init)) ?? new Response('Not found', { status: 404 })
	globalThis.fetch = Object.assign(answer, { preconnect: () => {} })
	saveReplies = []
	setPageUrl('http://localhost/')
	try {
		document.querySelectorAll('[data-cms-id]').forEach(el => el.remove())
		document.body.insertAdjacentHTML('beforeend', marked.slice(marked.indexOf('<main'), marked.indexOf('</main>') + 7))
		// An earlier test left the widget on another page.
		await act(() => {
			isSelectMode.value = false
			document.dispatchEvent(new Event('astro:after-swap'))
		})
		await sendFromHost({ type: 'cms-set-features', features: { toolbar: false, openEntriesInParent: true } })
		await sendFromHost({ type: 'cms-set-editing', editing: true })
		const text = document.querySelector<HTMLElement>('main p')!
		await waitFor(() => text.contentEditable === 'true')
		expect(text.contentEditable).toBe('true')
		expect(lastState?.isEditing).toBe(true)

		await hover(text)
		await act(() => {
			text.dispatchEvent(new MouseEvent('click', { clientX: 10, clientY: 10, detail: 1, bubbles: true, cancelable: true }))
		})
		expect(blockEditorState.value.isOpen).toBe(false)

		await act(() => {
			text.textContent = 'First we visit you.'
			text.dispatchEvent(new Event('input', { bubbles: true }))
		})
		expect(lastState?.hasChanges).toBe(true)
		await sendFromHost({ type: 'cms-save' })
		await waitFor(() => saveReplies.length > 0)
		expect(saveReplies).toEqual([true])
		expect(await fs.readFile('src/components/Steps.astro')).toBe(template.replace('First we look at the garden.', 'First we visit you.'))
		expect(await fs.readFile('src/pages/index.astro')).toBe(page)
	} finally {
		await sendFromHost({ type: 'cms-set-editing', editing: false })
		await sendFromHost({ type: 'cms-set-features', features: { toolbar: true, openEntriesInParent: false } })
		document.querySelector('main')?.remove()
		globalThis.fetch = originalFetch
	}
})

test('the host shows and hides the outlines, and the state reports the setting', async () => {
	try {
		await act(() => setShowEditableHighlights(false))
		await sendFromHost({ type: 'cms-set-highlights', visible: true })
		expect(settings.value.showEditableHighlights).toBe(true)
		expect(lastState?.highlightsVisible).toBe(true)
		await sendFromHost({ type: 'cms-set-highlights', visible: 'no' })
		expect(settings.value.showEditableHighlights).toBe(true)
		await sendFromHost({ type: 'cms-set-highlights', visible: false })
		expect(settings.value.showEditableHighlights).toBe(false)
		expect(lastState?.highlightsVisible).toBe(false)
	} finally {
		await act(() => setShowEditableHighlights(false))
	}
})
