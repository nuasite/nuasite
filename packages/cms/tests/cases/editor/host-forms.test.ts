import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { handleHostFormMessage, isHostFormMessage } from '../../../src/editor/host-forms'
import { isSaving, setFeatures, setManifest } from '../../../src/editor/signals'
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

beforeAll(() => {
	Object.defineProperty(window, 'location', { value: new URL('http://localhost/'), configurable: true, writable: true })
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

test('a new page is created, and the answer waits until it responds', async () => {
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

test('a copy is made only of one of the site\'s pages, the one in the frame by default', async () => {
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
	expect(await send({ type: 'cms-delete-page', redirectTo: '/news', pagePath: '/news' })).toEqual({
		type: 'cms-page-result',
		action: 'delete',
		success: true,
		url: '/news',
	})
	expect(posts()[0]?.body).toEqual({ pagePath: '/', createRedirect: true, redirectTo: '/news' })
	expect(await send({ type: 'cms-delete-page' })).toMatchObject({ success: true, url: '/' })
	calls = []
	expect(await send({ type: 'cms-delete-page', redirectTo: 'https://evil.example/' })).toMatchObject({ success: false, code: 'invalid' })
	expect(posts()).toEqual([])
})

test('page operations are refused while saving and where the page does not offer them', async () => {
	isSaving.value = true
	expect(await send({ type: 'cms-create-page', title: 'X' })).toMatchObject({ success: false, code: 'busy' })
	isSaving.value = false
	setFeatures({ inlineEditing: false })
	expect(await send({ type: 'cms-delete-page' })).toMatchObject({ success: false, code: 'unavailable' })
	expect(await send({ type: 'cms-set-seo', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({ success: false, code: 'unavailable' })
	expect(posts()).toEqual([])
})

test('SEO changes are written at their source, and the answer carries the new values', async () => {
	answers['/update'] = { body: { updated: 2 } }
	const reply = await send({
		type: 'cms-set-seo',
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
	const missing = await send({ type: 'cms-set-seo', changes: [{ id: 'seo-robots', value: 'noindex' }] })
	expect(missing).toMatchObject({ success: false, code: 'not-found' })
	expect(await send({ type: 'cms-set-seo', changes: [] })).toMatchObject({ success: false, code: 'invalid' })
	// A computed title (`<title>{title}</title>` in a layout) has no source text to replace.
	setManifest({ ...MANIFEST, seo: { title: { ...SEO.title!, sourcePath: '' } } } as unknown as CmsManifest)
	expect(await send({ type: 'cms-set-seo', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({ success: false, code: 'unavailable' })
	setManifest(MANIFEST)
	expect(posts()).toEqual([])
	answers['/update'] = { body: { updated: 0, errors: [{ cmsId: 'seo-title', error: 'Snippet not found' }] } }
	expect(await send({ type: 'cms-set-seo', changes: [{ id: 'seo-title', value: 'X' }] })).toMatchObject({
		success: false,
		code: 'failed',
		errors: ['Snippet not found'],
	})
})
