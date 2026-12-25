import { expect, test } from 'bun:test'
import path from 'node:path'
import { processHtml } from '../../src/html-processor'
import { markdownRegionLookup } from '../../src/source-finder/markdown-region'
import type { CollectionDefinition } from '../../src/types'
import { createOptions, sharedGenerator, type TempDirContext, withTempDir } from '../utils'

const PAGE = 'src/pages/index.astro'
const WELCOME = 'src/content/pages/welcome.md'
const BODY = `We grow "vegetables" & herbs.

## What we do

- Sow in **spring**
- See [the calendar](/calendar)
`
const RENDERED = '<p data-cms-markdown-content>We grow “vegetables” &amp; herbs.</p>\n<h2 id="what-we-do">What we do</h2>\n'
	+ '<ul>\n<li>Sow in <strong>spring</strong></li>\n<li>See <a href="/calendar">the calendar</a></li>\n</ul>'

function collection(name: string, ...slugs: string[]): CollectionDefinition {
	const entries = slugs.map(slug => ({ slug, sourcePath: `src/content/${name}/${slug}.md` }))
	return { name, label: name, path: `src/content/${name}`, entryCount: slugs.length, fields: [], type: 'content', fileExtension: 'md', entries }
}

withTempDir('An entry body on a page that is not its own', getCtx => {
	async function writePage(ctx: TempDirContext): Promise<void> {
		await ctx.writeFile(PAGE, `---\nimport { getEntry } from 'astro:content'\nconst page = await getEntry('pages', 'welcome')\n---\n<main></main>\n`)
		await ctx.writeFile(WELCOME, `---\ntitle: Welcome\n---\n\n${BODY}`)
		await ctx.writeFile('src/content/pages/other.md', '---\ntitle: Other\n---\n\nSomething else.\n')
	}

	async function process(html: string, collections = { pages: collection('pages', 'welcome', 'other') }) {
		const options = createOptions({ generateManifest: true, findMarkdownRegion: markdownRegionLookup([PAGE], collections) })
		const result = await processHtml(html, '/', options, sharedGenerator.getNextId)
		expect(result.html).not.toContain('data-cms-markdown-content')
		return { ...result, regions: Object.values(result.entries).filter(entry => entry.contentPath) }
	}

	test('is one markdown region of its entry, found by its text', async () => {
		await writePage(getCtx())
		const { html, entries, regions } = await process(`<main><h1>Welcome</h1><div class="prose">${RENDERED}</div></main>`)
		expect(regions).toHaveLength(1)
		expect(regions[0]).toMatchObject({ tag: 'div', contentPath: WELCOME, collectionName: 'pages', collectionSlug: 'welcome' })
		expect(html).toContain('class="prose" data-cms-id')
		expect(Object.values(entries).map(entry => entry.tag).sort()).toEqual(['div', 'h1'])
	})

	test('is found by the file the renderer names, whatever it renders', async () => {
		await writePage(getCtx())
		const file = path.join(getCtx().tempDir, WELCOME)
		const { regions } = await process(`<div><p data-cms-markdown-content="${file}">From a directive</p></div>`)
		expect(regions.map(entry => entry.contentPath)).toEqual([WELCOME])
		const page = await process(`<div><p data-cms-markdown-content="${path.join(getCtx().tempDir, 'src/pages/about.md')}">Not an entry</p></div>`)
		expect(page.regions).toEqual([])
	})

	test('stays as it was when it is not certain whose it is, or its element holds more', async () => {
		await writePage(getCtx())
		expect((await process(`<main><h1>Welcome</h1>${RENDERED}</main>`)).regions).toEqual([])
		expect((await process(`<main>${RENDERED}<p>Written in the template</p></main>`)).regions).toEqual([])

		await getCtx().writeFile('src/content/pages/copy.md', BODY)
		expect((await process(`<div>${RENDERED}</div>`, { pages: collection('pages', 'welcome', 'copy') })).regions).toEqual([])
	})

	test('is not looked for in a collection the page does not read', async () => {
		await writePage(getCtx())
		await getCtx().writeFile('src/content/drafts/welcome.md', BODY)
		const collections = { pages: collection('pages', 'welcome'), drafts: collection('drafts', 'welcome') }
		expect((await process(`<div>${RENDERED}</div>`, collections)).regions.map(entry => entry.contentPath)).toEqual([WELCOME])
	})
})
