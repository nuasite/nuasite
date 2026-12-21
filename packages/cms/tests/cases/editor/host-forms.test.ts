import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { handleHostFormMessage, isHostFormMessage, isHostFormRunning } from '../../../src/editor/host-forms'
import { confirmDialogState, isSaving, pendingSeoChanges, setFeatures, setManifest } from '../../../src/editor/signals'
import type { CmsInboundMessage, CmsManifest, PageSeoData } from '../../../src/types'

// A host with its own page and SEO forms sends requests; the editor calls the site's dev server as its
// dialogs do and answers. The dev server is stubbed: these tests check what the editor sends and replies.

const SEO: PageSeoData = {
	title: { id: 'seo-title', content: 'Home', sourcePath: 'src/pages/index.astro', sourceLine: 4, sourceSnippet: '<title>Home</title>' },
	canonical: {
		id: 'seo-canonical',
		href: 'https://example.com/',
		sourcePath: 'src/pages/index.astro',
		sourceLine: 5,
		sourceSnippet: '<link rel="canonical" href="https://example.com/">',
	},
}

const MANIFEST = {
	entries: {},
	components: {},
	componentDefinitions: {},
	pages: [{ pathname: '/' }, { pathname: '/news' }],
	seo: SEO,
} as unknown as CmsManifest

type Call = { method: string; path: string; body?: Record<string, unknown> }
let calls: Call[] = []
/** What the stub's `/page/*` endpoints answer, by path. */
let answers: Record<string, { status?: number; body: unknown }> = {}
const originalFetch = globalThis.fetch
const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')

/** Point the editor at another page, as a navigation does. */
const setPageUrl = (url: string) => Object.defineProperty(window, 'location', { value: new URL(url), configurable: true, writable: true })

beforeAll(() => {
	setPageUrl('http://localhost/')
})

afterAll(() => {
	if (originalLocation) Object.defineProperty(window, 'location', originalLocation)
})

beforeEach(() => {
	calls = []
	answers = {}
	setManifest(MANIFEST)
	setFeatures({ inlineEditing: true })
	isSaving.value = false
	confirmDialogState.value = { ...confirmDialogState.value, isOpen: false }
	pendingSeoChanges.value = new Map()
	globalThis.fetch = Object.assign(
		async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), 'http://localhost')
			const method = init?.method ?? 'GET'
			const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
			calls.push({ method, path: url.pathname + url.search, body })
			if (method === 'HEAD') return new Response(null, { status: 200 })
			const key = Object.keys(answers).find(path => url.pathname.endsWith(path))
			const answer = key ? answers[key] : { body: {} }
			return Response.json(answer?.body, { status: answer?.status ?? 200 })
		},
		{ preconnect: () => {} },
	)
})

afterEach(() => {
	globalThis.fetch = originalFetch
})

const send = (msg: unknown) => handleHostFormMessage(msg as CmsInboundMessage)
const posts = () => calls.filter(call => call.method === 'POST')

test('only the host-form requests are handled here', () => {
	expect(isHostFormMessage({ type: 'cms-create-page' } as CmsInboundMessage)).toBe(true)
	expect(isHostFormMessage({ type: 'cms-set-seo' } as CmsInboundMessage)).toBe(true)
	expect(isHostFormMessage({ type: 'cms-save' } as CmsInboundMessage)).toBe(false)
})

test('the host gets the layouts and a slug check, with its request id', async () => {
	answers['/page/layouts'] = { body: { layouts: [{ name: 'Base', path: 'src/layouts/Base.astro' }] } }
	expect(await send({ type: 'cms-get-layouts', requestId: 'r1' })).toEqual({
		type: 'cms-layouts',
		requestId: 'r1',
		layouts: [{ name: 'Base', path: 'src/layouts/Base.astro' }],
	})
	answers['/page/check-slug'] = { body: { exists: true } }
	expect(await send({ type: 'cms-check-slug', slug: 'Blog/Nový Článek' })).toEqual({
		type: 'cms-slug-checked',
		slug: 'Blog/Nový Článek',
		normalized: 'blog/novy-clanek',
		exists: true,
	})
})

test('a server that cannot answer is reported, and a failed slug check is not "free"', async () => {
	answers['/page/layouts'] = { status: 500, body: {} }
	expect(await send({ type: 'cms-get-layouts', requestId: 'r1' })).toMatchObject({ type: 'cms-layouts', requestId: 'r1', layouts: [], code: 'failed' })
	answers['/page/check-slug'] = { status: 500, body: {} }
	expect(await send({ type: 'cms-check-slug', slug: 'news', requestId: 'r2' })).toMatchObject({
		type: 'cms-slug-checked',
		requestId: 'r2',
		normalized: 'news',
		code: 'failed',
	})
	globalThis.fetch = Object.assign(async () => Promise.reject(new TypeError('Failed to fetch')), { preconnect: () => {} })
	expect(await send({ type: 'cms-get-layouts' })).toMatchObject({ layouts: [], code: 'failed', error: 'Failed to fetch' })
	expect(await send({ type: 'cms-check-slug', slug: 'news' })).toMatchObject({ code: 'failed', error: 'Failed to fetch' })
})

test('a new page is created, and the answer waits until it responds', async () => {
	answers['/page/layouts'] = { body: { layouts: [{ name: 'Base', path: 'src/layouts/Base.astro' }] } }
	answers['/page/create'] = { body: { success: true, url: '/blog/novy', slug: 'blog/novy' } }
	const reply = await send({ type: 'cms-create-page', title: ' Nový ', slug: 'blog/novy', layoutPath: 'src/layouts/Base.astro', requestId: 'c1' })
	expect(reply).toEqual({ type: 'cms-page-result', action: 'create', requestId: 'c1', success: true, url: '/blog/novy' })
	expect(posts()[0]?.body).toEqual({ title: 'Nový', slug: 'blog/novy', layoutPath: 'src/layouts/Base.astro' })
	expect(calls.some(call => call.method === 'HEAD' && call.path === '/blog/novy')).toBe(true)
})

test('a taken address comes back as exists, a malformed request as invalid, without a server call', async () => {
	answers['/page/create'] = { status: 400, body: { success: false, error: 'Page already exists: src/pages/news.astro' } }
	expect(await send({ type: 'cms-create-page', title: 'News' })).toMatchObject({ success: false, code: 'exists' })
	calls = []
	expect(await send({ type: 'cms-create-page', title: '' })).toMatchObject({ success: false, code: 'invalid' })
	expect(await send({ type: 'cms-create-page', title: 'X', layoutPath: '../../etc/passwd' })).toMatchObject({ success: false, code: 'invalid' })
	expect(calls).toEqual([])
})

test('layoutPath null asks the server for a page with no layout', async () => {
	answers['/page/create'] = { body: { success: true, url: '/plain', slug: 'plain' } }
	expect(await send({ type: 'cms-create-page', title: 'Plain', layoutPath: null })).toMatchObject({ success: true, url: '/plain' })
	expect(posts()[0]?.body).toEqual({ title: 'Plain', slug: '', layoutPath: null })
	expect(calls.some(call => call.path.endsWith('/page/layouts'))).toBe(false)
})

test('a layout the site does not list is refused, so no page imports a missing file', async () => {
	answers['/page/layouts'] = { body: { layouts: [{ name: 'Base', path: 'src/layouts/Base.astro' }] } }
	expect(await send({ type: 'cms-create-page', title: 'X', layoutPath: 'src/layouts/Missing.astro' })).toMatchObject({
		success: false,
		code: 'invalid',
	})
	expect(posts()).toEqual([])
})

test("a copy is made only of one of the site's pages, the one in the frame by default", async () => {
	answers['/page/duplicate'] = { body: { success: true, url: '/home-copy' } }
	expect(await send({ type: 'cms-duplicate-page', slug: 'home-copy', createRedirect: true })).toMatchObject({ success: true, url: '/home-copy' })
	expect(posts()[0]?.body).toEqual({ sourcePagePath: '/', slug: 'home-copy', createRedirect: true })
	calls = []
	expect(await send({ type: 'cms-duplicate-page', slug: 'x', source: '/secret' })).toMatchObject({ success: false, code: 'not-found' })
	expect(await send({ type: 'cms-duplicate-page', slug: 'x', source: '//evil.example/' })).toMatchObject({ success: false, code: 'not-found' })
	expect(posts()).toEqual([])
})

test('delete always takes the page in the frame, and a redirect only to a path on the site', async () => {
	answers['/page/delete'] = { body: { success: true } }
	expect(await send({ type: 'cms-delete-page', pathname: '/', redirectTo: '/news', pagePath: '/news' })).toEqual({
		type: 'cms-page-result',
		action: 'delete',
		success: true,
		url: '/news',
	})
	expect(posts()[0]?.body).toEqual({ pagePath: '/', createRedirect: true, redirectTo: '/news' })
	expect(await send({ type: 'cms-delete-page', pathname: '/' })).toMatchObject({ success: true, url: '/' })
	calls = []
	// `/\evil.example` is `//evil.example` to a browser.
	for (const redirectTo of ['https://evil.example/', '/\\evil.example', '/a b', '/a\u0001b']) {
		expect(await send({ type: 'cms-delete-page', pathname: '/', redirectTo })).toMatchObject({ success: false, code: 'invalid' })
	}
	expect(posts()).toEqual([])
})

test('a delete or SEO change meant for another page than the one in the frame is refused', async () => {
	answers['/page/delete'] = { body: { success: true } }
	answers['/update'] = { body: { updated: 1 } }
	// The host's confirm was for /news; the frame has moved on to /.
	expect(await send({ type: 'cms-delete-page', pathname: '/news' })).toMatchObject({ success: false, code: 'page-changed' })
	expect(await send({ type: 'cms-set-seo', pathname: '/news', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({
		success: false,
		code: 'page-changed',
	})
	expect(await send({ type: 'cms-delete-page' })).toMatchObject({ success: false, code: 'invalid' })
	expect(await send({ type: 'cms-set-seo', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({ success: false, code: 'invalid' })
	expect(posts()).toEqual([])
	// A trailing slash is the same page.
	setPageUrl('http://localhost/news/')
	try {
		expect(await send({ type: 'cms-delete-page', pathname: '/news' })).toMatchObject({ success: true })
		expect(posts()[0]?.body).toMatchObject({ pagePath: '/news/' })
	} finally {
		setPageUrl('http://localhost/')
	}
})

test('page operations are refused while saving and where the page does not offer them', async () => {
	isSaving.value = true
	expect(await send({ type: 'cms-create-page', title: 'X' })).toMatchObject({ success: false, code: 'busy' })
	isSaving.value = false
	setFeatures({ inlineEditing: false })
	expect(await send({ type: 'cms-delete-page', pathname: '/' })).toMatchObject({ success: false, code: 'unavailable' })
	expect(await send({ type: 'cms-set-seo', pathname: '/', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({
		success: false,
		code: 'unavailable',
	})
	expect(posts()).toEqual([])
})

test('writes wait while an editor dialog is open or the SEO dialog has unsaved changes', async () => {
	// The markdown editor or a dialog may hold unsaved input for the page a delete would remove.
	confirmDialogState.value = { ...confirmDialogState.value, isOpen: true }
	expect(await send({ type: 'cms-delete-page', pathname: '/' })).toMatchObject({ success: false, code: 'busy' })
	expect(await send({ type: 'cms-create-page', title: 'X' })).toMatchObject({ success: false, code: 'busy' })
	expect(await send({ type: 'cms-set-seo', pathname: '/', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({ code: 'busy' })
	confirmDialogState.value = { ...confirmDialogState.value, isOpen: false }
	// A pending SEO change still holds the old title as its original value.
	pendingSeoChanges.value = new Map([['seo-title', { id: 'seo-title', originalValue: 'Home', newValue: 'Draft', isDirty: true }]])
	expect(await send({ type: 'cms-set-seo', pathname: '/', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({ code: 'busy' })
	expect(posts()).toEqual([])
})

test('while one request runs it is reported as running, and another is refused', async () => {
	let release = () => {}
	const held = new Promise<void>(resolve => {
		release = resolve
	})
	globalThis.fetch = Object.assign(async () => {
		await held
		return Response.json({ success: true })
	}, { preconnect: () => {} })
	const running = send({ type: 'cms-delete-page', pathname: '/' })
	expect(isHostFormRunning()).toBe(true)
	expect(await send({ type: 'cms-create-page', title: 'X' })).toMatchObject({ success: false, code: 'busy' })
	release()
	expect(await running).toMatchObject({ success: true })
	expect(isHostFormRunning()).toBe(false)
})

test('SEO changes are written at their source, and the answer carries the new values', async () => {
	answers['/update'] = { body: { updated: 2 } }
	const reply = await send({
		type: 'cms-set-seo',
		pathname: '/',
		requestId: 's1',
		changes: [{ id: 'seo-title', value: 'Domů' }, { id: 'seo-canonical', value: 'https://example.com/home' }],
	})
	expect(posts()[0]?.body?.changes).toEqual([
		{
			cmsId: 'seo-title',
			newValue: 'Domů',
			originalValue: 'Home',
			sourcePath: 'src/pages/index.astro',
			sourceLine: 4,
			sourceSnippet: '<title>Home</title>',
		},
		{
			cmsId: 'seo-canonical',
			newValue: 'https://example.com/home',
			originalValue: 'https://example.com/',
			sourcePath: 'src/pages/index.astro',
			sourceLine: 5,
			sourceSnippet: '<link rel="canonical" href="https://example.com/">',
		},
	])
	expect(reply).toMatchObject({ type: 'cms-seo-result', requestId: 's1', success: true, updated: 2 })
	if (reply?.type !== 'cms-seo-result') throw new Error('no SEO result')
	expect(reply.seo?.title?.content).toBe('Domů')
	expect(reply.seo?.canonical?.href).toBe('https://example.com/home')
	// The manifest the editor holds is not changed: the page reloads with the new source.
	expect(SEO.title?.content).toBe('Home')
})

test('an SEO tag the page does not have is not added, and server errors come back', async () => {
	const missing = await send({ type: 'cms-set-seo', pathname: '/', changes: [{ id: 'seo-robots', value: 'noindex' }] })
	expect(missing).toMatchObject({ success: false, code: 'not-found' })
	expect(await send({ type: 'cms-set-seo', pathname: '/', changes: [] })).toMatchObject({ success: false, code: 'invalid' })
	// A computed title (`<title>{title}</title>` in a layout) has no source text to replace.
	setManifest({ ...MANIFEST, seo: { title: { ...SEO.title!, sourcePath: '' } } } as unknown as CmsManifest)
	expect(await send({ type: 'cms-set-seo', pathname: '/', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({
		success: false,
		code: 'unavailable',
	})
	setManifest(MANIFEST)
	expect(posts()).toEqual([])
	answers['/update'] = { body: { updated: 0, errors: [{ cmsId: 'seo-title', error: 'Snippet not found' }] } }
	expect(await send({ type: 'cms-set-seo', pathname: '/', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({
		success: false,
		code: 'failed',
		errors: ['Snippet not found'],
	})
})
