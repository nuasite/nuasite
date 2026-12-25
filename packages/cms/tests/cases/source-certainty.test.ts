import { parse } from '@astrojs/compiler'
import { createEditorHost } from '@nuasite/cms/editor-host'
import { describe, expect, test } from 'bun:test'
import { nodeCompileAstro } from '../../src/project/default-node.ts'
import type { ManifestEntry } from '../../src/types'
import { createMemoryFileSystem } from '../utils/memory-fs'

const html = (body: string) => `<html><head></head><body>${body}</body></html>`

/** The entries of a page rendered without source annotations, each also asked for as the editor does on a click. */
async function entriesOf(files: Record<string, string>, body: string, page = '/'): Promise<ManifestEntry[]> {
	const host = await createEditorHost({
		root: '/project',
		fs: createMemoryFileSystem(files),
		parseAstro: parse,
		compileAstro: nodeCompileAstro,
	})
	await host.processPage(page, html(body))
	const manifest = async (query = ''): Promise<ManifestEntry[]> => {
		const response = await host.fetch(new Request(`http://preview.test${page === '/' ? '/index' : page}.json${query}`))
		if (!response) throw new Error('The host did not answer')
		const { entries }: { entries: Record<string, ManifestEntry> } = await response.json()
		return Object.values(entries)
	}
	for (const { id } of await manifest()) await manifest(`?locate=${id}`)
	return manifest()
}

const sourceOf = (entries: ManifestEntry[], text: string) => entries.filter(entry => entry.text === text).map(entry => entry.sourcePath)

describe('text and images without a source annotation', () => {
	const LIST = '<ul>\n<li>Sow in spring</li>\n<li>Harvest in autumn</li>\n</ul>'
	const MARKDOWN_PAGE =
		"---\nimport { getEntry, render } from 'astro:content'\nconst { Content } = await render(await getEntry('pages', 'home'))\n---\n"
		+ '<main><Content /></main>\n'
	const HOME = { 'src/content/pages/home.md': '---\ntitle: Home\n---\n\n- Sow in spring\n- Harvest in autumn\n' }

	test('a markdown list is not attributed to another page that spells out the same list', async () => {
		const files = { ...HOME, 'src/pages/index.astro': MARKDOWN_PAGE, 'src/pages/literal.astro': `<main>\n${LIST}\n</main>\n` }
		for (const rendered of [LIST, LIST.replace('<ul>', '<ul data-cms-markdown-content="">')]) {
			expect(sourceOf(await entriesOf(files, `<main>${rendered}</main>`), 'Sow in spring')).toEqual([undefined])
		}
		// The page that does spell it out keeps its source.
		expect(sourceOf(await entriesOf(files, `<main>${LIST}</main>`, '/literal'), 'Sow in spring')).toEqual(['src/pages/literal.astro'])
	})

	test('rendered markdown is not attributed to equal text in a component of its own page', async () => {
		const entries = await entriesOf({
			...HOME,
			'src/components/Footer.astro': '<footer>\n<p>Sow in spring</p>\n</footer>\n',
			'src/pages/index.astro': MARKDOWN_PAGE.replace('---\n', "---\nimport Footer from '../components/Footer.astro'\n") + '<Footer />\n',
		}, '<main><p data-cms-markdown-content="">Sow in spring</p></main><footer><p>Sow in spring</p></footer>')
		expect(sourceOf(entries, 'Sow in spring')).toEqual([undefined, 'src/components/Footer.astro'])
		expect(entries.filter(entry => entry.textResolved === false)).toHaveLength(1)
	})

	test('are found in what the page imports, a dynamic route included', async () => {
		const files = {
			'src/i18n/en.json': '{ "cta": "Order a box" }\n',
			'src/components/index.ts': "export { default as Card } from './Card.astro'\n",
			'src/components/Card.astro': '---\nimport en from \'../i18n/en.json\'\n---\n<h2>Our garden</h2>\n<p>{en.cta}</p>\n<img src="/garden.jpg" />\n',
			'src/pages/[...slug].astro': "---\nimport { Card } from '../components'\n---\n<Card />\n",
			'src/pages/other.astro': '<h2>Our garden</h2>\n<img src="/garden.jpg" />\n',
		}
		const entries = await entriesOf(files, '<h2>Our garden</h2><p>Order a box</p><img src="/garden.jpg">', '/a/b')
		expect(sourceOf(entries, 'Our garden')).toEqual(['src/components/Card.astro'])
		expect(sourceOf(entries, 'Order a box')).toEqual(['src/i18n/en.json'])
		expect(entries.find(entry => entry.imageMetadata)?.sourcePath).toBe('src/components/Card.astro')
	})

	test('have no source when several places of the page hold them', async () => {
		const files = {
			'src/components/Footer.astro': '<footer>\n<a>Contact</a>\n<img src="/logo.svg" />\n</footer>\n',
			'src/pages/index.astro':
				'---\nimport Footer from \'../components/Footer.astro\'\n---\n<a>Contact</a>\n<img src="/logo.svg" />\n<p>More</p>\n<p>More</p>\n<Footer />\n',
		}
		const entries = await entriesOf(
			files,
			'<a>Contact</a><img src="/logo.svg"><p>More</p><p>More</p><footer><a>Contact</a><img src="/logo.svg"></footer>',
		)
		expect(sourceOf(entries, 'Contact')).toEqual([undefined, undefined])
		expect(sourceOf(entries, 'More')).toEqual([undefined, undefined])
		expect(entries.filter(entry => entry.imageMetadata).map(entry => entry.sourcePath)).toEqual([undefined, undefined])
	})

	test('an image only another page holds has no source', async () => {
		const files = { 'src/pages/index.astro': '<main></main>\n', 'src/pages/other.astro': '<img src="/garden.jpg" />\n' }
		const entries = await entriesOf(files, '<main><img src="/garden.jpg"></main>')
		expect(entries.filter(entry => entry.imageMetadata).map(entry => entry.sourcePath)).toEqual([undefined])
	})
})

test('a prop of an annotated component is not traced to a page that passes the same text', async () => {
	const files = {
		'src/components/Card.astro': '---\nconst { title } = Astro.props\n---\n<h2>{title}</h2>\n',
		'src/pages/index.astro':
			"---\nimport Card from '../components/Card.astro'\nconst title = await (await fetch('https://api.test')).text()\n---\n<Card title={title} />\n",
		'src/pages/other.astro': '---\nimport Card from \'../components/Card.astro\'\n---\n<Card title="Our garden" />\n',
	}
	const heading = '<h2 data-astro-source-file="/project/src/components/Card.astro" data-astro-source-loc="4:1">Our garden</h2>'
	const [entry] = await entriesOf(files, heading)
	expect(entry).toMatchObject({ sourcePath: '/project/src/components/Card.astro', textResolved: false })
})
