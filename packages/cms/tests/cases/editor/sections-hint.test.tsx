/** @jsxImportSource preact */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { SectionTools } from '../../../src/editor/components/section-tools'
import * as signals from '../../../src/editor/signals'
import { STRINGS } from '../../../src/editor/strings'
import type { CmsManifest } from '../../../src/editor/types'

// A page without sections says so while it is edited, on a site that has sections elsewhere.

const TEXTS = STRINGS.sectionsHint
const sections = [{ type: 'hero', fields: [] }]
const list = { name: 'sections', type: 'array', required: true, sections }
const title = { name: 'title', type: 'text', required: true }
const homeEntry = { slug: 'home', title: 'Slow Glaze', pathname: '/home' }
const home = { name: 'home', label: 'Home page', singleton: true, fields: [title, list], entries: [homeEntry] }
const posts = { name: 'posts', label: 'Posts', fields: [title], entries: [{ slug: 'a', title: 'A', pathname: '/a' }] }

let host: HTMLElement
const realLocation = Object.getOwnPropertyDescriptor(window, 'location')!

async function open(
	collectionDefinitions: Record<string, unknown>,
	options: { locale?: string; page?: string; visible?: boolean } = {},
): Promise<void> {
	const { locale = 'en', page = '<p>Text</p>', visible = true } = options
	await act(() => render(null, host))
	document.body.innerHTML = `${page}<div id="host"></div>`
	host = document.querySelector<HTMLElement>('#host')!
	await act(() => {
		signals.config.value = { ...signals.config.value, locale }
		signals.manifest.value = { entries: {}, components: {}, componentDefinitions: {}, collectionDefinitions } as unknown as CmsManifest
		render(<SectionTools visible={visible} apiBase="/_nua/cms" />, host)
	})
}

const hint = () => host.querySelector('[role="note"]')
const links = () => [...host.querySelectorAll('a')].map(link => [link.getAttribute('href'), link.textContent])

beforeEach(() => {
	Object.defineProperty(window, 'location', { value: new URL('http://site.example/about'), writable: true, configurable: true })
	sessionStorage.clear()
	host = document.createElement('div')
})

afterEach(async () => {
	await act(() => render(null, host))
	signals.resetAllState()
	sessionStorage.clear()
	document.body.innerHTML = ''
	Object.defineProperty(window, 'location', realLocation)
})

test('it says so in the language of the project, and leads to the pages with sections', async () => {
	await open({ home, posts })
	expect(hint()?.textContent).toContain(TEXTS.en.noSections)
	expect(links()).toEqual([['/home', 'Home page']])

	await open({ home, posts }, { locale: 'cs-CZ' })
	expect(hint()?.textContent).toContain(TEXTS.cs.noSections)
})

test('a list of sections inside another field counts too', async () => {
	await open({ home: { ...home, fields: [{ name: 'body', type: 'object', required: true, fields: [list] }] } })
	expect(hint()).not.toBeNull()
})

test('nothing is said on a site without sections, on a page that has them, and out of edit mode', async () => {
	await open({ posts })
	expect(hint()).toBeNull()
	await open({ home }, { page: '<main data-nua-sections data-nua-list="home/home#sections"></main>' })
	expect(hint()).toBeNull()
	await open({ home }, { visible: false })
	expect(hint()).toBeNull()
})

test('pages whose address is not known, drafts and this page are left out', async () => {
	const draft = { slug: 'b', title: 'B', pathname: '/b', draft: true }
	const entries = [{ slug: 'a', title: 'A' }, draft, { slug: 'c', title: 'C', pathname: window.location.pathname }]
	await open({ pages: { name: 'pages', label: 'Pages', fields: [list], entries } })
	expect(hint()?.textContent).toContain(TEXTS.en.noSections)
	expect(hint()?.textContent).not.toContain(TEXTS.en.pages)
	expect(links()).toEqual([])
})

test('an address that leads off the site is no link', async () => {
	const pathnames = ['//other.example/x', '/\\other.example', 'https://other.example', '/ours']
	const entries = pathnames.map((pathname, at) => ({ slug: `${at}`, title: `Page ${at}`, pathname }))
	await open({ pages: { name: 'pages', label: 'Pages', fields: [list], entries } })
	expect(links()).toEqual([['/ours', 'Page 3']])
})

test('closed, it does not come back on the next page', async () => {
	await open({ home })
	await act(() => host.querySelector('button')!.click())
	expect(hint()).toBeNull()
	await open({ home })
	expect(hint()).toBeNull()
})
