import { parse } from '@astrojs/compiler'
import { type CmsCommit, commitChangeset } from '@nuasite/cms-core'
import {
	createEditorHost,
	type EditorDefinitions,
	type EditorDefinitionsStore,
	type EditorHost,
	type EditorHostOptions,
} from '@nuasite/cms/editor-host'
import { describe, expect, spyOn, test } from 'bun:test'
import { nodeCompileAstro } from '../../src/project/default-node.ts'
import * as sourceFinder from '../../src/source-finder/index.ts'
import type { ComponentInstance, ManifestEntry, PageSeoData } from '../../src/types'
import { generateSourceHash } from '../../src/utils'
import { createMemoryFileSystem, type MemoryFileSystem } from '../utils/memory-fs'

const PAGE = `---
import Card from '../components/Card.astro'
---
<html>
<head><title>Home</title></head>
<body>
<h1>Hello world</h1>
<Card />
</body>
</html>
`

const CARD = `<article>
<h2>Card title</h2>
</article>
`

/**
 * The page above as a host renders it with the Astro compiler's `annotateSourceFile`: every
 * element carries its source file and `line:column`. The files are spelled absolute under `root`.
 */
function renderedPage(root: string, heading = 'Hello world'): string {
	const page = `${root}/src/pages/index.astro`
	const card = `${root}/src/components/Card.astro`
	return `<html><head><title>Home</title></head><body>
<h1 data-astro-source-file="${page}" data-astro-source-loc="7:1">${heading}</h1>
<article data-astro-source-file="${card}" data-astro-source-loc="1:1">
<h2 data-astro-source-file="${card}" data-astro-source-loc="2:1">Card title</h2>
</article>
</body></html>`
}

function project(): MemoryFileSystem {
	return createMemoryFileSystem({ 'src/pages/index.astro': PAGE, 'src/components/Card.astro': CARD })
}

function hostOver(fs: MemoryFileSystem, options: Partial<EditorHostOptions> = {}): Promise<EditorHost> {
	return createEditorHost({ root: '/project', fs, parseAstro: parse, compileAstro: nodeCompileAstro, ...options })
}

interface PageManifest {
	entries: Record<string, ManifestEntry>
	components: Record<string, ComponentInstance>
}

async function fetchJson<T>(host: EditorHost, path: string, init?: RequestInit): Promise<{ status: number; body: T }> {
	const response = await host.fetch(new Request(`http://preview.test${path}`, init))
	if (!response) throw new Error(`The host did not answer ${path}`)
	const body: T = await response.json()
	return { status: response.status, body }
}

function entryWithText(manifest: PageManifest, text: string): ManifestEntry {
	const entry = Object.values(manifest.entries).find(candidate => candidate.text === text)
	if (!entry) throw new Error(`No manifest entry with text "${text}"`)
	return entry
}

/** A text change as the editor sends it; `htmlValue` is the element's markup when it has styled content. */
function textChange(entry: ManifestEntry, newValue: string, htmlValue?: string) {
	if (entry.sourcePath === undefined || entry.sourceLine === undefined || entry.sourceSnippet === undefined) {
		throw new Error(`Entry ${entry.id} has no source location`)
	}
	return {
		cmsId: entry.id,
		newValue,
		originalValue: entry.text ?? '',
		sourcePath: entry.sourcePath,
		sourceLine: entry.sourceLine,
		sourceSnippet: entry.sourceSnippet,
		...(htmlValue === undefined ? {} : { hasStyledContent: true, htmlValue }),
	}
}

/** Markup whose tag the build cannot compile. Typed text is escaped, so only the tags of an html value can carry it. */
const brokenMarkup = (entry: ManifestEntry) => textChange(entry, 'a d', 'a <b c={ d>')

async function save(host: EditorHost, changes: ReturnType<typeof textChange>[]) {
	return fetchJson<{ updated: number; errors?: Array<{ cmsId: string; error: string }> }>(host, '/_nua/cms/update', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ changes, meta: { source: 'test', url: 'http://preview.test/' } }),
	})
}

/**
 * A request as a host's server hands it over, with the browser's `Origin`. A `Request` built in
 * the test drops that header (the Fetch spec leaves it to the browser), so it is put back here.
 */
function fromBrowser(url: string, init: RequestInit & { origin: string }): Request {
	const request = new Request(url, init)
	const headers = new Headers(request.headers)
	headers.set('origin', init.origin)
	Object.defineProperty(request, 'headers', { value: headers })
	return request
}

async function sendFrom(host: EditorHost, origin: string, body: string, headers: Record<string, string> = {}) {
	const response = await host.fetch(
		fromBrowser('http://preview.test/_nua/cms/update', { method: 'POST', origin, headers: { 'content-type': 'application/json', ...headers }, body }),
	)
	return response?.status
}

describe('createEditorHost requests from other sites', () => {
	/** A page of the project and the heading's text change, ready to send. */
	async function setUp() {
		const fs = project()
		const host = await hostOver(fs)
		await host.processPage('/', renderedPage('/project'))
		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')
		const body = JSON.stringify({ changes: [textChange(entryWithText(manifest, 'Hello world'), 'Welcome')], meta: { source: 'test', url: '' } })
		return { fs, host, body }
	}

	test('a write from a page of another site is refused and the file is left as it was', async () => {
		const { fs, host, body } = await setUp()
		for (const origin of ['https://elsewhere.example', 'http://preview.test:8080', 'null']) {
			expect(await sendFrom(host, origin, body)).toBe(403)
		}
		expect(await fs.readFile('src/pages/index.astro')).toContain('<h1>Hello world</h1>')
	})

	test('a write from the host itself goes through', async () => {
		const { fs, host, body } = await setUp()
		expect(await sendFrom(host, 'http://preview.test', body)).toBe(200)
		expect(await fs.readFile('src/pages/index.astro')).toContain('<h1>Welcome</h1>')
	})

	test('a write from behind a proxy that forwards its host goes through', async () => {
		const { fs, host, body } = await setUp()
		expect(await sendFrom(host, 'https://share.example', body, { 'x-forwarded-host': 'share.example' })).toBe(200)
		expect(await fs.readFile('src/pages/index.astro')).toContain('<h1>Welcome</h1>')
	})

	test('a JSON route refuses a body that is not sent as JSON', async () => {
		const { fs, host, body } = await setUp()
		for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', undefined]) {
			const headers: Record<string, string> = contentType ? { 'content-type': contentType } : {}
			const response = await host.fetch(new Request('http://preview.test/_nua/cms/update', { method: 'POST', headers, body: new Blob([body]) }))
			expect(response?.status).toBe(415)
		}
		expect(await fs.readFile('src/pages/index.astro')).toContain('<h1>Hello world</h1>')
		const { status } = await fetchJson(host, '/_nua/cms/update', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{' })
		expect(status).toBe(415)
		const invalid = await fetchJson(host, '/_nua/cms/update', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })
		expect(invalid.status).toBe(400)
	})

	test('a preflight from another site is refused; one from the host itself is answered with its own origin', async () => {
		const { host } = await setUp()
		const preflight = (origin: string) =>
			host.fetch(fromBrowser('http://preview.test/_nua/cms/update', { method: 'OPTIONS', origin, headers: { 'access-control-request-method': 'POST' } }))
		const foreign = await preflight('https://elsewhere.example')
		expect(foreign?.status).toBe(403)
		expect(foreign?.headers.get('access-control-allow-origin')).toBeNull()
		const own = await preflight('http://preview.test')
		expect(own?.status).toBe(204)
		expect(own?.headers.get('access-control-allow-origin')).toBe('http://preview.test')
	})
})

describe('createEditorHost', () => {
	test('builds the page manifest from annotated HTML and saves a text change through the filesystem', async () => {
		const fs = project()
		const host = await hostOver(fs)

		const marked = await host.processPage('/', renderedPage('/project'))
		expect(marked).toContain('data-cms-id=')

		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')
		const heading = entryWithText(manifest, 'Hello world')
		const cardHeading = entryWithText(manifest, 'Card title')
		// Source paths keep the spelling of the annotations, as under the Astro dev server.
		expect([heading.sourcePath, heading.sourceLine]).toEqual(['/project/src/pages/index.astro', 7])
		expect([cardHeading.sourcePath, cardHeading.sourceLine]).toEqual(['/project/src/components/Card.astro', 2])
		expect(Object.values(manifest.components).map(component => component.componentName)).toContain('Card')

		const { body } = await save(host, [textChange(heading, 'Welcome')])
		expect(body).toEqual({ updated: 1 })
		expect(await fs.readFile('src/pages/index.astro')).toContain('<h1>Welcome</h1>')
	})

	test('a text change the build could not parse is refused and the file is left as it was', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await host.processPage('/', renderedPage('/project'))
		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')
		const heading = entryWithText(manifest, 'Hello world')

		const { body } = await save(host, [brokenMarkup(heading)])

		expect(body.updated).toBe(0)
		expect(body.errors?.[0]?.error).toContain('src/pages/index.astro:7:')
		expect(await fs.readFile('src/pages/index.astro')).toBe(PAGE)
	})

	test('typed braces are written as text, and the page rendered from them can be edited again', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await host.processPage('/', renderedPage('/project'))
		const { body: first } = await fetchJson<PageManifest>(host, '/index.json')

		expect((await save(host, [textChange(entryWithText(first, 'Hello world'), 'Hello {world')])).body).toEqual({ updated: 1 })
		expect(await fs.readFile('src/pages/index.astro')).toContain('<h1>Hello &#123;world</h1>')

		// Astro renders the entity as written, and the browser shows a brace.
		await host.processPage('/', renderedPage('/project', 'Hello &#123;world'))
		const { body: second } = await fetchJson<PageManifest>(host, '/index.json')
		const escaped = entryWithText(second, 'Hello {world')
		// Text the source finder cannot match is locked in the editor.
		expect(escaped.textResolved).toBeUndefined()
		expect((await save(host, [textChange(escaped, 'Hello {world}')])).body).toEqual({ updated: 1 })
		expect(await fs.readFile('src/pages/index.astro')).toContain('<h1>Hello &#123;world&#125;</h1>')
	})

	test('with a commit, a refused change is never committed while the other file of the batch is', async () => {
		const fs = project()
		const committed: string[][] = []
		const commit: CmsCommit = async changeset => {
			committed.push(changeset.changes.map(change => change.path))
			await commitChangeset(fs)(changeset)
		}
		const host = await hostOver(fs, { commit })
		await host.processPage('/', renderedPage('/project'))
		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')
		const heading = entryWithText(manifest, 'Hello world')

		const { body } = await save(host, [brokenMarkup(heading), textChange(entryWithText(manifest, 'Card title'), 'Renamed')])

		expect(body.updated).toBe(1)
		expect(body.errors).toEqual([{ cmsId: heading.id, error: expect.stringContaining('src/pages/index.astro:7:') }])
		expect(committed).toEqual([['src/components/Card.astro']])
		expect(await fs.readFile('src/pages/index.astro')).toBe(PAGE)
		expect(await fs.readFile('src/components/Card.astro')).toContain('<h2>Renamed</h2>')
	})

	test('accepts annotations spelled relative to the root', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await host.processPage('/', renderedPage(''))
		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')

		const { body } = await save(host, [textChange(entryWithText(manifest, 'Card title'), 'Renamed')])
		expect(body).toEqual({ updated: 1 })
		expect(await fs.readFile('src/components/Card.astro')).toContain('<h2>Renamed</h2>')
	})

	test('text passed as a prop is attributed to the invocation on this page, not to another component with the same text', async () => {
		const button = '---\nconst { label } = Astro.props\n---\n<a class="btn">{label}</a>\n'
		const invocation = (wrapper: string) => `---\nimport Button from './Button.astro'\n---\n<${wrapper}>\n<Button label="Details" />\n</${wrapper}>\n`
		const fs = createMemoryFileSystem({
			// Listed first, and first by name: a lookup that takes the first match lands here.
			'src/components/BlocksBoardDark.astro': invocation('section'),
			'src/components/Button.astro': button,
			'src/components/IndustryCard.astro': invocation('div'),
			'src/pages/index.astro': "---\nimport IndustryCard from '../components/IndustryCard.astro'\n---\n<html><body>\n<IndustryCard />\n</body></html>\n",
		})
		const host = await hostOver(fs)
		await host.processPage(
			'/',
			`<html><body>
<div data-astro-source-file="/project/src/components/IndustryCard.astro" data-astro-source-loc="4:1">
<a class="btn" data-astro-source-file="/project/src/components/Button.astro" data-astro-source-loc="4:1">Details</a>
</div>
</body></html>`,
		)
		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')
		const details = entryWithText(manifest, 'Details')
		expect([details.sourcePath, details.sourceLine]).toEqual(['src/components/IndustryCard.astro', 5])

		const { body } = await save(host, [textChange(details, 'More')])
		expect(body).toEqual({ updated: 1 })
		expect(await fs.readFile('src/components/IndustryCard.astro')).toContain('<Button label="More" />')
		expect(await fs.readFile('src/components/BlocksBoardDark.astro')).toContain('<Button label="Details" />')
	})

	test('searches the project for text the page load left unlocated only when the editor asks for that entry', async () => {
		const fs = createMemoryFileSystem({
			'src/data/site.ts': "export const tagline = 'Built for people who ship'\n",
			'src/components/Hero.astro': "---\nimport { tagline } from '../data/site'\n---\n<section>\n<p>{tagline}</p>\n</section>\n",
			'src/pages/index.astro': "---\nimport Hero from '../components/Hero.astro'\n---\n<html><body>\n<Hero />\n</body></html>\n",
		})
		const host = await hostOver(fs)
		// No source annotations, so only a search of the sources can place the text.
		await host.processPage('/', '<html><body><section><p>Built for people who ship</p></section></body></html>')

		const { body: loaded } = await fetchJson<PageManifest>(host, '/index.json')
		const tagline = entryWithText(loaded, 'Built for people who ship')
		expect(tagline.sourcePath).toBeUndefined()

		const [first, second] = await Promise.all([
			fetchJson<PageManifest>(host, `/index.json?locate=${tagline.id}`),
			fetchJson<PageManifest>(host, `/index.json?locate=${tagline.id}`),
		])
		const located = entryWithText(first.body, 'Built for people who ship')
		expect([located.sourcePath, located.sourceLine]).toEqual(['src/data/site.ts', 1])
		expect(entryWithText(second.body, 'Built for people who ship').sourcePath).toBe('src/data/site.ts')

		const { body } = await save(host, [textChange(located, 'Built for people who care')])
		expect(body).toEqual({ updated: 1 })
		expect(await fs.readFile('src/data/site.ts')).toContain("'Built for people who care'")
	})

	test('searches for two entries at once keep both results', async () => {
		const fs = createMemoryFileSystem({
			'src/data/site.ts': "export const tagline = 'Built for people who ship'\nexport const motto = 'Small tools, sharp edges'\n",
			'src/components/Hero.astro':
				"---\nimport { tagline, motto } from '../data/site'\n---\n<section>\n<p>{tagline}</p>\n<h2>{motto}</h2>\n</section>\n",
			'src/pages/index.astro': "---\nimport Hero from '../components/Hero.astro'\n---\n<html><body>\n<Hero />\n</body></html>\n",
		})
		const host = await hostOver(fs)
		await host.processPage('/', '<html><body><section><p>Built for people who ship</p><h2>Small tools, sharp edges</h2></section></body></html>')

		const { body: loaded } = await fetchJson<PageManifest>(host, '/index.json')
		const tagline = entryWithText(loaded, 'Built for people who ship')
		const motto = entryWithText(loaded, 'Small tools, sharp edges')
		await Promise.all([
			fetchJson<PageManifest>(host, `/index.json?locate=${tagline.id}`),
			fetchJson<PageManifest>(host, `/index.json?locate=${motto.id}`),
		])

		const { body: after } = await fetchJson<PageManifest>(host, '/index.json')
		expect([entryWithText(after, 'Built for people who ship').sourcePath, entryWithText(after, 'Small tools, sharp edges').sourcePath])
			.toEqual(['src/data/site.ts', 'src/data/site.ts'])
	})

	test('a search for text two entries of a collection the page reads hold does not settle on equal text in a component', async () => {
		const fs = createMemoryFileSystem({
			'src/content/partners/acme.json': '{\n  "name": "ACME Corp"\n}\n',
			'src/content/partners/acme-eu.json': '{\n  "name": "ACME Corp"\n}\n',
			'src/components/Footer.astro': '<footer>\n<p>ACME Corp</p>\n</footer>\n',
			'src/pages/index.astro': [
				'---',
				'import { getCollection } from "astro:content"',
				'import Footer from "../components/Footer.astro"',
				'const partners = await getCollection("partners")',
				'---',
				'<html><body>',
				'{partners.map(p => <p>{p.data.name}</p>)}',
				'<Footer />',
				'</body></html>',
			].join('\n'),
		})
		const host = await hostOver(fs)
		await host.processPage('/', '<html><body><p>ACME Corp</p><p>ACME Corp</p><footer><p>ACME Corp</p></footer></body></html>')

		const { body: loaded } = await fetchJson<PageManifest>(host, '/index.json')
		const partner = entryWithText(loaded, 'ACME Corp')
		expect(partner.sourcePath).toBeUndefined()

		const { body: after } = await fetchJson<PageManifest>(host, `/index.json?locate=${partner.id}`)
		expect(after.entries[partner.id]?.sourcePath).toBeUndefined()
	})

	test('on a page of a dynamic route, text two entries hold stays unplaced after another entry was placed', async () => {
		const fs = createMemoryFileSystem({
			'src/content/partners/acme.json': '{\n  "name": "ACME Corp"\n}\n',
			'src/content/news/launch.json': '{\n  "title": "Launch day"\n}\n',
			'src/content/news/launch-eu.json': '{\n  "title": "Launch day"\n}\n',
			'src/components/Footer.astro': '<footer>\n<p>Launch day</p>\n</footer>\n',
			'src/pages/partners/[...page].astro': [
				'---',
				'import { getCollection } from "astro:content"',
				'import Footer from "../../components/Footer.astro"',
				'const partners = await getCollection("partners")',
				'const news = await getCollection("news")',
				'---',
				'<html><body>',
				'{partners.map(p => <h2>{p.data.name}</h2>)}',
				'{news.map(n => <p>{n.data.title}</p>)}',
				'<Footer />',
				'</body></html>',
			].join('\n'),
		})
		const host = await hostOver(fs)
		await host.processPage(
			'/partners/2',
			'<html><body><h2>ACME Corp</h2><p>Launch day</p><p>Launch day</p><footer><p>Launch day</p></footer></body></html>',
		)

		const { body: loaded } = await fetchJson<PageManifest>(host, '/partners/2.json')
		expect(entryWithText(loaded, 'ACME Corp').sourcePath).toBe('src/content/partners/acme.json')
		const launch = entryWithText(loaded, 'Launch day')
		expect(launch.sourcePath).toBeUndefined()

		const { body: after } = await fetchJson<PageManifest>(host, `/partners/2.json?locate=${launch.id}`)
		expect(after.entries[launch.id]?.sourcePath).toBeUndefined()
	})

	test('serves the global manifest with the components and pages of its own project', async () => {
		const host = await hostOver(project())
		const { body } = await fetchJson<{ componentDefinitions: Record<string, unknown>; pages: Array<{ pathname: string }> }>(
			host,
			'/cms-manifest.json',
		)
		expect(Object.keys(body.componentDefinitions)).toEqual(['Card'])
		expect(body.pages.map(page => page.pathname)).toEqual(['/'])
	})

	test('a read-only request gets neither manifest; the host serves the path itself', async () => {
		const host = await hostOver(project())
		await host.processPage('/', renderedPage('/project'))
		// The wire name a proxy sends, spelled out: a host in another repository sends it literally.
		const readOnly = { headers: { 'x-nua-read-only': '1' } }

		expect(await host.fetch(new Request('http://preview.test/index.json', readOnly))).toBeUndefined()
		expect(await host.fetch(new Request('http://preview.test/cms-manifest.json', readOnly))).toBeUndefined()
		expect((await fetchJson<PageManifest>(host, '/index.json')).status).toBe(200)
	})

	test('inserts a component next to another through the filesystem', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await host.processPage('/', renderedPage('/project'))
		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')
		const card = Object.values(manifest.components).find(component => component.componentName === 'Card')
		if (!card) throw new Error('No Card instance')

		const { body } = await fetchJson<{ success: boolean }>(host, '/_nua/cms/insert-component', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				position: 'after',
				referenceComponentId: card.id,
				renderHash: card.renderHash,
				placementHash: card.placementHash,
				componentName: 'Card',
				props: {},
				meta: { source: 'test', url: 'http://preview.test/' },
			}),
		})
		expect(body.success).toBe(true)
		expect((await fs.readFile('src/pages/index.astro')).match(/<Card \/>/g)).toHaveLength(2)
	})

	test('a file changed by someone else after the page loaded fails its own changes only', async () => {
		const fs = project()
		const outsideCard = '<article>\n<h2>Agent title</h2>\n</article>\n'
		const commit: CmsCommit = async changeset => {
			if (changeset.changes.some(change => change.path === 'src/components/Card.astro')) {
				await fs.writeFile('src/components/Card.astro', outsideCard)
			}
			await commitChangeset(fs)(changeset)
		}
		const host = await hostOver(fs, { commit })
		await host.processPage('/', renderedPage('/project'))
		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')
		const cardHeading = entryWithText(manifest, 'Card title')

		const { body } = await save(host, [textChange(entryWithText(manifest, 'Hello world'), 'Welcome'), textChange(cardHeading, 'Editor title')])

		expect(body.updated).toBe(1)
		expect(body.errors).toEqual([{ cmsId: cardHeading.id, error: expect.stringContaining('src/components/Card.astro') }])
		expect(await fs.readFile('src/components/Card.astro')).toBe(outsideCard)
		expect(await fs.readFile('src/pages/index.astro')).toContain('<h1>Welcome</h1>')
	})

	test('picks up a component added outside after invalidate', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await fs.writeFile('src/components/Hero.astro', '<section>Hero</section>\n')
		host.invalidate(['src/components/Hero.astro'])

		const { body } = await fetchJson<{ componentDefinitions: Record<string, unknown> }>(host, '/cms-manifest.json')
		expect(Object.keys(body.componentDefinitions).sort()).toEqual(['Card', 'Hero'])
	})

	test('after invalidating everything, parses again only the files whose content changed', async () => {
		const fs = project()
		const parsed: string[] = []
		const host = await hostOver(fs, {
			parseAstro: (source, options) => {
				parsed.push(source)
				return parse(source, options)
			},
		})
		await host.processPage('/', renderedPage('/project'))
		await fetchJson<PageManifest>(host, '/index.json')

		parsed.length = 0
		const card = CARD.replace('Card title', 'New title')
		await fs.writeFile('src/components/Card.astro', card)
		host.invalidate()
		await host.processPage('/', renderedPage('/project').replace('Card title', 'New title'))
		const { body: manifest } = await fetchJson<PageManifest>(host, '/index.json')

		// The manifest request resolves the page itself beside the page's own resolution, so a file may be parsed twice.
		expect([...new Set(parsed)]).toEqual([card])
		const cardHeading = entryWithText(manifest, 'New title')
		expect([cardHeading.sourcePath, cardHeading.sourceLine]).toEqual(['/project/src/components/Card.astro', 2])
		expect(entryWithText(manifest, 'Hello world').sourcePath).toBe('/project/src/pages/index.astro')
	})

	test('a parse not read through four full invalidates is let go, so the file is parsed again', async () => {
		const fs = project()
		const parsed: string[] = []
		const host = await hostOver(fs, {
			parseAstro: (source, options) => {
				parsed.push(source)
				return parse(source, options)
			},
		})
		// The manifest waits for the source resolution after the page, which parses too.
		await host.processPage('/', renderedPage('/project'))
		await fetchJson<PageManifest>(host, '/index.json')

		parsed.length = 0
		for (let i = 0; i < 4; i++) host.invalidate()
		await host.processPage('/', renderedPage('/project'))
		await fetchJson<PageManifest>(host, '/index.json')
		expect(parsed).toEqual([])

		parsed.length = 0
		for (let i = 0; i < 5; i++) host.invalidate()
		await host.processPage('/', renderedPage('/project'))
		await fetchJson<PageManifest>(host, '/index.json')
		expect([...new Set(parsed)].toSorted()).toEqual([CARD, PAGE].toSorted())
	})

	test('a file that could not be read is parsed again when it is back', async () => {
		const fs = project()
		const parsed: string[] = []
		const host = await hostOver(fs, {
			parseAstro: (source, options) => {
				parsed.push(source)
				return parse(source, options)
			},
		})
		await host.processPage('/', renderedPage('/project'))

		await fs.remove('src/components/Card.astro')
		host.invalidate()
		await host.processPage('/', renderedPage('/project'))
		// The manifest waits for the page's source resolution, which would otherwise read the file beside the next page.
		await fetchJson(host, '/index.json')
		await fs.writeFile('src/components/Card.astro', CARD)
		parsed.length = 0
		host.invalidate()
		await host.processPage('/', renderedPage('/project'))

		expect(parsed).toEqual([CARD])
	})

	test('two hosts in one process keep their projects apart, also when used concurrently', async () => {
		const first = await createEditorHost({ root: '/first', fs: project(), parseAstro: parse, compileAstro: nodeCompileAstro })
		const second = await createEditorHost({
			root: '/second',
			fs: createMemoryFileSystem({ 'src/pages/index.astro': PAGE.replace('Hello world', 'Other heading'), 'src/components/Card.astro': CARD }),
			parseAstro: parse,
			compileAstro: nodeCompileAstro,
		})

		await Promise.all([
			first.processPage('/', renderedPage('/first')),
			second.processPage('/', renderedPage('/second', 'Other heading')),
		])
		const [firstManifest, secondManifest] = await Promise.all([
			fetchJson<PageManifest>(first, '/index.json'),
			fetchJson<PageManifest>(second, '/index.json'),
		])
		expect(entryWithText(firstManifest.body, 'Hello world').sourcePath).toBe('/first/src/pages/index.astro')
		expect(entryWithText(secondManifest.body, 'Other heading').sourcePath).toBe('/second/src/pages/index.astro')
		expect(Object.values(firstManifest.body.entries).some(entry => entry.text === 'Other heading')).toBe(false)
	})

	test('injects the editor and the reload client, and leaves other requests to the host', async () => {
		const host = await hostOver(project(), { editor: { src: '/editor.js', reloadUrl: '/_live' } })
		const marked = await host.processPage('/', renderedPage('/project'), { revision: 'r1' })

		expect(marked).toMatch(/<script>window\.NuaCmsConfig = \{"apiBase":"\/_nua\/cms","maxUploadSize":20971520,"editing":"auto"\};<\/script>/)
		expect(marked).toContain('<meta name="nuasite-cms-page-revision" content="r1">')
		expect(marked).toContain('<script type="module" src="/editor.js" data-nuasite-cms></script>')
		expect(marked).toContain('"revision":"r1"')
		expect(marked.indexOf('data-nuasite-cms')).toBeLessThan(marked.indexOf('</head>'))

		expect(await host.fetch(new Request('http://preview.test/about'))).toBeUndefined()
		expect(await host.fetch(new Request('http://preview.test/missing.json'))).toBeUndefined()
		expect((await host.fetch(new Request('http://preview.test/_nua/cms/update', { method: 'OPTIONS' })))?.status).toBe(204)
	})

	test('injects the page revision as an escaped attribute, and none for a page processed without one', async () => {
		const host = await hostOver(project(), { editor: { src: '/editor.js' } })

		expect(await host.processPage('/', renderedPage('/project'), { revision: '"><script>' })).toContain(
			'<meta name="nuasite-cms-page-revision" content="&quot;>&lt;script>">',
		)
		expect(await host.processPage('/', renderedPage('/project'))).not.toContain('nuasite-cms-page-revision')
	})
})

/** A project whose page lists a collection of `count` posts, each with a title in its frontmatter. */
function projectWithPosts(count: number): MemoryFileSystem {
	const files: Record<string, string> = {
		'src/pages/index.astro': [
			'---',
			'import { getCollection } from "astro:content"',
			'const posts = await getCollection("posts")',
			'---',
			'<html><body>',
			'{posts.map(post => <h2>{post.data.title}</h2>)}',
			'</body></html>',
		].join('\n'),
	}
	for (let index = 0; index < count; index++) files[`src/content/posts/post-${index}.md`] = `---\ntitle: Post number ${index}\n---\nBody ${index}\n`
	return createMemoryFileSystem(files)
}

const POSTS_PAGE = '<html><body><h2>Post number 0</h2><h2>Post number 1</h2></body></html>'

/** Counts the turns the source resolution gives the event loop: each pause is a `setTimeout(…, 0)`. */
function countYields(): { count: () => number; [Symbol.dispose]: () => void } {
	const timers = spyOn(globalThis, 'setTimeout')
	return { count: () => timers.mock.calls.filter(call => call[1] === 0).length, [Symbol.dispose]: () => timers.mockRestore() }
}

describe('createEditorHost source resolution after a page', () => {
	test('with waitUntil, the resolution is handed to it and pauses between chunks of the posts', async () => {
		const host = await hostOver(projectWithPosts(120))
		const handed: Promise<unknown>[] = []
		using yields = countYields()
		await host.processPage('/', POSTS_PAGE, { waitUntil: work => handed.push(work) })

		expect(handed).toHaveLength(1)
		await Promise.all(handed)
		// Two passes over the 120 posts, for the text index and the image index, pause after each of their first two chunks of 50.
		expect(yields.count()).toBe(4)
		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(entryWithText(body, 'Post number 0').sourcePath).toBe('src/content/posts/post-0.md')
	})

	test('without waitUntil, the resolution does not pause, and the manifest serves the resolved sources', async () => {
		const host = await hostOver(projectWithPosts(120))
		using yields = countYields()
		await host.processPage('/', POSTS_PAGE)
		// A turn of the event loop that is not a timer: a resolution that paused would have set one by now.
		await new Promise(resolve => setImmediate(resolve))
		expect(yields.count()).toBe(0)

		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(entryWithText(body, 'Post number 0').sourcePath).toBe('src/content/posts/post-0.md')
	})

	test('without sourcesOnDemand, the resolution starts after the page before any request', async () => {
		const fs = projectWithPosts(120)
		const host = await hostOver(fs)
		const reads = postReads(fs)
		await host.processPage('/', POSTS_PAGE)
		await idle()

		expect(reads.length).toBeGreaterThan(0)
	})

	test('with sourcesOnDemand, nothing is resolved or handed to waitUntil past the page, and its first manifest request resolves the sources', async () => {
		const fs = projectWithPosts(120)
		const host = await hostOver(fs)
		const reads = postReads(fs)
		const handed: Promise<unknown>[] = []
		await host.processPage('/', POSTS_PAGE, { waitUntil: work => handed.push(work), sourcesOnDemand: true })
		await idle()

		expect(handed).toEqual([])
		expect(reads).toEqual([])
		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(reads.length).toBeGreaterThan(0)
		expect(entryWithText(body, 'Post number 0').sourcePath).toBe('src/content/posts/post-0.md')
		expect(entryWithText(body, 'Post number 1').sourcePath).toBe('src/content/posts/post-1.md')
	})

	test('with sourcesOnDemand, an editor API request resolves the sources of the processed pages first', async () => {
		const fs = projectWithPosts(120)
		const host = await hostOver(fs)
		const reads = postReads(fs)
		await host.processPage('/', POSTS_PAGE, { sourcesOnDemand: true })
		await idle()

		expect(reads).toEqual([])
		await save(host, [])
		expect(reads.length).toBeGreaterThan(0)
	})

	test('with sourcesOnDemand, a page processed again is resolved from its latest render', async () => {
		const fs = projectWithPosts(120)
		const host = await hostOver(fs)
		await host.processPage('/', POSTS_PAGE, { sourcesOnDemand: true })
		await host.processPage('/', '<html><body><h2>Post number 2</h2></body></html>', { sourcesOnDemand: true })

		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(Object.values(body.entries).map(entry => [entry.text, entry.sourcePath])).toEqual([['Post number 2', 'src/content/posts/post-2.md']])
	})

	test('with sourcesOnDemand, a page processed again without it keeps the manifest of its latest render', async () => {
		const host = await hostOver(projectWithPosts(120))
		await host.processPage('/', POSTS_PAGE, { sourcesOnDemand: true })
		await host.processPage('/', '<html><body><h2>Post number 2</h2></body></html>')

		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(Object.values(body.entries).map(entry => [entry.text, entry.sourcePath])).toEqual([['Post number 2', 'src/content/posts/post-2.md']])
	})

	test('with sourcesOnDemand, a save that arrives while a manifest request resolves the page waits for it and succeeds', async () => {
		// The change the editor sends, taken from another host that resolved the same page.
		const reference = await hostOver(projectWithPosts(120))
		await reference.processPage('/', POSTS_PAGE)
		const { body: resolved } = await fetchJson<PageManifest>(reference, '/index.json')
		const change = textChange(entryWithText(resolved, 'Post number 0'), 'First post')

		const fs = projectWithPosts(120)
		const host = await hostOver(fs)
		await host.processPage('/', POSTS_PAGE, { sourcesOnDemand: true })
		const manifest = fetchJson<PageManifest>(host, '/index.json')
		const { body } = await save(host, [change])

		expect(body).toEqual({ updated: 1 })
		expect(await fs.readFile('src/content/posts/post-0.md')).toContain('title: First post')
		// A save that did not wait rewrites the post while the resolution looks for its old text, which then stays unplaced.
		expect(entryWithText((await manifest).body, 'Post number 0').sourcePath).toBe('src/content/posts/post-0.md')
	})

	test('with sourcesOnDemand, a resolution that fails still answers the manifest, and later requests do not wait for it', async () => {
		const host = await hostOver(projectWithPosts(120))
		await host.processPage('/', POSTS_PAGE, { sourcesOnDemand: true })
		const reindex = spyOn(sourceFinder, 'reindexDirtyFiles').mockImplementationOnce(() => Promise.reject(new Error('Index unavailable')))
		try {
			const manifest = fetchJson<PageManifest>(host, '/index.json')
			// Arrives while the resolution runs, and answers once it failed.
			expect((await save(host, [])).body).toEqual({ updated: 0 })
			const { status, body } = await manifest
			expect(reindex).toHaveBeenCalledTimes(1)
			expect(status).toBe(200)
			expect(entryWithText(body, 'Post number 0').sourcePath).toBeUndefined()

			expect((await save(host, [])).body).toEqual({ updated: 0 })
			expect((await fetchJson<PageManifest>(host, '/index.json')).status).toBe(200)
		} finally {
			reindex.mockRestore()
		}
	})
})

/** Records the reads of the posts once the host has started: only the source resolution reads them past the definitions scan. */
function postReads(fs: MemoryFileSystem): string[] {
	const read: string[] = []
	const readFile = fs.readFile
	fs.readFile = path => {
		if (path.includes('src/content/posts/')) read.push(path)
		return readFile(path)
	}
	return read
}

/** Lets work started past the page run. */
const idle = () => new Promise(resolve => setTimeout(resolve, 10))

const BASE_LAYOUT = `---
const { title, description } = Astro.props
---
<html><head><title>{title}</title><meta name="description" content={description} /></head><body><slot /></body></html>
`

function pageInLayout(title: string): string {
	return `---
import BaseLayout from '../layouts/BaseLayout.astro'
---
<BaseLayout title="${title}" description="Shared description"><h1>${title}</h1></BaseLayout>
`
}

/** Two pages in one layout with the same description, beside components neither of them renders. */
function projectWithHead(): MemoryFileSystem {
	const files: Record<string, string> = {
		'src/layouts/BaseLayout.astro': BASE_LAYOUT,
		'src/pages/about.astro': pageInLayout('About us'),
		'src/pages/faq.astro': pageInLayout('Questions'),
	}
	for (let index = 0; index < 5; index++) files[`src/components/Extra${index}.astro`] = `<p>Extra ${index}</p>\n`
	return createMemoryFileSystem(files)
}

const FAQ_PAGE = `<html><head>
<title data-astro-source-file="src/layouts/BaseLayout.astro" data-astro-source-loc="4:13">Questions</title>
<meta name="description" content="Shared description" data-astro-source-file="src/layouts/BaseLayout.astro" data-astro-source-loc="4:35">
</head><body><h1 data-astro-source-file="src/pages/faq.astro" data-astro-source-loc="4:65">Questions</h1></body></html>`

/**
 * The next read of a path that includes `match` never settles, as a read of a request the runtime cut off
 * (workerd drops the pending I/O of such a request). `hit` resolves once that read has started.
 */
function cutOffNextRead(fs: MemoryFileSystem, match: string): { hit: Promise<void> } {
	const readFile = fs.readFile
	let armed = true
	let hit!: () => void
	const started = new Promise<void>(resolve => {
		hit = resolve
	})
	fs.readFile = path => {
		if (!armed || !path.includes(match)) return readFile(path)
		armed = false
		hit()
		return new Promise<string>(() => {})
	}
	return { hit: started }
}

/** Whether `work` settles within a second: a request left waiting on a cut-off one never does. */
function settlesWithinASecond(work: Promise<unknown>): Promise<boolean> {
	return Promise.race([
		work.then(() => true, () => true),
		new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000)),
	])
}

describe('createEditorHost after a request the runtime cut off', () => {
	test('a definitions load the cut-off request started does not hold the next request, which loads the definitions itself', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await fs.writeFile('src/components/Other.astro', CARD)
		host.invalidate(['src/components/Other.astro'])
		const cut = cutOffNextRead(fs, 'src/components/')
		void host.processPage('/', renderedPage('/project'))
		await cut.hit

		expect(await settlesWithinASecond(host.processPage('/', renderedPage('/project')))).toBe(true)
		const { body } = await fetchJson<{ componentDefinitions: Record<string, unknown> }>(host, '/cms-manifest.json')
		expect(Object.keys(body.componentDefinitions).sort()).toEqual(['Card', 'Other'])
	})

	test('a parse the cut-off request started does not hold the next request, without any change to the files', async () => {
		const fs = project()
		const host = await hostOver(fs)
		const cut = cutOffNextRead(fs, 'src/pages/index.astro')
		void host.processPage('/', renderedPage('/project'))
		await cut.hit

		expect(await settlesWithinASecond(host.processPage('/', renderedPage('/project')))).toBe(true)
		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(entryWithText(body, 'Hello world').sourcePath).toBe('/project/src/pages/index.astro')
	})

	test('a reindex the cut-off request started does not hold the next request, and the changed file is still indexed', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await host.processPage('/', renderedPage('/project'))
		await fetchJson<PageManifest>(host, '/index.json')
		await fs.writeFile('src/pages/index.astro', PAGE.replace('Hello world', 'Hello again'))
		host.invalidate(['src/pages/index.astro'])
		const cut = cutOffNextRead(fs, 'src/pages/index.astro')
		void host.processPage('/', renderedPage('/project', 'Hello again'))
		await cut.hit

		expect(await settlesWithinASecond(host.processPage('/', renderedPage('/project', 'Hello again')))).toBe(true)
		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(entryWithText(body, 'Hello again').sourcePath).toBe('/project/src/pages/index.astro')
	})

	test('with sourcesOnDemand, a resolution a cut-off manifest request started does not hold the next one, which resolves the page itself', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await host.processPage('/', renderedPage('/project'), { sourcesOnDemand: true })
		const cut = cutOffNextRead(fs, 'src/')
		void host.fetch(new Request('http://preview.test/index.json'))
		await cut.hit

		const next = fetchJson<PageManifest>(host, '/index.json')
		expect(await settlesWithinASecond(next)).toBe(true)
		const { body } = await next
		expect(entryWithText(body, 'Card title')).toMatchObject({
			sourcePath: '/project/src/components/Card.astro',
			sourceFileHash: generateSourceHash(CARD),
		})
	})

	test('a resolution of an older render that ends late leaves the manifest of the newer render', async () => {
		const fs = project()
		// Only the search index reads it: the page's own files are read before the page is answered.
		await fs.writeFile('src/i18n/en.json', '{ "cta": "Order a box" }\n')
		const host = await hostOver(fs)
		const readFile = fs.readFile
		let release!: () => void
		const released = new Promise<void>(resolve => {
			release = resolve
		})
		let held = false
		fs.readFile = path => {
			if (held || !path.includes('src/i18n/en.json')) return readFile(path)
			held = true
			const content = readFile(path)
			return released.then(() => content)
		}
		const older: Promise<unknown>[] = []
		await host.processPage('/', renderedPage('/project'), { waitUntil: work => older.push(work) })
		await host.processPage('/', renderedPage('/project', 'Hello again'))
		expect(held).toBe(true)
		const { body: newer } = await fetchJson<PageManifest>(host, '/index.json')
		expect(entryWithText(newer, 'Hello again').sourcePath).toBe('/project/src/pages/index.astro')

		release()
		await Promise.all(older)
		const { body: after } = await fetchJson<PageManifest>(host, '/index.json')
		expect(Object.values(after.entries).map(entry => entry.text)).toContain('Hello again')
		expect(Object.values(after.entries).map(entry => entry.text)).not.toContain('Hello world')
	})

	test('a resolution that ends late leaves the manifest of a render made after its source was changed', async () => {
		const fs = project()
		await fs.writeFile('src/i18n/en.json', '{ "cta": "Order a box" }\n')
		const host = await hostOver(fs)
		const readFile = fs.readFile
		const { promise: released, resolve: release } = Promise.withResolvers<void>()
		let held = false
		fs.readFile = path => {
			if (held || !path.includes('src/i18n/en.json')) return readFile(path)
			held = true
			const content = readFile(path)
			return released.then(() => content)
		}
		const older: Promise<unknown>[] = []
		await host.processPage('/', renderedPage('/project'), { waitUntil: work => older.push(work) })
		await fs.writeFile('src/pages/index.astro', PAGE.replace('Hello world', 'Hello again'))
		host.invalidate(['src/pages/index.astro'])
		await host.processPage('/', renderedPage('/project', 'Hello again'))
		await fetchJson<PageManifest>(host, '/index.json')
		expect(held).toBe(true)

		release()
		await Promise.all(older)
		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(entryWithText(body, 'Hello again').sourceSnippet).toContain('Hello again')
		expect(Object.values(body.entries).map(entry => entry.text)).not.toContain('Hello world')
	})

	test('a read of the editor locale the cut-off request started does not hold the next page', async () => {
		const fs = project()
		await fs.writeFile('astro.config.mjs', "export default { integrations: [nua({ cms: { locale: 'cs' } })] }\n")
		const cut = cutOffNextRead(fs, 'astro.config')
		const host = await hostOver(fs, { editor: { src: '/cms-editor.js' } })
		void host.processPage('/', renderedPage('/project'))
		await cut.hit

		const next = host.processPage('/', renderedPage('/project'))
		expect(await settlesWithinASecond(next)).toBe(true)
		expect(await next).toContain('window.NuaCmsConfig')
	})
})

describe('createEditorHost with two renders of a page at once', () => {
	/** Holds the next read of a path that includes `match`; `hit` resolves once that read has started. */
	function holdNextRead(fs: MemoryFileSystem, match: string): { hit: Promise<void>; release: () => void } {
		const readFile = fs.readFile
		const started = Promise.withResolvers<void>()
		const released = Promise.withResolvers<void>()
		let armed = true
		fs.readFile = path => {
			if (!armed || !path.includes(match)) return readFile(path)
			armed = false
			const content = readFile(path)
			started.resolve()
			return released.promise.then(() => content)
		}
		return { hit: started.promise, release: released.resolve }
	}

	const textsOf = (manifest: PageManifest) => Object.values(manifest.entries).map(entry => entry.text)

	for (const sourcesOnDemand of [false, true]) {
		test(`one whose marking ends late leaves the manifest of the later one${sourcesOnDemand ? ', with sourcesOnDemand' : ''}`, async () => {
			const fs = project()
			const host = await hostOver(fs)
			// Read while the page is marked, before its manifest is recorded.
			const held = holdNextRead(fs, 'src/pages/index.astro')
			const older = host.processPage('/', renderedPage('/project'), { sourcesOnDemand })
			await held.hit
			await fs.writeFile('src/pages/index.astro', PAGE.replace('Hello world', 'Hello again'))
			host.invalidate(['src/pages/index.astro'])
			await host.processPage('/', renderedPage('/project', 'Hello again'), { sourcesOnDemand })

			held.release()
			expect(await older).toContain('Hello world')
			const { body } = await fetchJson<PageManifest>(host, '/index.json')
			expect(textsOf(body)).toContain('Hello again')
			expect(textsOf(body)).not.toContain('Hello world')
			expect(entryWithText(body, 'Hello again').sourcePath).toBe('/project/src/pages/index.astro')
		})
	}

	test('one held before its marking keeps the order of its call', async () => {
		const fs = project()
		const host = await hostOver(fs)
		await fs.writeFile('src/components/Other.astro', CARD)
		host.invalidate(['src/components/Other.astro'])
		const held = holdNextRead(fs, 'src/components/Other.astro')
		const older = host.processPage('/', renderedPage('/project'))
		await held.hit
		await host.processPage('/', renderedPage('/project', 'Hello again'))

		held.release()
		await older
		const { body } = await fetchJson<PageManifest>(host, '/index.json')
		expect(textsOf(body)).toContain('Hello again')
		expect(textsOf(body)).not.toContain('Hello world')
	})
})

describe('createEditorHost editing mode', () => {
	const configWith = (editing: string) =>
		`import { defineConfig } from '@nuasite/nua/config'\nexport default defineConfig({ nua: { cms: { cmsConfig: { editing: '${editing}' } } } })\n`

	/** The page above with its heading marked by a field address, and the card's heading left unmarked. */
	function markedPage(root: string): string {
		return renderedPage(root).replace('<h1 ', '<h1 data-nua-field="site/site#name" ')
	}

	test('marks only the elements with a field address when the config source says explicit, and reads the config again after it changes', async () => {
		const fs = project()
		await fs.writeFile('astro.config.mjs', configWith('explicit'))
		const host = await hostOver(fs, { editor: { src: '/cms-editor.js' } })

		const html = await host.processPage('/', markedPage('/project'))
		expect(html).toContain('"editing":"explicit"')
		const { body: explicit } = await fetchJson<PageManifest>(host, '/index.json')
		// The head's `<title>` stays: the SEO panel edits it, not the page.
		const inBody = Object.values(explicit.entries).filter(entry => entry.tag !== 'title')
		expect(inBody.map(entry => [entry.text, entry.fieldAddress])).toEqual([['Hello world', 'site/site#name']])

		await fs.writeFile('astro.config.mjs', configWith('auto'))
		host.invalidate(['astro.config.mjs'])
		const again = await host.processPage('/', markedPage('/project'))
		expect(again).toContain('"editing":"auto"')
		const { body: auto } = await fetchJson<PageManifest>(host, '/index.json')
		expect(Object.values(auto.entries).map(entry => entry.text)).toContain('Card title')
		expect(Object.values(auto.entries).some(entry => entry.fieldAddress)).toBe(false)
	})
})

describe('createEditorHost head of a page', () => {
	test('looks up the head values in the files the page is rendered from, parsing no other file before the page is returned', async () => {
		const fs = projectWithHead()
		const parsed: string[] = []
		let pageReturned = false
		const host = await hostOver(fs, {
			parseAstro: (source, options) => {
				if (!pageReturned) parsed.push(source)
				return parse(source, options)
			},
		})
		const handed: Promise<unknown>[] = []
		// The source resolution after the page parses only after an await, so after it is handed over.
		await host.processPage('/faq', FAQ_PAGE, {
			waitUntil: work => {
				pageReturned = true
				handed.push(work)
			},
		})
		await Promise.all(handed)

		expect(parsed.toSorted()).toEqual([BASE_LAYOUT, pageInLayout('Questions')].toSorted())
		const { body } = await fetchJson<{ seo: PageSeoData }>(host, '/faq.json')
		expect([body.seo.title?.sourcePath, body.seo.description?.sourcePath]).toEqual(['src/pages/faq.astro', 'src/pages/faq.astro'])
	})

	test('follows the templates a page imports to a value a layout passes to a head component, and no further on a miss', async () => {
		const baseHead = '---\nconst { title, description } = Astro.props\n---\n<title>{title}</title>\n<meta name="description" content={description} />\n'
		const layout = [
			'---',
			"import BaseHead from '../components/BaseHead.astro'",
			'const { title } = Astro.props',
			'---',
			'<html><head><BaseHead title={title} description="Site description" /></head><body><slot /></body></html>',
			'',
		].join('\n')
		const about = '---\nimport Layout from \'../layouts/Layout.astro\'\n---\n<Layout title="About"><h1>About</h1></Layout>\n'
		const files: Record<string, string> = {
			'src/components/BaseHead.astro': baseHead,
			'src/layouts/Layout.astro': layout,
			'src/pages/about.astro': about,
		}
		for (let index = 0; index < 5; index++) files[`src/components/Extra${index}.astro`] = `<p>Extra ${index}</p>\n`
		const parsed: string[] = []
		let pageReturned = false
		const host = await hostOver(createMemoryFileSystem(files), {
			parseAstro: (source, options) => {
				if (!pageReturned) parsed.push(source)
				return parse(source, options)
			},
		})
		await host.processPage(
			'/about',
			`<html><head>
<title data-astro-source-file="src/components/BaseHead.astro" data-astro-source-loc="4:1">About</title>
<meta name="description" content="Site description" data-astro-source-file="src/components/BaseHead.astro" data-astro-source-loc="5:1">
<meta name="author" content="Nobody in the project">
<meta name="keywords" content="Nowhere either">
</head><body><h1 data-astro-source-file="src/pages/about.astro" data-astro-source-loc="4:23">About</h1></body></html>`,
			{
				waitUntil: () => {
					pageReturned = true
				},
			},
		)

		// Two values found nowhere walk the page's imports, and only them, each file parsed once.
		expect(parsed.toSorted()).toEqual([baseHead, layout, about].toSorted())
		const { body } = await fetchJson<{ seo: PageSeoData }>(host, '/about.json')
		expect([body.seo.description?.sourcePath, body.seo.description?.sourceLine]).toEqual(['src/layouts/Layout.astro', 5])
	})
	test('looks up a head value in the dynamic route file that renders the page', async () => {
		const host = await hostOver(createMemoryFileSystem({
			'src/layouts/BaseLayout.astro': BASE_LAYOUT,
			'src/pages/blog/[slug].astro': [
				'---',
				"import BaseLayout from '../../layouts/BaseLayout.astro'",
				'const { post } = Astro.props',
				'---',
				'<BaseLayout title={post.data.title} description="Articles about our work"><article>{post.body}</article></BaseLayout>',
				'',
			].join('\n'),
		}))
		await host.processPage(
			'/blog/first',
			`<html><head>
<title data-astro-source-file="src/layouts/BaseLayout.astro" data-astro-source-loc="4:13">First</title>
<meta name="description" content="Articles about our work" data-astro-source-file="src/layouts/BaseLayout.astro" data-astro-source-loc="4:35">
</head><body><article>Body of the first post</article></body></html>`,
		)

		const { body } = await fetchJson<{ seo: PageSeoData }>(host, '/blog/first.json')
		expect(body.seo.description?.sourcePath).toBe('src/pages/blog/[slug].astro')
	})

	test('looks up a head value in a file only the annotations of a marked element name', async () => {
		const seo = '<title>Landing title</title>\n'
		const host = await hostOver(
			createMemoryFileSystem({ 'src/components/Seo.astro': seo, 'src/components/Hero.astro': '<section><h1>Welcome</h1></section>\n' }),
		)
		// No page file renders the path, and marking the heading strips its annotation.
		await host.processPage(
			'/landing',
			`<html><head><title>Landing title</title></head><body><section data-astro-source-file="/project/src/components/Seo.astro" data-astro-source-loc="1:1"><h1 data-astro-source-file="/project/src/components/Hero.astro" data-astro-source-loc="1:10">Welcome</h1></section></body></html>`,
		)

		const { body } = await fetchJson<{ seo: PageSeoData }>(host, '/landing.json')
		expect(body.seo.title?.sourcePath).toBe('src/components/Seo.astro')
	})

	test('follows a page constant through a layout that only passes it on to the layout that renders it', async () => {
		const host = await hostOver(createMemoryFileSystem({
			'src/layouts/BaseLayout.astro': BASE_LAYOUT,
			'src/layouts/PageLayout.astro':
				'---\nimport BaseLayout from \'./BaseLayout.astro\'\nconst { title } = Astro.props\n---\n<BaseLayout title={title} description="Shared description"><slot /></BaseLayout>\n',
			'src/pages/about.astro':
				"---\nimport PageLayout from '../layouts/PageLayout.astro'\nconst pageTitle = 'About us'\n---\n<PageLayout title={pageTitle}><h1>Heading</h1></PageLayout>\n",
		}))
		await host.processPage(
			'/about',
			`<html><head>
<title data-astro-source-file="src/layouts/BaseLayout.astro" data-astro-source-loc="4:13">About us</title>
</head><body><h1 data-astro-source-file="src/pages/about.astro" data-astro-source-loc="5:31">Heading</h1></body></html>`,
		)

		const { body } = await fetchJson<{ seo: PageSeoData }>(host, '/about.json')
		expect([body.seo.title?.sourcePath, body.seo.title?.sourceLine]).toEqual(['src/pages/about.astro', 3])
	})

	test('looks up the head of a static page not in a catch-all route beside it', async () => {
		const catchAll =
			'---\nimport BaseLayout from \'../layouts/BaseLayout.astro\'\n---\n<BaseLayout title="Page" description="Acme builds bridges"><p>Block</p></BaseLayout>\n'
		const host = await hostOver(
			createMemoryFileSystem({
				'src/layouts/BaseLayout.astro': BASE_LAYOUT,
				'src/pages/about.astro':
					'---\nimport BaseLayout from \'../layouts/BaseLayout.astro\'\n---\n<BaseLayout title="About"><h1>About</h1></BaseLayout>\n',
				'src/pages/[...slug].astro': catchAll,
			}),
		)
		await host.processPage(
			'/about',
			`<html><head>
<title data-astro-source-file="src/layouts/BaseLayout.astro" data-astro-source-loc="4:13">About</title>
<meta name="description" content="Acme builds bridges" data-astro-source-file="src/layouts/BaseLayout.astro" data-astro-source-loc="4:35">
</head><body><h1 data-astro-source-file="src/pages/about.astro" data-astro-source-loc="4:31">About</h1></body></html>`,
		)

		const { body } = await fetchJson<{ seo: PageSeoData }>(host, '/about.json')
		// Found in none of the page's files, the value is left with an empty source.
		expect(body.seo.description?.sourcePath).toBe('')
	})

	test('follows an import through a layout outside the template directories', async () => {
		const host = await hostOver(createMemoryFileSystem({
			'src/components/Head.astro': '<title>Acme site</title>\n',
			'src/layout/Layout.astro': "---\nimport Head from '../components/Head.astro'\n---\n<html><head><Head /></head><body><slot /></body></html>\n",
			'src/pages/about.astro': "---\nimport Layout from '../layout/Layout.astro'\n---\n<Layout><h1>About</h1></Layout>\n",
		}))
		await host.processPage('/about', '<html><head><title>Acme site</title></head><body><h1>About</h1></body></html>')

		const { body } = await fetchJson<{ seo: PageSeoData }>(host, '/about.json')
		expect(body.seo.title?.sourcePath).toBe('src/components/Head.astro')
	})

	test('once the index is built, prefers a file the page is rendered from also when the annotations are absolute', async () => {
		const host = await hostOver(createMemoryFileSystem({
			'src/components/AOther.astro': '<title>Shared title</title>\n',
			'src/layouts/Layout.astro': '<html><head><title>Shared title</title></head><body><slot /></body></html>\n',
			'src/pages/about.astro': "---\nimport Layout from '../layouts/Layout.astro'\n---\n<Layout><h1>About</h1></Layout>\n",
		}))
		const page =
			'<html data-astro-source-file="/project/src/layouts/Layout.astro" data-astro-source-loc="1:1"><head><title>Shared title</title></head><body><h1>About</h1></body></html>'
		const handed: Promise<unknown>[] = []
		await host.processPage('/about', page, { waitUntil: work => handed.push(work) })
		await Promise.all(handed)
		await host.processPage('/about', page)

		const { body } = await fetchJson<{ seo: PageSeoData }>(host, '/about.json')
		expect(body.seo.title?.sourcePath).toBe('src/layouts/Layout.astro')
	})
})

describe('createEditorHost definitions after an invalidate', () => {
	const POST = '---\ntitle: First post\n---\nBody\n'
	const STYLES = '@import "tailwindcss";\n@theme {\n  --color-brand: #123456;\n}\n'

	function site(): MemoryFileSystem {
		return createMemoryFileSystem({
			'src/pages/index.astro': PAGE,
			'src/components/Card.astro': CARD,
			'src/content/posts/first.md': POST,
			'src/content/posts/second.md': POST.replace('First', 'Second'),
			'src/styles/global.css': STYLES,
		})
	}

	/** Records the reads a scan of each part of the definitions makes: component files, collection entries, stylesheets. */
	function scanReads(fs: MemoryFileSystem) {
		const reads = { components: [] as string[], entries: [] as string[], styles: [] as string[] }
		const readFile = fs.readFile
		fs.readFile = path => {
			if (path.includes('src/components/')) reads.components.push(path)
			if (path.includes('src/content/')) reads.entries.push(path)
			if (path.endsWith('.css')) reads.styles.push(path)
			return readFile(path)
		}
		const reset = () => {
			reads.components.length = 0
			reads.entries.length = 0
			reads.styles.length = 0
		}
		return { reads, reset }
	}

	interface GlobalManifest {
		componentDefinitions: Record<string, unknown>
		collectionDefinitions: Record<string, { entryCount: number }>
		availableColors?: { colors: Array<{ name: string }> }
	}

	test('a component change re-reads no collection entry, an Astro config change re-reads them all', async () => {
		const fs = site()
		const { reads, reset } = scanReads(fs)
		const host = await hostOver(fs)

		reset()
		await fs.writeFile('src/components/Hero.astro', '<section>Hero</section>\n')
		host.invalidate(['src/components/Hero.astro'])
		const { body: afterComponent } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(Object.keys(afterComponent.componentDefinitions).sort()).toEqual(['Card', 'Hero'])
		expect(reads.components.length).toBeGreaterThan(0)
		expect(reads.entries).toEqual([])
		expect(afterComponent.collectionDefinitions.posts?.entryCount).toBe(2)

		reset()
		host.invalidate(['astro.config.mjs'])
		const { body: afterConfig } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(reads.entries.map(path => path.slice(path.indexOf('src/'))).sort()).toEqual(['src/content/posts/first.md', 'src/content/posts/second.md'])
		expect(reads.components.length).toBeGreaterThan(0)
		expect(reads.styles.length).toBeGreaterThan(0)
		expect(afterConfig).toEqual(afterComponent)
	})

	test('a content change re-reads only the collections, a stylesheet change only the colors and text styles', async () => {
		const fs = site()
		const { reads, reset } = scanReads(fs)
		const host = await hostOver(fs)

		reset()
		await fs.writeFile('src/content/posts/third.md', POST.replace('First', 'Third'))
		host.invalidate(['src/content/posts/third.md'])
		const { body: afterEntry } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(afterEntry.collectionDefinitions.posts?.entryCount).toBe(3)
		expect(reads.entries.length).toBeGreaterThan(0)
		expect(reads.components).toEqual([])
		expect(reads.styles).toEqual([])

		reset()
		await fs.writeFile('src/styles/global.css', STYLES.replace('--color-brand', '--color-accent'))
		host.invalidate(['src/styles/global.css'])
		const { body: afterStyles } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(afterStyles.availableColors?.colors.map(color => color.name)).toContain('accent')
		expect(reads.styles.length).toBeGreaterThan(0)
		expect(reads.components).toEqual([])
		expect(reads.entries).toEqual([])
		expect(Object.keys(afterStyles.componentDefinitions)).toEqual(['Card'])
		expect(afterStyles.collectionDefinitions.posts?.entryCount).toBe(3)
	})

	test('a page path change re-reads no definition', async () => {
		const fs = site()
		const { reads, reset } = scanReads(fs)
		const host = await hostOver(fs)

		reset()
		await fs.writeFile('src/pages/index.astro', PAGE.replace('Hello world', 'Welcome'))
		host.invalidate(['src/pages/index.astro'])
		await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(reads).toEqual({ components: [], entries: [], styles: [] })
	})

	test('a change in a collection loaded from outside the content directory re-reads the collections', async () => {
		const fs = createMemoryFileSystem({
			'src/pages/index.astro': PAGE,
			'src/components/Card.astro': CARD,
			'src/content.config.ts': [
				`import { defineCollection } from 'astro:content'`,
				`import { glob } from 'astro/loaders'`,
				`const posts = defineCollection({ loader: glob({ pattern: '*.md', base: './src/data/posts' }) })`,
				`export const collections = { posts }`,
			].join('\n'),
			'src/data/posts/first.md': POST,
		})
		const host = await hostOver(fs)

		await fs.writeFile('src/data/posts/second.md', POST.replace('First', 'Second'))
		host.invalidate(['src/data/posts/second.md'])
		const { body } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(body.collectionDefinitions.posts?.entryCount).toBe(2)
	})
})

describe('createEditorHost with a definitions store', () => {
	const POST = '---\ntitle: First post\n---\nBody\n'

	function projectWithPosts(): MemoryFileSystem {
		return createMemoryFileSystem({
			'src/pages/index.astro': PAGE,
			'src/components/Card.astro': CARD,
			'src/content/posts/first.md': POST,
			'src/content/posts/second.md': POST.replace('First', 'Second'),
		})
	}

	/** Records the reads of component and content files, which only a scan makes. */
	function countScanReads(fs: MemoryFileSystem): string[] {
		const read: string[] = []
		const readFile = fs.readFile
		fs.readFile = path => {
			if (path.startsWith('src/components/') || path.startsWith('src/content/')) read.push(path)
			return readFile(path)
		}
		return read
	}

	/**
	 * A store as a host keeps one: definitions as JSON by its revision of the files, which the test
	 * moves. `failLoads` makes that many next loads reject; each load answers after `loadDelay` ms.
	 */
	function revisionStore() {
		const saved = new Map<number, string>()
		const state = { revision: 1, loads: 0, failLoads: 0, loadDelay: 0 }
		const store: EditorDefinitionsStore = {
			load: async () => {
				state.loads++
				const revision = state.revision
				const fails = state.failLoads > 0
				if (fails) state.failLoads--
				if (state.loadDelay > 0) await new Promise(resolve => setTimeout(resolve, state.loadDelay))
				if (fails) throw new Error('store unavailable')
				const json = saved.get(revision)
				if (json !== undefined) return { definitions: JSON.parse(json) }
				return { save: definitions => void saved.set(revision, JSON.stringify(definitions)) }
			},
		}
		const savedAt = (revision: number): EditorDefinitions | undefined => {
			const json = saved.get(revision)
			return json === undefined ? undefined : JSON.parse(json)
		}
		return { store, state, saved, savedAt }
	}

	/** Lets the queued saves run. */
	const settle = () => new Promise(resolve => setTimeout(resolve, 0))

	interface GlobalManifest {
		componentDefinitions: Record<string, unknown>
		collectionDefinitions: Record<string, { label: string; entryCount: number }>
		mdxComponents?: string[]
	}

	test('a start from saved definitions reads no component or entry, and serves what a scan serves', async () => {
		const { store, savedAt } = revisionStore()
		const scanningFs = projectWithPosts()
		const scanReads = countScanReads(scanningFs)
		const scanned = await hostOver(scanningFs, { definitions: store, mdxComponentDirs: ['src/components'] })
		const { body: scannedManifest } = await fetchJson<GlobalManifest>(scanned, '/cms-manifest.json')
		await settle()
		expect(savedAt(1)).toBeDefined()
		expect(scanReads.length).toBeGreaterThan(0)

		const fs = projectWithPosts()
		const reads = countScanReads(fs)
		const restarted = await hostOver(fs, { definitions: store, mdxComponentDirs: ['src/components'] })
		const { body: restartedManifest } = await fetchJson<GlobalManifest>(restarted, '/cms-manifest.json')

		expect(reads).toEqual([])
		expect(restartedManifest).toEqual(scannedManifest)
		expect(Object.keys(restartedManifest.componentDefinitions)).toEqual(['Card'])
		expect(restartedManifest.mdxComponents).toEqual(['Card'])
		expect(restartedManifest.collectionDefinitions.posts?.entryCount).toBe(2)
	})

	test('saves the scan before the collection overrides, and lays the overrides over saved definitions', async () => {
		const { store, savedAt } = revisionStore()
		const collections = { posts: { label: 'Articles' } }
		await hostOver(projectWithPosts(), { definitions: store, collections })
		await settle()
		expect(savedAt(1)?.collections.posts?.label).not.toBe('Articles')

		const restarted = await hostOver(projectWithPosts(), { definitions: store, collections })
		const { body } = await fetchJson<GlobalManifest>(restarted, '/cms-manifest.json')
		expect(body.collectionDefinitions.posts?.label).toBe('Articles')
	})

	test('what was saved does not change when the host goes on using its definitions', async () => {
		let saved: EditorDefinitions | undefined
		let atSave = ''
		const store: EditorDefinitionsStore = {
			load: async () => ({
				save: definitions => {
					saved = definitions
					atSave = JSON.stringify(definitions)
				},
			}),
		}
		const host = await hostOver(projectWithPosts(), { definitions: store, collections: { posts: { label: 'Articles' } } })
		await host.processPage('/', renderedPage('/project'))
		await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await settle()
		expect(JSON.stringify(saved)).toBe(atSave)
	})

	test('after an invalidate, a miss scans and saves under the new revision, and a hit serves the saved definitions without a scan', async () => {
		const fs = projectWithPosts()
		const reads = countScanReads(fs)
		const { store, state, saved, savedAt } = revisionStore()
		const host = await hostOver(fs, { definitions: store })

		await fs.writeFile('src/components/Hero.astro', '<section>Hero</section>\n')
		state.revision = 2
		host.invalidate(['src/components/Hero.astro'])
		const { body: scanned } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await settle()
		expect(Object.keys(scanned.componentDefinitions).sort()).toEqual(['Card', 'Hero'])
		expect(Object.keys(savedAt(2)?.components ?? {}).sort()).toEqual(['Card', 'Hero'])

		// Revision 3 was saved by another start; its Footer is not among the files, so only the store can serve it.
		const third = savedAt(2)!
		third.components.Footer = { name: 'Footer', file: 'src/components/Footer.astro', props: [] }
		saved.set(3, JSON.stringify(third))
		state.revision = 3
		reads.length = 0
		host.invalidate(['src/components/Footer.astro'])
		const { body: loaded } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(reads).toEqual([])
		expect(Object.keys(loaded.componentDefinitions).sort()).toEqual(['Card', 'Footer', 'Hero'])
	})

	/** Delays each read of a component file by `delay.ms`, as a slow remote storage would. */
	function slowComponentReads(fs: MemoryFileSystem): { ms: number } {
		const delay = { ms: 0 }
		const readFile = fs.readFile
		fs.readFile = async path => {
			if (delay.ms > 0 && path.startsWith('src/components/')) await new Promise(resolve => setTimeout(resolve, delay.ms))
			return readFile(path)
		}
		return delay
	}

	test('a load an invalidate superseded while it ran answers its caller and is never saved; the next use loads again', async () => {
		const fs = projectWithPosts()
		const { store, state, savedAt } = revisionStore()
		const host = await hostOver(fs, { definitions: store })
		const delay = slowComponentReads(fs)

		await fs.writeFile('src/components/A.astro', CARD)
		state.revision = 2
		host.invalidate(['src/components/A.astro'])
		delay.ms = 50
		const slow = fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await new Promise(resolve => setTimeout(resolve, 5))

		await fs.writeFile('src/components/B.astro', CARD)
		state.revision = 3
		host.invalidate(['src/components/B.astro'])
		delay.ms = 0
		const { body: slowBody } = await slow
		const { body: later } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await settle()

		expect(Object.keys(slowBody.componentDefinitions).sort()).toEqual(['A', 'Card'])
		expect(Object.keys(later.componentDefinitions).sort()).toEqual(['A', 'B', 'Card'])
		expect(savedAt(2)).toBeUndefined()
		expect(Object.keys(savedAt(3)?.components ?? {}).sort()).toEqual(['A', 'B', 'Card'])
	})

	test('a superseded load that finishes after a newer one was served does not replace it', async () => {
		const fs = projectWithPosts()
		const { store, state } = revisionStore()
		const host = await hostOver(fs, { definitions: store })
		const delay = slowComponentReads(fs)

		await fs.writeFile('src/components/A.astro', CARD)
		state.revision = 2
		host.invalidate(['src/components/A.astro'])
		delay.ms = 50
		const slow = fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await new Promise(resolve => setTimeout(resolve, 5))

		await fs.writeFile('src/components/B.astro', CARD)
		state.revision = 3
		host.invalidate(['src/components/B.astro'])
		delay.ms = 0
		const { body: fast } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await slow
		const { body: after } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(Object.keys(fast.componentDefinitions).sort()).toEqual(['A', 'B', 'Card'])
		expect(Object.keys(after.componentDefinitions).sort()).toEqual(['A', 'B', 'Card'])
	})

	test('a superseded load that fails answers its caller with the error; a request after the invalidate gets the newer definitions', async () => {
		const fs = projectWithPosts()
		const { store, state, savedAt } = revisionStore()
		const host = await hostOver(fs, { definitions: store })

		await fs.writeFile('src/components/A.astro', CARD)
		state.revision = 2
		host.invalidate(['src/components/A.astro'])
		state.loadDelay = 40
		state.failLoads = 1
		const oldCaller = fetchJson<GlobalManifest>(host, '/cms-manifest.json').then(
			({ body }) => Object.keys(body.componentDefinitions).sort(),
			(error: Error) => error.message,
		)
		await new Promise(resolve => setTimeout(resolve, 5))

		await fs.writeFile('src/components/B.astro', CARD)
		state.revision = 3
		host.invalidate(['src/components/B.astro'])
		state.loadDelay = 0
		const { body: newer } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await settle()

		expect(await oldCaller).toBe('store unavailable')
		expect(Object.keys(newer.componentDefinitions).sort()).toEqual(['A', 'B', 'Card'])
		expect(savedAt(2)).toBeUndefined()
		expect(Object.keys(savedAt(3)?.components ?? {}).sort()).toEqual(['A', 'B', 'Card'])
	})

	test('a request made during a burst of invalidates does not wait for the burst to end', async () => {
		const fs = projectWithPosts()
		const { store, state } = revisionStore()
		const host = await hostOver(fs, { definitions: store })
		const delay = slowComponentReads(fs)
		delay.ms = 40

		let written = 0
		const burstControl = { stopped: false }
		const burst = (async () => {
			const until = Date.now() + 1500
			while (!burstControl.stopped && Date.now() < until) {
				const path = `src/components/C${written++}.astro`
				await fs.writeFile(path, CARD)
				state.revision++
				host.invalidate([path])
				await new Promise(resolve => setTimeout(resolve, 20))
			}
			return 'burst ended'
		})()
		await new Promise(resolve => setTimeout(resolve, 10))
		const request = fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		const first = await Promise.race([request.then(() => 'answered'), burst])
		burstControl.stopped = true
		await burst
		const { body: during } = await request
		delay.ms = 0
		const { body: after } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(first).toBe('answered')
		expect(Object.keys(during.componentDefinitions)).toContain('Card')
		expect(Object.keys(after.componentDefinitions)).toHaveLength(written + 1)
	})

	test('a save that throws or rejects does not fail the start, and is logged', async () => {
		const logged = spyOn(console, 'error').mockImplementation(() => {})
		const rejecting = () => Promise.reject(new Error('store down'))
		const throwing = () => {
			throw new Error('store down')
		}
		try {
			// A rejection that escaped would fail this test: bun fails a test on an unhandled rejection.
			for (const save of [rejecting, throwing]) {
				const host = await hostOver(projectWithPosts(), { definitions: { load: async () => ({ save }) } })
				const { body } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
				expect(Object.keys(body.componentDefinitions)).toEqual(['Card'])
			}
			await settle()
			expect(logged.mock.calls.map(([message, error]) => [message, error instanceof Error ? error.message : error])).toEqual([
				['[cms] Saving the editor definitions failed:', 'store down'],
				['[cms] Saving the editor definitions failed:', 'store down'],
			])
		} finally {
			logged.mockRestore()
		}
	})

	test('a component change saves whole definitions under the new revision without reading an entry', async () => {
		const fs = projectWithPosts()
		const reads = countScanReads(fs)
		const { store, state, savedAt } = revisionStore()
		const host = await hostOver(fs, { definitions: store, collections: { posts: { label: 'Articles' } } })
		await settle()

		reads.length = 0
		await fs.writeFile('src/components/Hero.astro', '<section>Hero</section>\n')
		state.revision = 2
		host.invalidate(['src/components/Hero.astro'])
		await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await settle()

		expect(reads.filter(path => path.startsWith('src/content/'))).toEqual([])
		const saved = savedAt(2)
		expect(Object.keys(saved?.components ?? {}).sort()).toEqual(['Card', 'Hero'])
		// As scanned: the overrides the host laid over its collections are not saved.
		expect(saved?.collections).toEqual(savedAt(1)?.collections)
		expect(saved?.colors).toEqual(savedAt(1)?.colors)
	})

	test('after a write through the editor API, a component change saves the collections as the files are now', async () => {
		const fs = projectWithPosts()
		const { store, state, savedAt } = revisionStore()
		const host = await hostOver(fs, { definitions: store })
		await settle()

		const created = await fetchJson<{ success: boolean }>(host, '/_nua/cms/markdown/create', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ collection: 'posts', title: 'Third post', slug: 'third' }),
		})
		expect(created.body.success).toBe(true)

		await fs.writeFile('src/components/Hero.astro', '<section>Hero</section>\n')
		state.revision = 2
		host.invalidate(['src/components/Hero.astro'])
		const { body } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await settle()

		expect(body.collectionDefinitions.posts?.entryCount).toBe(3)
		expect(savedAt(2)?.collections.posts?.entryCount).toBe(3)
		expect(Object.keys(savedAt(2)?.components ?? {}).sort()).toEqual(['Card', 'Hero'])
	})

	/** Delays each read of a collection entry by `delay.ms`, as a slow remote storage would. */
	function slowEntryReads(fs: MemoryFileSystem): { ms: number } {
		const delay = { ms: 0 }
		const readFile = fs.readFile
		fs.readFile = async path => {
			if (delay.ms > 0 && path.startsWith('src/content/')) await new Promise(resolve => setTimeout(resolve, delay.ms))
			return readFile(path)
		}
		return delay
	}

	test('a request after a collection load another request still runs loads the collections itself, and saves the whole', async () => {
		const fs = projectWithPosts()
		const { store, state, savedAt } = revisionStore()
		const host = await hostOver(fs, { definitions: store })
		const delay = slowEntryReads(fs)

		await fs.writeFile('src/content/posts/third.md', POST.replace('First', 'Third'))
		state.revision = 2
		host.invalidate(['src/content/posts/third.md'])
		delay.ms = 50
		const slow = fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await new Promise(resolve => setTimeout(resolve, 5))

		await fs.writeFile('src/components/Hero.astro', '<section>Hero</section>\n')
		state.revision = 3
		host.invalidate(['src/components/Hero.astro'])
		delay.ms = 0
		const { body: both } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await slow
		await settle()

		expect(Object.keys(both.componentDefinitions).sort()).toEqual(['Card', 'Hero'])
		expect(both.collectionDefinitions.posts?.entryCount).toBe(3)
		// The collection load was superseded and is not saved. The later request did not wait for it, which
		// another request started: it loaded the collections beside the components itself, so its load is whole and current.
		expect(savedAt(2)).toBeUndefined()
		expect(Object.keys(savedAt(3)?.components ?? {}).sort()).toEqual(['Card', 'Hero'])
		expect(savedAt(3)?.collections.posts?.entries?.length).toBe(3)

		state.revision = 4
		host.invalidate(['src/components/Card.astro'])
		await fetchJson<GlobalManifest>(host, '/cms-manifest.json')
		await settle()
		expect(Object.keys(savedAt(4)?.components ?? {}).sort()).toEqual(['Card', 'Hero'])
		expect(savedAt(4)?.collections.posts?.entries?.length).toBe(3)
	})

	test('a load that failed is not kept: the next use loads again', async () => {
		const fs = projectWithPosts()
		const { store, state } = revisionStore()
		const host = await hostOver(fs, { definitions: store })

		await fs.writeFile('src/components/Hero.astro', '<section>Hero</section>\n')
		state.revision = 2
		state.failLoads = 1
		host.invalidate(['src/components/Hero.astro'])
		const failed = await host.fetch(new Request('http://preview.test/cms-manifest.json')).then(() => 'served', (error: Error) => error.message)
		const { body } = await fetchJson<GlobalManifest>(host, '/cms-manifest.json')

		expect(failed).toBe('store unavailable')
		expect(state.loads).toBe(3)
		expect(Object.keys(body.componentDefinitions).sort()).toEqual(['Card', 'Hero'])
	})
})
