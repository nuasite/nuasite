import { describe, expect, test } from 'bun:test'
import { deleteAcrossItems, getListItemMarks, getListItems, listItemsOfHtml, moveItem, splitItem } from '../../src/editor/list-editing'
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
	/** `original` are the marks of the page the edit began on, when that is not this render. */
	async function save(template: string, rendered: string, line: number, items: string[], marks?: string[], original?: string[]): Promise<string> {
		const { entries, html } = await render(getCtx(), template, rendered, line)
		const page = document.createElement('div')
		page.innerHTML = html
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
			listItemMarks: marks,
			originalListItems: itemsOf(rendered),
			originalListItemMarks: original ?? getListItemMarks(page.querySelector('ul, ol')!),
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
		['an expression', 'code', '<ul>\n\t{tools.map(tool => <li>{tool}</li>)}\n</ul>', '<ul><li>Spade</li><li>Hose</li></ul>'],
		['an expression in an item', 'code', '<ul>\n\t<li>{tool}</li>\n</ul>', '<ul><li>Spade</li></ul>'],
		['an expression in an opening tag', 'code', '<ul>\n\t<li class={first}>Spade</li>\n</ul>', '<ul><li class="first">Spade</li></ul>'],
		['a template literal in an opening tag', 'code', '<ul>\n\t<li class=`first`>Spade</li>\n</ul>', '<ul><li class="first">Spade</li></ul>'],
		['a spread in an opening tag', 'code', '<ul>\n\t<li {...rest}>Spade</li>\n</ul>', '<ul><li>Spade</li></ul>'],
		['a directive in an opening tag', 'code', '<ul>\n\t<li transition:name="spade">Spade</li>\n</ul>', '<ul><li>Spade</li></ul>'],
		['the address of a field', 'code', '<ul>\n\t<li data-nua-field="a/b#c">Spade</li>\n</ul>', '<ul><li data-nua-field="a/b#c">Spade</li></ul>'],
		['a component', 'content', '<ul>\n\t<li><Icon /> Spade</li>\n</ul>', '<ul><li>Spade</li></ul>'],
		['an image', 'content', '<ul>\n\t<li><img src="/a.png" alt=""> Spade</li>\n</ul>', '<ul><li><img src="/a.png" alt=""> Spade</li></ul>'],
		['a link', 'link', '<ul>\n\t<li class="a"><a href="/a">Spade</a></li>\n</ul>', '<ul><li class="a"><a href="/a">Spade</a></li></ul>'],
		['an icon span', 'content', '<ul>\n\t<li><span class="icon"></span>Spade</li>\n</ul>', '<ul><li><span class="icon"></span>Spade</li></ul>'],
		['a nested list', 'nested', '<ul>\n\t<li>Tools<ul><li>Spade</li></ul></li>\n</ul>', '<ul><li>Tools<ul><li>Spade</li></ul></li></ul>'],
		['a comment', 'code', '<ul>\n\t<!-- tools -->\n\t<li>Spade</li>\n</ul>', '<ul><li>Spade</li></ul>'],
		['text around it', 'around', '<ul>\n\t<li>Spade</li>\n</ul>', '<div>Bring these: <ul><li>Spade</li></ul></div>'],
		['formatted text around it', 'around', '<ul>\n\t<li>Spade</li>\n</ul>', '<div><strong>Bring</strong><ul><li>Spade</li></ul></div>'],
		['another class than the page shows', 'uncertain', '<ul>\n\t<li class="b">Spade</li>\n</ul>', '<ul><li class="a">Spade</li></ul>'],
	])('a list with %s keeps its items as separate elements, and says why (%s)', async (_what, reason, template, rendered) => {
		const { entries, html } = await render(getCtx(), template, rendered, 1)
		expect(html).toContain(`data-cms-split-list="${reason}"`)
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

		test('is found with attributes on its items, and says why another one is not', async () => {
			const classed = '<ul><li class="mb-2">Spade</li><li class="mb-2 last">Hose</li></ul>'
			await getCtx().writeFile(FILE, `${classed}\n<ul><li><a href="/a">Rake</a></li></ul>\n`)
			const { entries, html } = await process(`${classed}<ul><li><a href="/a">Rake</a></li></ul><ul><li>Elsewhere</li></ul>`)
			expect(listOf(entries)).toMatchObject({ sourcePath: FILE, sourceLine: 1, sourceSnippet: classed })
			expect([...html.matchAll(/data-cms-split-list="(\w+)"/g)].map(match => match[1])).toEqual(['link', 'uncertain'])
		})
	})

	describe('with attributes on its items', () => {
		const SAME = '<ul>\n\t<li class="mb-2">TypeScript</li>\n\t<li class="mb-2">Rust &amp; C</li>\n</ul>\n'
		const MIXED =
			'<ul>\n\t<li id="a" class="first" value="1">Spade</li>\n\t<li\n\t\tclass=\'mb-2\' hidden>Rake</li>\n\t<li class="last" data-id="7">Hose</li>\n</ul>\n'
		const [FIRST, SECOND, LAST] = ['<li id="a" class="first" value="1">', "<li\n\t\tclass='mb-2' hidden>", '<li class="last" data-id="7">']
		const body = (saved: string) => saved.replace(/^<ul>\n\t|\n<\/ul>\n$/g, '').split(/(?<=<\/li>)\n\t/)

		/** The list as the page shows it, in the editor's hands. */
		async function open(template: string): Promise<HTMLElement> {
			const { html } = await render(getCtx(), template, template.trim(), 1)
			document.body.innerHTML = html
			return document.querySelector('ul')!
		}
		const caret = (node: Node, offset: number) => getSelection()!.collapse(node, offset)
		const saveList = (template: string, list: HTMLElement) => save(template, template.trim(), 1, getListItems(list), getListItemMarks(list))

		test('is one entry, and each item says which tag it has', async () => {
			const { entries } = await render(getCtx(), SAME, SAME.trim(), 1)
			expect(Object.values(entries)).toHaveLength(1)
			const tagsOf = async (template: string) => getListItemMarks(await open(template)).map(decodeURIComponent)
			expect(await tagsOf(SAME)).toEqual(['<li class="mb-2">', '<li class="mb-2">'])
			expect(await tagsOf(MIXED)).toEqual([FIRST, SECOND, LAST])
		})

		test('an edit begun while all items had one tag is written once the page shows the tag another person gave one of them', async () => {
			const list = await open(SAME)
			list.children[1]!.textContent = 'Rust'
			const changed = SAME.replace('class="mb-2"', 'class="mb-2 wide"')
			const patched = getListItemMarks(await open(changed))
			// The edit is painted back over the new render, so its items have the tags it began with.
			expect(await save(changed, changed.trim(), 1, getListItems(list), getListItemMarks(list), patched)).toBe(SAME.replace('Rust &amp; C', 'Rust'))
			// Before that the page does not know of the change.
			const unpatched = save(changed, changed.trim(), 1, getListItems(list), getListItemMarks(list), getListItemMarks(await open(SAME)))
			await expect(unpatched).rejects.toThrow('no longer in the file')
		})

		test('the same on all of them: a new item has it, at the start, in the middle and at the end', async () => {
			const list = await open(SAME)
			caret(list.children[0]!.firstChild!, 0)
			splitItem(list)
			list.children[0]!.textContent = 'First'
			caret(list.children[1]!.firstChild!, 4)
			splitItem(list)
			caret(list.lastElementChild!.firstChild!, 8)
			splitItem(list)
			list.lastElementChild!.textContent = 'Last'
			expect(list.querySelectorAll('li.mb-2')).toHaveLength(5)
			expect(await saveList(SAME, list)).toBe(
				`<ul>\n\t${['First', 'Type', 'Script', 'Rust &amp; C', 'Last'].map(item => `<li class="mb-2">${item}</li>`).join('\n\t')}\n</ul>\n`,
			)
		})

		test('different ones: an item keeps its tag as written, a new one has that of its neighbour without what is unique', async () => {
			const list = await open(MIXED)
			caret(list.children[0]!.firstChild!, 0)
			splitItem(list)
			list.children[0]!.textContent = 'Zero'
			caret(list.children[1]!.firstChild!, 5)
			splitItem(list)
			list.children[2]!.textContent = 'After'
			caret(list.lastElementChild!.firstChild!, 2)
			splitItem(list)
			expect([...list.querySelectorAll('[id], [value], [data-id]')].map(item => item.textContent)).toEqual(['Spade', 'Ho'])
			expect(body(await saveList(MIXED, list))).toEqual([
				'<li class="first">Zero</li>',
				`${FIRST}Spade</li>`,
				'<li class="first">After</li>',
				`${SECOND}Rake</li>`,
				`${LAST}Ho</li>`,
				'<li class="last">se</li>',
			])
		})

		test('an item keeps its tag when it moves, is reworded, or another one is joined to it or removed', async () => {
			const moved = await open(MIXED)
			caret(moved.children[2]!.firstChild!, 1)
			moveItem(moved, 'up')
			moveItem(moved, 'up')
			moved.children[0]!.textContent = 'Long hose'
			expect(body(await saveList(MIXED, moved))).toEqual([`${LAST}Long hose</li>`, `${FIRST}Spade</li>`, `${SECOND}Rake</li>`])

			const joined = await open(MIXED)
			caret(joined.children[1]!.firstChild!, 0)
			deleteAcrossItems(joined, 'backward')
			expect(body(await saveList(MIXED, joined))).toEqual([`${FIRST}SpadeRake</li>`, `${LAST}Hose</li>`])

			const removed = await open(MIXED)
			removed.children[0]!.textContent = ''
			expect(body(await saveList(MIXED, removed))).toEqual([`${SECOND}Rake</li>`, `${LAST}Hose</li>`])
		})

		test('taking back an empty item put before another leaves the other as it was', async () => {
			const list = await open(MIXED)
			const before = list.innerHTML
			caret(list.children[0]!.firstChild!, 0)
			splitItem(list)
			expect(list.children).toHaveLength(4)
			deleteAcrossItems(list, 'backward')
			expect(list.innerHTML).toBe(before)
		})

		test('items that read the same are told apart, and of two claiming to be one only the first is', async () => {
			const template = '<ul>\n\t<li class="a">Spade</li>\n\t<li class="b">Spade</li>\n</ul>\n'
			const [a, b] = getListItemMarks(await open(template))
			expect(body(await save(template, template.trim(), 1, ['Spade'], [b!]))).toEqual(['<li class="b">Spade</li>'])
			expect(body(await save(template, template.trim(), 1, ['Spade', 'Spade'], [b!, a!]))).toEqual([
				'<li class="b">Spade</li>',
				'<li class="a">Spade</li>',
			])
			const own = '<ul><li id="a">Spade</li></ul>'
			const [mark] = getListItemMarks(await open(own))
			expect(await save(own, own, 1, ['Spade', 'Hose'], [mark!, mark!])).toBe('<ul><li id="a">Spade</li><li>Hose</li></ul>')
		})

		test('is refused when the tags changed since the page was rendered, or the items do not say which they are', async () => {
			const marks = getListItemMarks(await open(MIXED))
			const changed = MIXED.replace('class="last"', 'class="end"')
			const items = ['Spade', 'Rake', 'Hose', 'Pot']
			await expect(save(changed, changed.trim(), 1, items, [...marks, `+${marks[2]}`], marks)).rejects.toThrow('no longer in the file')
			await expect(save(MIXED, MIXED.trim(), 1, items)).rejects.toThrow('no longer in the file')
			const others = ['%', encodeURIComponent('<li {...props}>'), encodeURIComponent('<li>Pot</li><li>'), encodeURIComponent('<li onclick="go()">')]
			for (const mark of others) await expect(save(MIXED, MIXED.trim(), 1, ['Spade'], [mark])).rejects.toThrow('no longer in the file')
		})

		test('an edit that goes on after a save, or takes back what was saved, is written again', async () => {
			const list = await open(MIXED)
			caret(list.children[0]!.firstChild!, 5)
			splitItem(list)
			list.children[1]!.textContent = 'Fork'
			const first = await saveList(MIXED, list)

			// The page still holds the items as they were edited, or put back over the new render.
			list.children[1]!.textContent = 'Fork two'
			const second = await save(first, first.trim(), 1, getListItems(list), getListItemMarks(list))
			expect(body(second)).toEqual([`${FIRST}Spade</li>`, '<li class="first">Fork two</li>', `${SECOND}Rake</li>`, `${LAST}Hose</li>`])

			// With the item it was made from gone, the new one still has its tag.
			list.children[0]!.remove()
			const third = await save(second, second.trim(), 1, getListItems(list), getListItemMarks(list))
			expect(body(third)).toEqual(['<li class="first">Fork two</li>', `${SECOND}Rake</li>`, `${LAST}Hose</li>`])

			// Undo after the save: the removed item comes back as it was.
			const before = await open(MIXED)
			expect(body(await save(third, third.trim(), 1, getListItems(before), getListItemMarks(before)))).toEqual([
				`${FIRST}Spade</li>`,
				`${SECOND}Rake</li>`,
				`${LAST}Hose</li>`,
			])
		})

		test('of two lists with the same items the one on its own line is written', async () => {
			const template = SAME + SAME
			const saved = await save(template, SAME.trim(), 5, ['TypeScript', 'Rust &amp; C', 'Go'])
			expect(saved).toBe(SAME + SAME.replace('</li>\n</ul>', '</li>\n\t<li class="mb-2">Go</li>\n</ul>'))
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
