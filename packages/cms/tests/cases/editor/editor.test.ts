import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { _resetToastThrottles, startEditMode, stopEditMode } from '../../../src/editor/editor'
import { pickImageReplacement } from '../../../src/editor/image-replacement'
import * as signals from '../../../src/editor/signals'
import { STRINGS } from '../../../src/editor/strings'
import type { CmsConfig, CmsManifest } from '../../../src/editor/types'

const mockConfig: CmsConfig = {
	apiBase: '/_nua/cms',
	highlightColor: '#005AE0',
	debug: false,
}

beforeEach(() => {
	document.body.innerHTML = ''

	// Mock window.location for page-specific manifest URL
	Object.defineProperty(window, 'location', {
		value: { pathname: '/', href: 'http://localhost/' },
		writable: true,
	})

	// Mock fetch for manifest - handles both page-specific and global manifests
	const mockManifestData = {
		entries: {
			'test-id-1': {
				id: 'test-id-1',
				tag: 'tag1',
				text: 'Test content 1',
				sourcePath: '/test/path1.md',
				sourceLine: 1,
			},
			'test-id-2': {
				id: 'test-id-2',
				tag: 'tag2',
				text: 'Test content 2',
				sourcePath: '/test/path2.md',
				sourceLine: 1,
			},
			'no-source-id': {
				id: 'no-source-id',
				tag: 'p',
				text: 'Text with no source path',
			},
			'unresolved-text-id': {
				id: 'unresolved-text-id',
				tag: 'p',
				text: 'Text the source finder never located',
				sourcePath: '/test/path3.astro',
				sourceLine: 4,
				textResolved: false,
			},
		},
		components: {},
		componentDefinitions: {},
	} satisfies CmsManifest

	// Reset toast state between tests so assertions on toasts aren't leaky
	signals.toasts.value = []
	_resetToastThrottles()
	;(global as any).fetch = async (url: string | Request) => {
		const urlStr = url.toString()
		// Handle both page-specific manifest (/index.json) and global manifest (/cms-manifest.json)
		if (urlStr.includes('/cms-manifest.json') || urlStr.includes('/index.json')) {
			return new Response(JSON.stringify(mockManifestData), {
				status: 200,
				headers: { 'Content-Type': 'application/json' },
			})
		}
		return new Response('Not found', { status: 404 })
	}
})

afterEach(() => {
	document.body.innerHTML = ''
})

test('startEditMode disables all links on page', async () => {
	document.body.innerHTML = `
    <a href="/page1">Link 1</a>
    <a href="/page2">Link 2</a>
    <div data-cms-id="test-id-1">Editable content</div>
  `

	const onStateChange = () => {}
	await startEditMode(mockConfig, onStateChange)

	const links = document.querySelectorAll('a')
	expect(links.length).toBe(2)
	links.forEach(link => {
		expect(link.hasAttribute('data-cms-disabled')).toBe(true)
	})
})

test('stopEditMode re-enables all links', async () => {
	document.body.innerHTML = `
    <a href="/page1">Link 1</a>
    <div data-cms-id="test-id-1">Editable content</div>
  `

	const onStateChange = () => {}

	await startEditMode(mockConfig, onStateChange)

	const linkBeforeStop = document.querySelector('a')!
	expect(linkBeforeStop.hasAttribute('data-cms-disabled')).toBe(true)

	stopEditMode(onStateChange)

	const linkAfterStop = document.querySelector('a')!
	expect(linkAfterStop.hasAttribute('data-cms-disabled')).toBe(false)
})

test('disabled links prevent navigation in edit mode', async () => {
	document.body.innerHTML = `
    <a href="/test-page">Test Link</a>
    <div data-cms-id="test-id-1">Editable content</div>
  `

	const onStateChange = () => {}

	await startEditMode(mockConfig, onStateChange)

	const link = document.querySelector('a')!
	let defaultPrevented = false

	const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
	Object.defineProperty(clickEvent, 'preventDefault', {
		value: () => {
			defaultPrevented = true
		},
	})

	link.dispatchEvent(clickEvent)
	expect(defaultPrevented).toBe(true)
})

test('links work normally after exiting edit mode', async () => {
	document.body.innerHTML = `
    <a href="/test-page">Test Link</a>
    <div data-cms-id="test-id-1">Editable content</div>
  `

	const onStateChange = () => {}

	await startEditMode(mockConfig, onStateChange)
	stopEditMode(onStateChange)

	const link = document.querySelector('a')!
	expect(link.hasAttribute('data-cms-disabled')).toBe(false)
})

test('startEditMode makes cms elements editable', async () => {
	document.body.innerHTML = `
    <div data-cms-id="test-id-1">Content 1</div>
    <div data-cms-id="test-id-2">Content 2</div>
  `

	const onStateChange = () => {}

	await startEditMode(mockConfig, onStateChange)

	const el1 = document.querySelector('[data-cms-id="test-id-1"]') as HTMLElement
	const el2 = document.querySelector('[data-cms-id="test-id-2"]') as HTMLElement

	expect(el1.contentEditable).toBe('true')
	expect(el2.contentEditable).toBe('true')
})

test('stopEditMode makes cms elements non-editable', async () => {
	document.body.innerHTML = `
    <div data-cms-id="test-id-1">Content 1</div>
  `

	const onStateChange = () => {}

	await startEditMode(mockConfig, onStateChange)

	const elBefore = document.querySelector('[data-cms-id="test-id-1"]') as HTMLElement
	expect(elBefore.contentEditable).toBe('true')

	stopEditMode(onStateChange)

	const elAfter = document.querySelector('[data-cms-id="test-id-1"]') as HTMLElement
	expect(elAfter.contentEditable).toBe('false')
})

test('startEditMode skips elements not in manifest', async () => {
	document.body.innerHTML = `
    <div data-cms-id="test-id-1">In manifest</div>
    <div data-cms-id="not-in-manifest">Not in manifest</div>
  `

	const onStateChange = () => {}

	await startEditMode(mockConfig, onStateChange)

	const inManifest = document.querySelector('[data-cms-id="test-id-1"]') as HTMLElement
	const notInManifest = document.querySelector('[data-cms-id="not-in-manifest"]') as HTMLElement

	expect(inManifest.contentEditable).toBe('true')
	expect(notInManifest.contentEditable).toBe('false')
})

test('edit mode works with links inside cms elements', async () => {
	document.body.innerHTML = `
    <div data-cms-id="test-id-1">
      Content with <a href="/link">a link</a> inside
    </div>
  `

	const onStateChange = () => {}

	await startEditMode(mockConfig, onStateChange)

	const link = document.querySelector('a')!
	expect(link.hasAttribute('data-cms-disabled')).toBe(true)

	// Link inside editable element should still be disabled
	let defaultPrevented = false
	const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
	Object.defineProperty(clickEvent, 'preventDefault', {
		value: () => {
			defaultPrevented = true
		},
	})

	link.dispatchEvent(clickEvent)
	expect(defaultPrevented).toBe(true)
})

test('multiple start/stop cycles work correctly', async () => {
	document.body.innerHTML = `
    <a href="/page">Link</a>
    <div data-cms-id="test-id-1">Content</div>
  `

	const onStateChange = () => {}

	const link = document.querySelector('a')!

	// First cycle
	await startEditMode(mockConfig, onStateChange)
	expect(link.hasAttribute('data-cms-disabled')).toBe(true)

	stopEditMode(onStateChange)
	expect(link.hasAttribute('data-cms-disabled')).toBe(false)

	// Second cycle
	await startEditMode(mockConfig, onStateChange)
	expect(link.hasAttribute('data-cms-disabled')).toBe(true)

	stopEditMode(onStateChange)
	expect(link.hasAttribute('data-cms-disabled')).toBe(false)
})

test('startEditMode handles page with no links', async () => {
	document.body.innerHTML = `
    <div data-cms-id="test-id-1">Content without links</div>
    <p>Just text</p>
  `

	const onStateChange = () => {}

	// Should not throw error
	await startEditMode(mockConfig, onStateChange)

	const cmsEl = document.querySelector('[data-cms-id="test-id-1"]') as HTMLElement
	expect(cmsEl.contentEditable).toBe('true')
})

test('startEditMode handles page with many links', async () => {
	const linksHtml = Array.from({ length: 100 }, (_, i) => `<a href="/page${i}">Link ${i}</a>`).join('\n')

	document.body.innerHTML = `
    ${linksHtml}
    <div data-cms-id="test-id-1">Content</div>
  `

	const onStateChange = () => {}

	await startEditMode(mockConfig, onStateChange)

	const links = document.querySelectorAll('a')
	expect(links.length).toBe(100)
	links.forEach(link => {
		expect(link.hasAttribute('data-cms-disabled')).toBe(true)
	})
})

test('startEditMode locks elements whose manifest entry has no source path', async () => {
	document.body.innerHTML = `
    <div data-cms-id="test-id-1">Editable content</div>
    <div data-cms-id="no-source-id">No source path</div>
  `

	await startEditMode(mockConfig, () => {})

	const editable = document.querySelector('[data-cms-id="test-id-1"]') as HTMLElement
	const locked = document.querySelector('[data-cms-id="no-source-id"]') as HTMLElement

	expect(editable.contentEditable).toBe('true')
	expect(editable.hasAttribute('data-cms-locked')).toBe(false)

	expect(locked.contentEditable).toBe('false')
	expect(locked.getAttribute('data-cms-locked')).toBe('true')
})

test('clicking a locked element shows a toast explaining why it is not editable', async () => {
	document.body.innerHTML = `
    <div data-cms-id="no-source-id">No source path</div>
  `

	await startEditMode(mockConfig, () => {})

	const locked = document.querySelector('[data-cms-id="no-source-id"]') as HTMLElement
	expect(signals.toasts.value).toHaveLength(0)

	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))

	expect(signals.toasts.value).toHaveLength(1)
	expect(signals.toasts.value[0]!.message).toContain("can't be edited")
})

test('an image without a source is locked, and a click says why instead of opening the media library', async () => {
	document.body.innerHTML = '<img data-cms-id="no-source-id" data-cms-img src="/garden.jpg" alt="Garden">'

	await startEditMode(mockConfig, () => {})
	document.querySelector('img')!.dispatchEvent(new MouseEvent('click', { bubbles: true }))

	expect(signals.isMediaLibraryOpen.value).toBe(false)
	expect(signals.toasts.value).toHaveLength(1)
})

test('locked-element toast is throttled across rapid clicks', async () => {
	document.body.innerHTML = `
    <div data-cms-id="no-source-id">No source path</div>
  `

	await startEditMode(mockConfig, () => {})

	const locked = document.querySelector('[data-cms-id="no-source-id"]') as HTMLElement
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))

	// Throttling coalesces the burst into a single toast so the user isn't spammed.
	expect(signals.toasts.value).toHaveLength(1)
})

test('stopEditMode clears the locked attribute', async () => {
	document.body.innerHTML = `
    <div data-cms-id="no-source-id">No source path</div>
  `

	await startEditMode(mockConfig, () => {})
	const locked = document.querySelector('[data-cms-id="no-source-id"]') as HTMLElement
	expect(locked.getAttribute('data-cms-locked')).toBe('true')

	stopEditMode(() => {})
	expect(locked.hasAttribute('data-cms-locked')).toBe(false)
})

test('an entry whose text was never located is not typeable, but stays selectable', async () => {
	document.body.innerHTML = `
    <p data-cms-id="unresolved-text-id">Text the source finder never located</p>
    <p data-cms-id="no-source-id">Text with no source path</p>
    <p data-cms-id="test-id-1">Editable content</p>
  `

	await startEditMode(mockConfig, () => {})

	const unresolved = document.querySelector('[data-cms-id="unresolved-text-id"]')!
	const noSource = document.querySelector('[data-cms-id="no-source-id"]')!
	const editable = document.querySelector('[data-cms-id="test-id-1"]')!

	// Typing would only fail on save — but its attributes and colour classes are
	// written from the opening tag and still work, so it must not be locked out of
	// selection the way an entry with no source path at all is.
	expect(unresolved.getAttribute('contenteditable')).not.toBe('true')
	expect(unresolved.hasAttribute('data-cms-locked')).toBe(false)
	expect(noSource.getAttribute('data-cms-locked')).toBe('true')
	expect(editable.hasAttribute('data-cms-locked')).toBe(false)
})

/** Answer manifest requests with `entries`, and a `locate=<id>` request with `located` merged in. */
function serveManifest(located: Record<string, CmsManifest['entries'][string]>): string[] {
	const requests: string[] = []
	const entries: CmsManifest['entries'] = {
		'test-id-1': { id: 'test-id-1', tag: 'p', text: 'Editable content', sourcePath: '/test/path1.md', sourceLine: 1 },
		'no-source-id': { id: 'no-source-id', tag: 'p', text: 'Text with no source path' },
	}
	const respond = async (input: RequestInfo | URL): Promise<Response> => {
		const urlStr = input instanceof Request ? input.url : input.toString()
		requests.push(urlStr)
		const locate = new URL(urlStr, 'http://localhost').searchParams.get('locate')
		return Response.json({ entries: locate ? { ...entries, ...located } : entries, components: {}, componentDefinitions: {} })
	}
	spyOn(globalThis, 'fetch').mockImplementation(Object.assign(respond, { preconnect: fetch.preconnect }))
	return requests
}

function lockedElement(): HTMLElement {
	const el = document.querySelector('[data-cms-id="no-source-id"]')
	if (!(el instanceof HTMLElement)) throw new Error('No locked element')
	return el
}

async function settle(): Promise<void> {
	for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
}

test('clicking a locked element has the server locate it, then makes it editable without restarting edit mode', async () => {
	const requests = serveManifest({
		'no-source-id': { id: 'no-source-id', tag: 'p', text: 'Text with no source path', sourcePath: 'src/data/site.ts', sourceLine: 1 },
	})
	document.body.innerHTML = `
    <p data-cms-id="test-id-1">Editable content</p>
    <p data-cms-id="no-source-id">Text with no source path</p>
  `
	await startEditMode(mockConfig, () => {})
	signals.openAttributeEditor('test-id-1', new DOMRect())

	const locked = lockedElement()
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))
	await settle()

	// One search for both clicks, asked for this entry.
	expect(requests.filter(url => url.includes('locate=no-source-id'))).toHaveLength(1)
	expect(locked.hasAttribute('data-cms-locked')).toBe(false)
	expect(locked.contentEditable).toBe('true')
	expect(signals.pendingChanges.value.has('no-source-id')).toBe(true)
	// Only that element was wired: the session and its open dialog are as they were.
	expect(signals.isEditing.value).toBe(true)
	expect(signals.isAttributeEditorOpen.value).toBe(true)

	// The click listener of the lock outlives it, and does nothing once the element is editable.
	signals.toasts.value = []
	_resetToastThrottles()
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))
	expect(signals.toasts.value).toHaveLength(0)
})

test('a locked element the server cannot locate stays locked', async () => {
	serveManifest({})
	document.body.innerHTML = `<p data-cms-id="no-source-id">Text with no source path</p>`
	await startEditMode(mockConfig, () => {})

	const locked = lockedElement()
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))
	await settle()

	expect(locked.getAttribute('data-cms-locked')).toBe('true')
	expect(locked.contentEditable).toBe('false')
})

test('a search that ends after edit mode stopped leaves the element alone', async () => {
	serveManifest({
		'no-source-id': { id: 'no-source-id', tag: 'p', text: 'Text with no source path', sourcePath: 'src/data/site.ts', sourceLine: 1 },
	})
	document.body.innerHTML = `<p data-cms-id="no-source-id">Text with no source path</p>`
	await startEditMode(mockConfig, () => {})

	const locked = lockedElement()
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))
	stopEditMode(() => {})
	await settle()

	expect(signals.isEditing.value).toBe(false)
	expect(locked.contentEditable).not.toBe('true')
})

test('a click after edit mode restarted searches again, though the previous session left its search unfinished', async () => {
	const requests = serveManifest({
		'no-source-id': { id: 'no-source-id', tag: 'p', text: 'Text with no source path', sourcePath: 'src/data/site.ts', sourceLine: 1 },
	})
	document.body.innerHTML = `<p data-cms-id="no-source-id">Text with no source path</p>`
	await startEditMode(mockConfig, () => {})
	lockedElement().dispatchEvent(new MouseEvent('click', { bubbles: true }))
	stopEditMode(() => {})

	await startEditMode(mockConfig, () => {})
	const locked = lockedElement()
	locked.dispatchEvent(new MouseEvent('click', { bubbles: true }))
	await settle()

	expect(requests.filter(url => url.includes('locate=no-source-id'))).toHaveLength(2)
	expect(locked.hasAttribute('data-cms-locked')).toBe(false)
	expect(locked.contentEditable).toBe('true')
})

test('in edit mode a card link opens the media library for its image and edits its title, and navigates again after', async () => {
	const manifest: CmsManifest = {
		entries: {
			'card-img': { id: 'card-img', tag: 'img', text: '', sourcePath: 'src/components/Card.astro', sourceLine: 3 },
			'card-title': { id: 'card-title', tag: 'h3', text: 'Post title', sourcePath: 'src/components/Card.astro', sourceLine: 4 },
		},
		components: {},
		componentDefinitions: {},
	}
	spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => Response.json(manifest), { preconnect: fetch.preconnect }))
	document.body.innerHTML = `
    <a href="/blog/post" class="card">
      <img data-cms-id="card-img" data-cms-img src="/cover.jpg" alt="Cover">
      <h3 data-cms-id="card-title">Post title</h3>
    </a>
  `
	const link = document.querySelector('a')!
	const img = document.querySelector('img')!
	const title = document.querySelector('h3')!
	let siteHandlerRan = 0
	link.addEventListener('click', () => siteHandlerRan++)
	const click = (el: Element) => {
		const event = new MouseEvent('click', { bubbles: true, cancelable: true })
		el.dispatchEvent(event)
		return event.defaultPrevented
	}

	await startEditMode(mockConfig, () => {})
	try {
		expect(click(img)).toBe(true)
		expect(signals.isMediaLibraryOpen.value).toBe(true)
		signals.resetMediaLibraryState()

		expect(click(title)).toBe(true)
		expect(title.contentEditable).toBe('true')
		expect(signals.isMediaLibraryOpen.value).toBe(false)
		expect(siteHandlerRan).toBe(0)
	} finally {
		stopEditMode(() => {})
	}

	expect(click(title)).toBe(false)
	expect(click(img)).toBe(false)
	expect(siteHandlerRan).toBe(2)
	expect(img.hasAttribute('data-cms-click')).toBe(false)
})

test('in edit mode a link, button or island in a markdown body opens the markdown editor, and the page handlers there do not run', async () => {
	const requests: string[] = []
	const manifest: CmsManifest = {
		entries: {
			'post-body': {
				id: 'post-body',
				tag: 'div',
				text: '',
				sourcePath: 'src/content/blog/post.mdx',
				sourceLine: 1,
				contentPath: 'src/content/blog/post.mdx',
			},
		},
		components: {},
		componentDefinitions: {},
	}
	spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
		requests.push(input instanceof Request ? input.url : input.toString())
		return Response.json(manifest)
	}, { preconnect: fetch.preconnect }))
	document.body.innerHTML = `
    <div data-cms-id="post-body" data-cms-markdown>
      <p>Read <a href="/elsewhere">elsewhere</a>.</p>
      <div class="island-root"><button type="button">Go</button><span role="link">Docs</span></div>
    </div>
  `
	const pageHandlers: string[] = []
	const button = document.querySelector('button')!
	button.addEventListener('click', () => pageHandlers.push('button'))
	document.querySelector('.island-root')!.addEventListener('click', () => pageHandlers.push('island root'))
	document.querySelector('a')!.addEventListener('click', () => pageHandlers.push('link'))

	await startEditMode(mockConfig, () => {})
	try {
		for (const target of [button, document.querySelector('[role="link"]')!, document.querySelector('a')!]) {
			const before = requests.length
			const event = new MouseEvent('click', { bubbles: true, cancelable: true })
			target.dispatchEvent(event)
			expect(event.defaultPrevented).toBe(true)
			// The markdown handler starts by fetching the manifest again.
			expect(requests.length).toBeGreaterThan(before)
		}
		expect(pageHandlers).toEqual([])
	} finally {
		stopEditMode(() => {})
	}
})

test('an entry opened by a click on its text has the types of its fields', async () => {
	const posts = {
		name: 'posts',
		label: 'Posts',
		path: 'src/content/posts',
		entryCount: 1,
		fields: [{ name: 'rating', type: 'number' as const, required: false }],
		fileExtension: 'md' as const,
	}
	const body = { id: 'body', tag: 'div', text: '', sourcePath: 'src/content/posts/a.md', sourceLine: 1, contentPath: 'src/content/posts/a.md' }
	const manifest: CmsManifest = {
		entries: { body: { ...body, collectionName: 'posts', collectionSlug: 'a' } },
		components: {},
		componentDefinitions: {},
		collectionDefinitions: { posts },
	}
	spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : input.toString()
		if (!url.includes('/markdown/content')) return Response.json(manifest)
		return Response.json({ content: 'Text', frontmatter: { rating: 4 }, filePath: body.contentPath })
	}, { preconnect: fetch.preconnect }))
	document.body.innerHTML = '<div data-cms-id="body" data-cms-markdown><p>Text</p></div>'
	await startEditMode(mockConfig, () => {})
	try {
		document.querySelector('p')!.click()
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(signals.isMarkdownEditorOpen.value).toBe(true)
		expect(signals.markdownEditorState.value.collectionDefinition).toEqual(posts)
	} finally {
		stopEditMode(() => {})
	}
})

test('an image without a certain source opens no library and says why, through the overlay too', async () => {
	document.body.innerHTML = '<img src="/a.jpg" data-cms-id="no-source-id" data-cms-img="true">'
	const image = document.querySelector('img')!
	await startEditMode(mockConfig, () => {})
	try {
		pickImageReplacement(image, 'no-source-id')
		expect(signals.mediaLibraryState.value.isOpen).toBe(false)
		expect(signals.toasts.value.map(({ message }) => message)).toEqual([STRINGS.editor.lockedImage])
	} finally {
		stopEditMode(() => {})
	}
})

test('in edit mode a locked link says why it cannot be edited, and its own page handlers do not run', async () => {
	// A nav item from data the source finder could not place; an island hydrated a handler on it earlier.
	document.body.innerHTML = `<nav><a href="/team" data-cms-id="no-source-id">Text with no source path</a></nav>`
	const link = document.querySelector('a')!
	const pageHandlers: string[] = []
	link.addEventListener('click', () => pageHandlers.push('link'))
	document.querySelector('nav')!.addEventListener('click', () => pageHandlers.push('nav'))
	await startEditMode(mockConfig, () => {})
	try {
		const event = new MouseEvent('click', { bubbles: true, cancelable: true })
		link.dispatchEvent(event)
		expect(event.defaultPrevented).toBe(true)
		expect(pageHandlers).toEqual([])
		expect(signals.toasts.value).toHaveLength(1)
	} finally {
		stopEditMode(() => {})
	}
})

test('in edit mode a locked text in a link says why it cannot be edited, and the link does not navigate', async () => {
	document.body.innerHTML = `<a href="/team"><span data-cms-id="no-source-id">Text with no source path</span></a>`
	let siteHandlerRan = false
	document.querySelector('a')!.addEventListener('click', () => {
		siteHandlerRan = true
	})
	await startEditMode(mockConfig, () => {})
	try {
		const event = new MouseEvent('click', { bubbles: true, cancelable: true })
		document.querySelector('span')!.dispatchEvent(event)
		expect(event.defaultPrevented).toBe(true)
		expect(siteHandlerRan).toBe(false)
		expect(signals.toasts.value).toHaveLength(1)
	} finally {
		stopEditMode(() => {})
	}
})
