import { describe, expect, test } from 'bun:test'
import { listItemsOfHtml } from '../../src/editor/list-editing'
import type { ChangePayload } from '../../src/editor/types'
import { applyChanges } from '../../src/handlers/source-writer'
import { processHtml, type ProcessHtmlOptions } from '../../src/html-processor'
import type { ManifestEntry } from '../../src/types'
import { generateSourceHash } from '../../src/utils'
import { createOptions, sharedGenerator, type TempDirContext, withTempDir } from '../utils'

const FILE = 'src/pages/index.astro'

/** The page as the dev server renders `template`: each element of `list` carries the file and line it came from. */
async function render(ctx: TempDirContext, template: string, list: string, line: number, options: Partial<ProcessHtmlOptions> = {}) {
	await ctx.writeFile(FILE, template)
	const annotated = list.replace(/<(ul|ol|li|strong|a|span)(?=[\s>])/g, `<$1 data-astro-source-file="${FILE}" data-astro-source-loc="${line}:2"`)
	return processHtml(annotated, '/', createOptions({ generateManifest: true, plainLists: true, ...options }), sharedGenerator.getNextId)
}

function listOf(entries: Record<string, ManifestEntry>): ManifestEntry | undefined {
	return Object.values(entries).find(entry => entry.isList)
}

/** The items of a rendered list, as the editor sends them. */
function itemsOf(rendered: string): string[] {
	const list = document.createElement('div')
	list.innerHTML = rendered
	return listItemsOfHtml(list.firstElementChild!.innerHTML)
}

const TEMPLATE = `---
const title = 'Garden'
---
<h1>{title}</h1>
<ul class="tools">
	<li>Spade</li>
	<li><strong>Sharp</strong> shears</li>
	<li>Hose &amp; reel</li>
</ul>
<p>Spade</p>
`
const RENDERED = '<ul class="tools"><li>Spade</li><li><strong>Sharp</strong> shears</li><li>Hose &amp; reel</li></ul>'

withTempDir('A list its template spells out', getCtx => {
	async function save(template: string, rendered: string, line: number, items: string[]): Promise<string> {
		const { entries } = await render(getCtx(), template, rendered, line)
		const entry = listOf(entries)!
		const change: ChangePayload = {
			cmsId: entry.id,
			newValue: '',
			originalValue: entry.text,
			sourcePath: entry.sourcePath!,
			sourceLine: entry.sourceLine!,
			sourceSnippet: entry.sourceSnippet!,
			sourceFileHash: generateSourceHash(template),
			listItems: items,
			originalListItems: itemsOf(rendered),
		}
		const manifest = { entries, components: {}, componentDefinitions: {} }
		const result = await applyChanges(template, [change], manifest, FILE, 'http://localhost/')
		if (result.failedChanges.length > 0) throw new Error(result.failedChanges[0]!.error)
		return result.newContent
	}

	test('is one entry, and its items have none', async () => {
		const { html, entries } = await render(getCtx(), TEMPLATE, RENDERED, 5)
		expect(Object.keys(entries)).toHaveLength(1)
		expect(listOf(entries)).toMatchObject({ tag: 'ul', text: 'Spade\nSharp shears\nHose & reel', sourcePath: FILE, sourceLine: 5 })
		expect(listOf(entries)!.sourceSnippet).toBe(TEMPLATE.slice(TEMPLATE.indexOf('<ul'), TEMPLATE.indexOf('<p>') - 1))
		expect(html).not.toContain('data-astro-source')
		expect(html.match(/data-cms-id/g)).toHaveLength(1)
	})

	test.each([
		['an expression', '<ul>\n\t{tools.map(tool => <li>{tool}</li>)}\n</ul>', '<ul><li>Spade</li><li>Hose</li></ul>'],
		['an expression in an item', '<ul>\n\t<li>{tool}</li>\n</ul>', '<ul><li>Spade</li></ul>'],
		['a class on an item', '<ul>\n\t<li class="first">Spade</li>\n</ul>', '<ul><li class="first">Spade</li></ul>'],
		['a component', '<ul>\n\t<li><Icon /> Spade</li>\n</ul>', '<ul><li>Spade</li></ul>'],
		['an image', '<ul>\n\t<li><img src="/a.png" alt=""> Spade</li>\n</ul>', '<ul><li><img src="/a.png" alt=""> Spade</li></ul>'],
		['a link', '<ul>\n\t<li><a href="/a">Spade</a></li>\n</ul>', '<ul><li><a href="/a">Spade</a></li></ul>'],
		['an icon span', '<ul>\n\t<li><span class="icon"></span>Spade</li>\n</ul>', '<ul><li><span class="icon"></span>Spade</li></ul>'],
		['a nested list', '<ul>\n\t<li>Tools<ul><li>Spade</li></ul></li>\n</ul>', '<ul><li>Tools<ul><li>Spade</li></ul></li></ul>'],
		['a comment', '<ul>\n\t<!-- tools -->\n\t<li>Spade</li>\n</ul>', '<ul><li>Spade</li></ul>'],
		['text around it', '<ul>\n\t<li>Spade</li>\n</ul>', '<div>Bring these: <ul><li>Spade</li></ul></div>'],
		['formatted text around it', '<ul>\n\t<li>Spade</li>\n</ul>', '<div><strong>Bring</strong><ul><li>Spade</li></ul></div>'],
	])('a list with %s keeps its items as separate elements', async (_what, template, rendered) => {
		const { entries } = await render(getCtx(), template, rendered, 1)
		expect(listOf(entries)).toBeUndefined()
		expect(Object.values(entries).some(entry => entry.tag !== 'ul')).toBe(true)
	})

	describe('on a server that does not say where elements come from', () => {
		const COMPONENT = 'src/components/Tools.astro'
		const process = (html: string) =>
			processHtml(html, '/', createOptions({ generateManifest: true, plainLists: true, pageFiles: [FILE] }), sharedGenerator.getNextId)

		test('is found by what it says, in the page or in a component it imports', async () => {
			await getCtx().writeFile(FILE, TEMPLATE)
			expect(listOf((await process(RENDERED)).entries)).toMatchObject({ sourcePath: FILE, sourceLine: 5 })

			await getCtx().writeFile(COMPONENT, `---\nconst sample = '<ul><li>Rake</li></ul>'\n---\n<ul>\n\t<li>Rake</li>\n</ul>\n`)
			await getCtx().writeFile('src/pages/other.astro', `---\nimport Tools from '../components/Tools.astro'\n---\n<Tools />\n`)
			const options = createOptions({ generateManifest: true, plainLists: true, pageFiles: ['src/pages/other.astro'] })
			const { entries } = await processHtml('<ul><li>Rake</li></ul>', '/other', options, sharedGenerator.getNextId)
			expect(listOf(entries)).toMatchObject({ sourcePath: COMPONENT, sourceLine: 4 })
		})

		test('keeps its items as separate elements when two lists say the same', async () => {
			await getCtx().writeFile(FILE, `${TEMPLATE}${TEMPLATE.slice(TEMPLATE.indexOf('<ul'))}`)
			expect(listOf((await process(RENDERED)).entries)).toBeUndefined()
			await getCtx().writeFile(FILE, TEMPLATE)
			expect(listOf((await process(RENDERED + RENDERED)).entries)).toBeUndefined()
			expect(listOf((await process('<ul><li>Not in the template</li></ul>')).entries)).toBeUndefined()
		})
	})

	test('stays as it was where matching is off or the caller does not ask for lists', async () => {
		expect(listOf((await render(getCtx(), TEMPLATE, RENDERED, 5, { editing: 'explicit' })).entries)).toBeUndefined()
		const items = Object.values((await render(getCtx(), TEMPLATE, RENDERED, 5, { plainLists: false })).entries)
		expect(items.map(entry => entry.tag)).toEqual(['li', 'li', 'li'])
	})

	test('a save adds, removes and moves items and leaves the rest of the file alone', async () => {
		const saved = await save(TEMPLATE, RENDERED, 5, ['Hose &amp; reel', 'Rake', '<strong>Sharp</strong> shears'])
		expect(saved).toBe(TEMPLATE.replace(
			/<ul[\s\S]*<\/ul>/,
			'<ul class="tools">\n\t<li>Hose &amp; reel</li>\n\t<li>Rake</li>\n\t<li><strong>Sharp</strong> shears</li>\n</ul>',
		))
	})

	test('an item that did not change keeps the spelling of its source', async () => {
		const template = '<ul>\n\t<li>\n\t\tRakes &ndash; <strong class="x">two</strong>\n\t</li>\n\t<li>Hose</li>\n</ul>\n'
		const rendered = '<ul><li>\n\t\tRakes – <strong class="x" data-astro-cid-abc>two</strong>\n\t</li><li>Hose</li></ul>'
		const saved = await save(template, rendered, 1, ['Rakes – <strong class="x">two</strong>', 'Long hose', 'Spade'])
		expect(saved).toBe('<ul>\n\t<li>\n\t\tRakes &ndash; <strong class="x">two</strong>\n\t</li>\n\t<li>Long hose</li>\n\t<li>Spade</li>\n</ul>\n')
	})

	test('an item keeps a non-breaking space the editor sends as a plain one', async () => {
		const saved = await save(
			'<ul><li>10&nbsp;<strong>kg</strong></li><li>Hose</li></ul>',
			'<ul><li>10&nbsp;<strong>kg</strong></li><li>Hose</li></ul>',
			1,
			['10 <strong>kg</strong>', 'Long hose'],
		)
		expect(saved).toBe('<ul><li>10&nbsp;<strong>kg</strong></li><li>Long hose</li></ul>')
	})

	test('typed braces stay text, empty items go, and a list on one line stays on it', async () => {
		const saved = await save('<ul><li>Spade</li></ul>', '<ul><li>Spade</li></ul>', 1, ['Spade', '', '{soil} &lt;b&gt;'])
		expect(saved).toBe('<ul><li>Spade</li><li>&#123;soil&#125; &lt;b&gt;</li></ul>')
	})

	test('a save with no item left, or with markup an item cannot hold, is refused', async () => {
		expect(save(TEMPLATE, RENDERED, 5, ['', ' '])).rejects.toThrow('at least one item')
		expect(save(TEMPLATE, RENDERED, 5, ['Spade', '<img src="x">Hose'])).rejects.toThrow('only text and inline formatting')
	})

	test('of two lists the one on its own line is written', async () => {
		const template = '<ul>\n\t<li>Spade</li>\n</ul>\n<ul>\n\t<li>Spade</li>\n</ul>\n'
		expect(await save(template, '<ul><li>Spade</li></ul>', 4, ['Hose'])).toBe('<ul>\n\t<li>Spade</li>\n</ul>\n<ul>\n\t<li>Hose</li>\n</ul>\n')
	})

	test('two equal lists on one line keep their items as separate elements', async () => {
		const template = '<div><ul><li>Spade</li></ul><ul><li>Spade</li></ul></div>'
		expect(listOf((await render(getCtx(), template, template, 1)).entries)).toBeUndefined()
	})

	test('is refused when the source has an item the page did not show, or the list has moved', async () => {
		const { entries } = await render(getCtx(), TEMPLATE, RENDERED, 5)
		const entry = listOf(entries)!
		const change: ChangePayload = {
			cmsId: entry.id,
			origin: { page: '/', tag: 'ul', text: entry.text },
			newValue: 'Spade',
			originalValue: entry.text,
			sourcePath: FILE,
			sourceLine: 5,
			sourceSnippet: entry.sourceSnippet!,
			listItems: ['Spade'],
			originalListItems: itemsOf(RENDERED),
		}
		const manifest = { entries, components: {}, componentDefinitions: {} }
		const refused = async (template: string, sent: ChangePayload) => {
			const { newContent, failedChanges } = await applyChanges(template, [sent], manifest, FILE, 'http://localhost/')
			expect(newContent).toBe(template)
			expect(failedChanges).toHaveLength(1)
		}
		// The page was rendered before someone added the item, or the bold text, that the manifest already has.
		await refused(TEMPLATE, { ...change, originalListItems: ['Spade', 'Hose &amp; reel'] })
		await refused(TEMPLATE, { ...change, originalListItems: ['Spade', 'Sharp shears', 'Hose &amp; reel'] })
		await refused(TEMPLATE, { ...change, originalListItems: undefined })
		await refused(`<hr>\n${TEMPLATE}`, change)
		await refused(TEMPLATE.replace('\t<li>Spade</li>', '\t<li>Rake</li>\n\t<li>Spade</li>'), change)
	})

	test('an item that ends with a line break does not refuse the save', async () => {
		expect(await save('<ul><li>Spade<br /></li><li>Hose</li></ul>', '<ul><li>Spade<br></li><li>Hose</li></ul>', 1, ['Spade', 'Rake']))
			.toContain('<li>Rake</li></ul>')
	})

	test('its items and its colour are saved together', async () => {
		const template = '<ul class="text-red-500">\n\t<li>Spade</li>\n</ul>\n'
		const { entries } = await render(getCtx(), template, '<ul class="text-red-500"><li>Spade</li></ul>', 1)
		const entry = listOf(entries)!
		const place = { sourcePath: FILE, sourceLine: 1, sourceSnippet: entry.sourceSnippet! }
		const common = { cmsId: entry.id, origin: { page: '/', tag: 'ul', text: entry.text }, ...place }
		const items: ChangePayload = {
			...common,
			newValue: 'Spade\nHose',
			originalValue: entry.text,
			listItems: ['Spade', 'Hose'],
			originalListItems: ['Spade'],
		}
		const color: ChangePayload = {
			...common,
			newValue: '',
			originalValue: '',
			styleChange: { oldClass: 'text-red-500', newClass: 'text-blue-500', type: 'text', ...place },
		}
		const { newContent } = await applyChanges(
			template,
			[color, items],
			{ entries, components: {}, componentDefinitions: {} },
			FILE,
			'http://localhost/',
		)
		expect(newContent).toBe('<ul class="text-blue-500">\n\t<li>Spade</li>\n\t<li>Hose</li>\n</ul>\n')
	})

	test('plain text from an editor that does not know lists is refused, not written over the items', async () => {
		const { entries } = await render(getCtx(), TEMPLATE, RENDERED, 5)
		const entry = listOf(entries)!
		const change: ChangePayload = {
			cmsId: entry.id,
			newValue: 'SpadeSharp shears',
			originalValue: entry.text,
			sourcePath: FILE,
			sourceLine: 5,
			sourceSnippet: entry.sourceSnippet!,
		}
		const result = await applyChanges(TEMPLATE, [change], { entries, components: {}, componentDefinitions: {} }, FILE, 'http://localhost/')
		expect(result.newContent).toBe(TEMPLATE)
		expect(result.failedChanges).toHaveLength(1)
	})
})
