import { parse } from '@astrojs/compiler'
import { createEditorHost, type EditorHost } from '@nuasite/cms/editor-host'
import { describe, expect, test } from 'bun:test'
import { listItemsOfHtml } from '../../src/editor/list-editing'
import { getComponentPlacement } from '../../src/editor/manifest'
import { nodeCompileAstro } from '../../src/project/default-node.ts'
import type { ComponentInstance, ManifestEntry } from '../../src/types'
import { generateSourceHash } from '../../src/utils'
import { createMemoryFileSystem } from '../utils/memory-fs'

const PAGE = 'src/pages/index.astro'
const LAYOUT = 'src/layouts/Base.astro'
const STEPS = 'src/components/Steps.astro'
const TITLE = 'src/components/Title.astro'
const CARD = 'src/components/Card.astro'
const BOX = 'src/components/Box.astro'

const COMPONENTS = {
	[TITLE]: '<h2>{Astro.props.text}</h2>\n',
	// Nothing around its elements: a heading component, a paragraph and a list.
	[STEPS]: `---
import Title from './Title.astro'
---
<Title text="How it works" />
<p>First we look at the garden.</p>
<ul>
	<li>Measure</li>
	<li>Draw</li>
</ul>
`,
	[CARD]: '<article>\n\t<p>One card.</p>\n</article>\n',
	[BOX]: '<section><slot /></section>\n',
}

/** An element as the dev server renders it, with the file and place it comes from. */
function el(file: string, loc: string, tag: string, content: string): string {
	return `<${tag} data-astro-source-file="/project/${file}" data-astro-source-loc="${loc}">${content}</${tag}>`
}
const title = (text = 'How it works') => el(TITLE, '1:1', 'h2', text)
const paragraph = () => el(STEPS, '5:1', 'p', 'First we look at the garden.')
const list = () => el(STEPS, '6:1', 'ul', el(STEPS, '7:2', 'li', 'Measure') + el(STEPS, '8:2', 'li', 'Draw'))
const steps = () => title() + paragraph() + list()
const card = () => el(CARD, '1:1', 'article', el(CARD, '2:2', 'p', 'One card.'))
const box = (content: string) => el(BOX, '1:1', 'section', content)
const main = (content: string) => el(PAGE, '10:1', 'main', content)

const IMPORTS = `import Steps from '../components/Steps.astro'
import Title from '../components/Title.astro'
import Card from '../components/Card.astro'
import Box from '../components/Box.astro'
`
const page = (template: string, script = '') => `---\n${IMPORTS}${script}---\n<main>\n${template}\n</main>\n`
const ITEMS = "const items = [\n\t{ id: 'a' },\n\t{ id: 'b' },\n\t{ id: 'c' },\n]\n"

interface Manifest {
	entries: Record<string, ManifestEntry>
	components: Record<string, ComponentInstance>
}

async function open(source: string, body: string, files: Record<string, string> = {}) {
	const fs = createMemoryFileSystem({ ...COMPONENTS, [PAGE]: source, ...files })
	const host = await createEditorHost({ root: '/project', fs, parseAstro: parse, compileAstro: nodeCompileAstro })
	const marked = await host.processPage('/', `<html><head></head><body>${body}</body></html>`)
	const manifest = await (await host.fetch(new Request('http://preview.test/index.json')))!.json() as Manifest
	const named = (name: string) => Object.values(manifest.components).filter(c => c.componentName === name)
	return { fs, host, marked, manifest, named }
}

async function post(host: EditorHost, route: string, body: object): Promise<{ success?: boolean; error?: string; updated?: number }> {
	const response = await host.fetch(
		new Request(`http://preview.test/_nua/cms/${route}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ ...body, meta: { source: 'test', url: 'http://preview.test/' } }),
		}),
	)
	return await response!.json() as { success?: boolean; error?: string; updated?: number }
}

/** What the editor sends to name a component of its page. */
const removal = ({ id, renderHash, placementHash }: ComponentInstance) => ({ componentId: id, renderHash, placementHash })
const reference = ({ id, renderHash, placementHash }: ComponentInstance) => ({ referenceComponentId: id, renderHash, placementHash })

/** What the page's source is after removing each instance of `name` on a page of its own. */
async function removeEach(name: string, source: string, body: string, files?: Record<string, string>): Promise<string[]> {
	const { named } = await open(source, body, files)
	return Promise.all(
		named(name).map(async (instance) => {
			const { fs, host } = await open(source, body, files)
			const { success } = await post(host, instance.placement === 'array-item' ? 'remove-array-item' : 'remove-component', removal(instance))
			return success ? fs.readFile(PAGE) : 'refused'
		}),
	)
}

describe('a component without an element around it', () => {
	test('is one instance with one ID on each of its outermost elements', async () => {
		const { marked, named } = await open(page('\t<Steps />'), main(steps()))
		const [instance, ...others] = named('Steps')
		expect(others).toEqual([])
		expect(instance).toMatchObject({ sourceLine: 5, invocationIndex: 0, placement: 'tag' })
		const ids = [...marked.matchAll(/<(p|ul)[^>]* data-cms-component-id="([^"]+)"/g)].map(match => match.slice(1))
		expect(ids).toEqual([['p', instance!.id], ['ul', instance!.id]])
	})

	test('used twice is two instances, each removed at its own tag', async () => {
		const source = page('\t<Steps id="a" />\n\t<Steps id="b" />')
		expect(await removeEach('Steps', source, main(steps() + steps()))).toEqual([page('\t<Steps id="b" />'), page('\t<Steps id="a" />')])
	})

	test('says which instance a component in its template belongs to', async () => {
		const { named } = await open(page('\t<Steps />\n\t<Steps />'), main(steps() + steps()))
		expect(named('Title').map(c => c.parentId)).toEqual(named('Steps').map(c => c.id))
		expect(named('Steps').map(c => c.parentId)).toEqual([undefined, undefined])
	})

	test('in a loop is one instance for each item, and each removes its own', async () => {
		const source = page('\t{items.map((item) => <Steps {...item} />)}', ITEMS)
		const left = await removeEach('Steps', source, main(steps() + steps() + steps()))
		expect(left.map(text => [...text.matchAll(/id: '(\w)'/g)].map(match => match[1]).join(''))).toEqual(['bc', 'ac', 'ab'])
	})

	test('that is one paragraph is one instance for each use', async () => {
		const note = 'src/components/Note.astro'
		const source = page('\t<Note />\n\t<Note />').replace('---\n', "---\nimport Note from '../components/Note.astro'\n")
		const p = () => el(note, '1:1', 'p', 'Water it weekly.')
		const { named } = await open(source, main(p() + p()), { [note]: '<p>Water it weekly.</p>\n' })
		expect(named('Note').map(c => [c.invocationIndex, c.placement])).toEqual([[0, 'tag'], [1, 'tag']])
	})

	test('its paragraph, heading and list are saved into its own template', async () => {
		const { fs, host, manifest } = await open(page('\t<Steps />\n\t<Steps />'), main(steps() + steps()))
		const entries = Object.values(manifest.entries)
		const text = entries.filter(entry => entry.tag === 'p').at(-1)!
		const items = entries.find(entry => entry.isList)!
		expect([text.sourcePath, items.sourcePath].map(file => file?.replace('/project/', ''))).toEqual([STEPS, STEPS])
		const changeOf = ({ id, text: originalValue, sourcePath, sourceLine, sourceSnippet }: ManifestEntry) => ({
			cmsId: id,
			originalValue,
			sourcePath,
			sourceLine,
			sourceSnippet,
		})
		const result = await post(host, 'update', {
			changes: [
				{ ...changeOf(text), newValue: 'First we visit you.' },
				{
					...changeOf(items),
					newValue: '',
					originalListItems: listItemsOfHtml('<li>Measure</li><li>Draw</li>'),
					listItems: ['Measure', 'Draw', 'Plant'],
				},
			],
		})
		expect(result.updated).toBe(2)
		expect(await fs.readFile(STEPS)).toBe(
			COMPONENTS[STEPS].replace('First we look at the garden.', 'First we visit you.').replace(
				'\t<li>Draw</li>\n',
				'\t<li>Draw</li>\n\t<li>Plant</li>\n',
			),
		)
		expect(await fs.readFile(PAGE)).toBe(page('\t<Steps />\n\t<Steps />'))
	})

	test('its list with classes on the items is saved into its own template, unless that changed meanwhile', async () => {
		const template = '<p>Bring:</p>\n<ul>\n\t<li id="top" class="first">Spade</li>\n\t<li class="mb-2">Hose</li>\n</ul>\n'
		const items = '<li id="top" class="first" ' // The attributes the dev server adds come after.
		const rendered = el(STEPS, '1:1', 'p', 'Bring:')
			+ el(STEPS, '2:1', 'ul', `${items}data-astro-source-file="/project/${STEPS}">Spade</li><li class="mb-2">Hose</li>`)
		const { fs, host, manifest, marked } = await open(page('\t<Steps />'), main(rendered), { [STEPS]: template })
		const { id, text, sourcePath, sourceLine, sourceSnippet } = Object.values(manifest.entries).find(entry => entry.isList)!
		const [spade, hose] = [...marked.matchAll(/data-cms-list-item="([^"]+)"/g)].map(match => match[1])
		const change = {
			cmsId: id,
			sourceFileHash: generateSourceHash(template),
			originalValue: text,
			newValue: '',
			sourcePath,
			sourceLine,
			sourceSnippet,
			originalListItems: ['Spade', 'Hose'],
			listItems: ['Hose', 'Spade', 'Rake'],
			listItemMarks: [hose, spade, `+${spade}`],
		}

		await fs.writeFile(STEPS, template.replace('class="mb-2"', 'class="mb-4"'))
		expect((await post(host, 'update', { changes: [change] })).updated).toBe(0)
		expect(await fs.readFile(STEPS)).toBe(template.replace('class="mb-2"', 'class="mb-4"'))

		await fs.writeFile(STEPS, template)
		expect((await post(host, 'update', { changes: [change] })).updated).toBe(1)
		expect(await fs.readFile(STEPS)).toBe(
			'<p>Bring:</p>\n<ul>\n\t<li class="mb-2">Hose</li>\n\t<li id="top" class="first">Spade</li>\n\t<li class="first">Rake</li>\n</ul>\n',
		)
	})

	test('handed over to another component in part has no certain place', async () => {
		const template = "---\nimport Box from './Box.astro'\n---\n<Box><p>One</p></Box>\n<p>Two</p>\n"
		const body = main(box(el(STEPS, '4:6', 'p', 'One')) + el(STEPS, '5:1', 'p', 'Two'))
		const { named } = await open(page('\t<Steps />'), body, { [STEPS]: template })
		expect(named('Steps').map(c => c.placement)).toEqual([undefined, undefined])
	})

	test('that repeats its outermost elements is not taken for several uses', async () => {
		const template = '{Astro.props.rows.map((row) => <p>{row}</p>)}\n'
		const row = () => el(STEPS, '1:33', 'p', 'Row')
		// Two uses: the first renders both rows, the second none.
		const { named } = await open(page('\t<Steps rows={x} />\n\t<Steps rows={y} />'), main(row() + row()), { [STEPS]: template })
		expect(named('Steps').map(c => c.placement)).toEqual([undefined, undefined])
	})
})

test('the editor tells a component without a certain place from one of a server that gives no places', async () => {
	// Two tags, one of them not shown: which one the card is from is not certain.
	const { manifest, named } = await open(page('\t{x && <Card />}\n\t{y && <Card />}'), main(card()))
	const [shown] = named('Card')
	const known = { ...manifest, componentDefinitions: {} }
	expect(Object.values(manifest.components).every(c => c.renderHash)).toBe(true)
	expect(getComponentPlacement(known, shown!.id)).toBeUndefined()

	const { renderHash: _, ...older } = shown!
	expect(getComponentPlacement({ ...known, components: { [older.id]: older } }, older.id)).toBe('tag')
})

describe('the place of a component', () => {
	test('with an element around it is its tag, or its item in a loop', async () => {
		expect(await removeEach('Card', page('\t<Card />\n\n\t<hr />'), main(card()))).toEqual([page('\t<hr />')])
		const looped = page('\t{items.map((item) => (\n\t\t<Card {...item} />\n\t))}', ITEMS)
		const left = await removeEach('Card', looped, main(card() + card() + card()))
		expect(left.map(text => [...text.matchAll(/id: '(\w)'/g)].map(match => match[1]).join(''))).toEqual(['bc', 'ac', 'ab'])
	})

	test('is found past other tags, and in the order they are written', async () => {
		const source = page('\t<Card id="a" />\n\t{items.map((item) => <Card {...item} />)}\n\t<Card id="z" />', ITEMS)
		const { named } = await open(source, main(card().repeat(5)))
		expect(named('Card').map(c => c.placement)).toEqual(['tag', 'array-item', 'array-item', 'array-item', 'tag'])
		const left = await removeEach('Card', source, main(card().repeat(5)))
		expect(left.at(0)).not.toContain('id="a"')
		expect(left.at(1)).not.toContain("id: 'a'")
		expect(left.at(4)).not.toContain('id="z"')
	})

	test('spans a tag over several lines, and leaves the rest of a shared line', async () => {
		const several = page('\t<Card\n\t\ta="x > y"\n\t\tb={() => 1}\n\t>\n\t\tText\n\t</Card>\n\t<hr />')
		expect(await removeEach('Card', several, main(card()))).toEqual([page('\t<hr />')])
		expect(await removeEach('Card', page('\t<b>Our</b> <Card /> <i>card</i>'), main(card()))).toEqual([page('\t<b>Our</b>  <i>card</i>')])
	})

	test('inside another component is where that component uses it', async () => {
		const { fs, host, named } = await open(page('\t<Steps />'), main(steps()))
		const [heading] = named('Title')
		expect(heading!.placement).toBe('tag')
		expect(await post(host, 'remove-component', removal(heading!))).toMatchObject({ success: true, sourceFile: STEPS })
		expect(await fs.readFile(PAGE)).toBe(page('\t<Steps />'))
		expect(await fs.readFile(STEPS)).not.toContain('<Title')
	})

	test('reached through a slot is the page, not the component around it', async () => {
		const source = page('\t<Box>\n\t\t<Card />\n\t</Box>')
		expect(await removeEach('Card', source, main(box(card())))).toEqual([page('\t<Box>\n\t</Box>')])
	})

	test('reached through a layout is the page', async () => {
		const source =
			`---\nimport Base from '../layouts/Base.astro'\nimport Card from '../components/Card.astro'\n---\n<Base>\n\t<Card id="a" />\n\t<Card id="b" />\n</Base>\n`
		const body = el(LAYOUT, '1:1', 'main', card() + card())
		const left = await removeEach('Card', source, body, { [LAYOUT]: '<main><slot /></main>\n' })
		expect(left).toEqual([source.replace('\t<Card id="a" />\n', ''), source.replace('\t<Card id="b" />\n', '')])
	})

	test('takes a tag by what it imports, whatever its name', async () => {
		const source = page('\t<Tile />\n\t<Steps />').replace('import Card from', 'import Tile from')
		expect(await removeEach('Card', source, main(card() + steps()))).toEqual([source.replace('\t<Tile />\n', '')])
	})

	test.each<[string, string, string]>([
		['a condition', '\t{show && <Card />}', card()],
		['more instances than tags', '\t<Card />', card() + card()],
		['fewer instances than tags', '\t<Card />\n\t<Card />', card()],
		['fewer items than the array has', '\t{items.map((item) => <Card {...item} />)}', card() + card()],
		['an array changed on the way', '\t{items.filter(Boolean).map((item) => <Card {...item} />)}', card().repeat(3)],
		['an array it does not know', '\t{others.map((item) => <Card {...item} />)}', card().repeat(3)],
		['a property named as an array', '\t{data.items.map((item) => <Card {...item} />)}', card().repeat(3)],
		['two tags in one loop', '\t{items.map((item) => <><Card /><Card /></>)}', card().repeat(3)],
		['named slots', '\t<Box><Card /><Card slot="top" /></Box>', card() + card()],
		['a named slot', '\t<Box><Card slot="top" /></Box>', card()],
		['something else in the item', '\t{items.map((item) => <li><Card {...item} /> or not</li>)}', card().repeat(3)],
		['a tag inside another one of the same component', '\t<Card><Card /></Card>\n\t<Card />', card().repeat(3)],
		['a deferred component', '\t<Card server:defer />', card()],
	])('is not certain with %s, and nothing is offered or written', async (_what, template, rendered) => {
		const source = page(template, ITEMS)
		const { named } = await open(source, main(rendered))
		expect(named('Card').every(c => c.placement === undefined)).toBe(true)
		for (const instance of named('Card')) {
			// The hash the file has: what is refused is the place, not the request.
			const known = { ...instance, placementHash: generateSourceHash(source) }
			const { fs, host } = await open(source, main(rendered))
			for (const route of ['remove-component', 'remove-array-item']) {
				expect((await post(host, route, removal(known))).success).toBe(false)
			}
			for (const route of ['insert-component', 'add-array-item']) {
				const request = { ...reference(known), position: 'after', componentName: 'Card', props: {} }
				expect((await post(host, route, request)).success).toBe(false)
			}
			expect(await fs.readFile(PAGE)).toBe(source)
		}
	})

	test('with nothing but an element around it in an item is that item', async () => {
		const source = page('\t{items.map((item) => <li>\n\t\t<Card {...item} />\n\t</li>)}', ITEMS)
		const { named } = await open(source, main(el(PAGE, '15:24', 'li', card()).repeat(3)))
		expect(named('Card').map(c => c.placement)).toEqual(['array-item', 'array-item', 'array-item'])
	})

	// A use that shows nothing could be made up for by an instance of unknown origin, and the count would still fit.
	test.each<[string, Record<string, string>]>([
		['the component can show nothing', { [CARD]: '{Astro.props.show && <article>\n\t<p>One card.</p>\n</article>}\n' }],
		['the component can return early', { [CARD]: `---\nif (!Astro.props.show) return\n---\n${COMPONENTS[CARD]}` }],
		['the component around it can leave its content out', { [BOX]: '<section>{Astro.props.open && <slot />}</section>\n' }],
		['the component around it shows a named slot only', { [BOX]: '<section><slot name="top" /></section>\n' }],
		['the component around it puts it into another one', {
			[BOX]: "---\nimport Card from './Card.astro'\n---\n<section><Card><slot /></Card></section>\n",
		}],
	])('is not certain when %s', async (_what, files) => {
		const { named } = await open(page('\t<Box>\n\t\t<Card />\n\t</Box>'), main(box(card())), files)
		expect(named('Card').map(c => c.placement)).toEqual([undefined])
	})

	test('is found through a component that hands its content over to another one', async () => {
		const frame = 'src/components/Frame.astro'
		const files = {
			[BOX]: "---\nimport Frame from './Frame.astro'\nconst twice = (n) => { return n * 2 }\n---\n<Frame><slot /></Frame>\n",
			[frame]: '<section><slot /></section>\n',
		}
		const { named } = await open(page('\t<Box>\n\t\t<Card />\n\t</Box>'), main(el(frame, '1:1', 'section', card())), files)
		expect(named('Card').map(c => c.placement)).toEqual(['tag'])
	})

	const group = 'src/components/Group.astro'
	const withGroup = (template: string) => page(template).replace('---\n', "---\nimport Group from '../components/Group.astro'\n")

	test('is not certain in a component without an element around it that holds another one of itself', async () => {
		const template = `---\nimport Card from './Card.astro'\n---\n<h3>Group</h3>\n<Card id="a" />\n<slot />\n<Card id="b" />\n`
		const heading = el(group, '4:1', 'h3', 'Group')
		// The outer one shows its first card, the whole inner one, and then its second card.
		const nested = heading + card() + heading + card() + card() + card()
		const { named } = await open(withGroup('\t<Group><Group /></Group>'), main(nested), { [group]: template })
		expect(named('Card').map(c => c.placement)).toEqual([undefined, undefined, undefined, undefined])

		const { named: apart } = await open(withGroup('\t<Group />\n\t<Group />'), main((heading + card() + card()).repeat(2)), {
			[group]: template.replace('<slot />\n', ''),
		})
		expect(apart('Card').map(c => [c.placement, c.parentId])).toEqual([0, 0, 1, 1].map(i => ['tag', apart('Group')[i]!.id]))
	})

	test('is not certain when a component on the page uses it with no element around', async () => {
		// The card of the page shows nothing here, and the one of the group has the page's element around it.
		const files = { [group]: `---\nimport Card from './Card.astro'\n---\n<Card id="b" />\n` }
		const { named } = await open(withGroup('\t<Card id="a" />\n\t<Group />'), main(card()), files)
		expect(named('Card').map(c => c.placement)).toEqual([undefined])
	})

	test('with tags in several files is told by the element around it', async () => {
		const banner = 'src/components/Banner.astro'
		const template = "---\nimport Card from './Card.astro'\n---\n<header>\n\t<Card />\n</header>\n"
		const source = page('\t<Banner />\n\t<Card id="a" />\n\t<Card id="b" />').replace('---\n', "---\nimport Banner from '../components/Banner.astro'\n")
		const body = main(el(banner, '4:1', 'header', card()) + card() + card())
		const { fs, host, named } = await open(source, body, { [banner]: template })
		expect(named('Card').map(c => c.placement)).toEqual(['tag', 'tag', 'tag'])
		await post(host, 'remove-component', removal(named('Card')[1]!))
		expect(await fs.readFile(PAGE)).toBe(source.replace('\t<Card id="a" />\n', ''))
		expect(await fs.readFile(banner)).toBe(template)
	})

	test('is not certain when the page and a component on it both use it out of an element', async () => {
		const { named } = await open(page('\t<Title text="Mine" />\n\t<Steps />'), main(title('Mine') + steps()))
		expect(named('Title').map(c => c.placement)).toEqual([undefined, undefined])
		expect(named('Steps').map(c => c.placement)).toEqual(['tag'])
	})

	test.each([
		['sorted in place', `${ITEMS}items.sort()\n`],
		['added to', `${ITEMS}items.push({ id: 'd' })\n`],
		['spread into', "const more = []\nconst items = [\n\t{ id: 'a' },\n\t...more,\n\t{ id: 'c' },\n]\n"],
		['on one line', "const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]\n"],
		['with items sharing a line', "const items = [\n\t{ id: 'a' }, { id: 'b' },\n\t{ id: 'c' },\n]\n"],
	])('is not certain with an array %s', async (_what, script) => {
		const { named } = await open(page('\t{items.map((item) => <Card {...item} />)}', script), main(card().repeat(3)))
		expect(named('Card').map(c => c.placement)).toEqual([undefined, undefined, undefined])
	})

	test('is refused once the file differs from the one the page was rendered from', async () => {
		const source = page('\t<Card id="a" />\n\t<Card id="b" />')
		const { fs, host, named } = await open(source, main(card() + card()))
		const swapped = page('\t<Card id="b" />\n\t<Card id="a" />')
		await fs.writeFile(PAGE, swapped)
		host.invalidate([PAGE])
		expect((await post(host, 'remove-component', removal(named('Card')[0]!))).success).toBe(false)
		expect(await fs.readFile(PAGE)).toBe(swapped)
	})

	describe('on a page rendered again since', () => {
		const looped = page('\t{items.map((item) => <Card {...item} />)}', ITEMS)
		const numbered = (...ids: string[]) => main(ids.map(id => el(CARD, '1:1', 'article', id)).join(''))
		const render = async (host: EditorHost, body: string) => {
			const marked = await host.processPage('/', `<html><head></head><body>${body}</body></html>`)
			const { components } = await (await host.fetch(new Request('http://preview.test/index.json')))!.json() as Manifest
			return { marked, cards: Object.values(components).filter(c => c.componentName === 'Card') }
		}

		test('is refused for an element of the first render, with the hashes of either', async () => {
			const { fs, host, named } = await open(looped, numbered('a', 'b', 'c'))
			const before = named('Card')
			expect((await post(host, 'remove-array-item', removal(before[0]!))).success).toBe(true)
			const removed = await fs.readFile(PAGE)
			host.invalidate([PAGE])
			const { cards: after } = await render(host, numbered('b', 'c'))
			expect(after[1]!.id).toBe(before[1]!.id)

			// The second card of the old page is the first one now, and its ID is the third's.
			const { renderHash, placementHash } = before[1]!
			for (const seen of [{ renderHash, placementHash }, { renderHash, placementHash: after[1]!.placementHash }, {}]) {
				const request = { ...seen, position: 'after', componentName: 'Card', props: {} }
				for (const route of ['remove-array-item', 'remove-component', 'add-array-item', 'insert-component']) {
					expect((await post(host, route, { ...request, componentId: before[1]!.id, referenceComponentId: before[1]!.id })).success).toBe(false)
				}
			}
			expect(await fs.readFile(PAGE)).toBe(removed)
			expect((await post(host, 'remove-array-item', removal(after[0]!))).success).toBe(true)
		})

		test('is taken when the page shows the same as before, which its elements say', async () => {
			const { host, marked, named } = await open(looped, numbered('a', 'b', 'c'))
			const again = await render(host, numbered('a', 'b', 'c'))
			expect(again.marked).toBe(marked)
			expect([...marked.matchAll(/data-cms-render="([^"]+)"/g)].map(match => match[1])).toEqual(named('Card').map(c => c.renderHash))
			expect((await post(host, 'remove-array-item', removal(named('Card')[2]!))).success).toBe(true)
		})
	})

	test('that was not certain at the render is refused when the file fits later', async () => {
		const { fs, host, named } = await open(page('\t<Card />'), main(card() + card()))
		const [first] = named('Card')
		expect(first!.placementHash).toBeUndefined()
		const fits = page('\t<Card id="a" />\n\t<Card id="b" />')
		await fs.writeFile(PAGE, fits)
		host.invalidate([PAGE])
		for (const placementHash of [undefined, generateSourceHash(fits)]) {
			expect((await post(host, 'remove-component', removal({ ...first!, placementHash }))).success).toBe(false)
		}
		expect(await fs.readFile(PAGE)).toBe(fits)
	})

	test('of an item of a plain loop in a component is the array in that component', async () => {
		const rows = 'src/components/Rows.astro'
		const template = `---\n${ITEMS}---\n{items.map((item) => <p>{item.id}</p>)}\n`
		const row = (id: string) => el(rows, '8:23', 'p', id).replace('<p ', '<p data-cms-array-source="items" ')
		const source = page('\t<Rows />').replace('---\n', "---\nimport Rows from '../components/Rows.astro'\n")
		const { fs, host, named } = await open(source, main(['a', 'b', 'c'].map(row).join('')), { [rows]: template })
		expect(named('Rows')).toEqual([])
		const items = named('__array:items')
		expect(items.map(c => c.placement)).toEqual(['array-item', 'array-item', 'array-item'])
		await post(host, 'remove-array-item', removal(items[1]!))
		expect(await fs.readFile(rows)).toBe(template.replace("\t{ id: 'b' },\n", ''))
	})
})

describe('a neighbour of a component', () => {
	const insert = async (position: 'before' | 'after') => {
		const { fs, host, named } = await open(page('\t<Steps id="a" />\n\t<Steps id="b" />'), main(steps() + steps()))
		await post(host, 'insert-component', { position, ...reference(named('Steps')[1]!), componentName: 'Card', props: { size: 2 } })
		return fs.readFile(PAGE)
	}

	test('is written next to the tag of that instance', async () => {
		expect(await insert('before')).toBe(page('\t<Steps id="a" />\n\t<Card size={2} />\n\t<Steps id="b" />'))
		expect(await insert('after')).toBe(page('\t<Steps id="a" />\n\t<Steps id="b" />\n\t<Card size={2} />'))
	})

	test('in a loop is an item next to its own', async () => {
		const source = page('\t{items.map((item) => <Steps {...item} />)}', ITEMS)
		const { fs, host, named } = await open(source, main(steps().repeat(3)))
		await post(host, 'add-array-item', { position: 'after', ...reference(named('Steps')[1]!), props: { id: 'n' } })
		expect([...(await fs.readFile(PAGE)).matchAll(/id: '(\w)'/g)].map(match => match[1]).join('')).toBe('abnc')
	})
})
