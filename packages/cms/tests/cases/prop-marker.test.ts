import { parse } from '@astrojs/compiler'
import { transform } from '@astrojs/compiler-rs'
import { parse as parseModule } from '@babel/parser'
import { isObjectProperty, isStringLiteral, isTemplateLiteral, traverseFast } from '@babel/types'
import { type EditingMode, parsePropAddress } from '@nuasite/cms-types'
import { createEditorHost } from '@nuasite/cms/editor-host'
import { describe, expect, test } from 'bun:test'
import { tagAttributes } from '../../src/handlers/tag-attributes'
import { nodeCompileAstro } from '../../src/project/default-node.ts'
import type { ComponentInstance, ManifestEntry } from '../../src/types'
import { createMemoryFileSystem } from '../utils/memory-fs'

const PAGE = 'src/pages/index.astro'
const TITLE = 'src/components/SectionTitle.astro'
const CARD = 'src/components/Card.astro'

const TITLE_SOURCE = `---
import { editable, propsOf } from '@nuasite/cms/fields'
const { id, title, level = 2 } = Astro.props
const p = propsOf(Astro)
const Tag = level === 2 ? 'h2' : 'h3'
---
<Tag id={id} {...editable(p.title)}>{title}<a href={\`#\${id}\`}><span aria-hidden="true">#</span><span>Link to {title}</span></a></Tag>
`
const CARD_SOURCE = `---
import { editable, propsOf } from '@nuasite/cms/fields'
const { title, note } = Astro.props
const p = propsOf(Astro)
---
<article>
	<h3 {...editable(p.title)}>{title}</h3>
	<p {...editable(p.note)}>{note}</p>
</article>
`

/** An element as the dev server renders it: only one whose tag the template names says where it comes from. */
function el(file: string, loc: string, tag: string, content: string, attributes = ''): string {
	return `<${tag}${attributes} data-astro-source-file="/project/${file}" data-astro-source-loc="${loc}">${content}</${tag}>`
}
const marker = (file: string, prop: string) => ` data-nua-prop="${file}#${prop}"`
const link = (title: string) => el(TITLE, '7:70', 'a', `<span aria-hidden="true">#</span><span>Link to ${title}</span>`, ' href="#x"')
const heading = (title: string, attributes = marker(TITLE, 'title')) => `<h2 id="x"${attributes}>${title}${link(title)}</h2>`
const card = (title: string, note: string) =>
	el(CARD, '6:1', 'article', el(CARD, '7:2', 'h3', title, marker(CARD, 'title')) + el(CARD, '8:2', 'p', note, marker(CARD, 'note')))
const main = (content: string) => el(PAGE, '10:1', 'main', content)
const page = (template: string, script = '') =>
	`---\nimport SectionTitle from '../components/SectionTitle.astro'\nimport Card from '../components/Card.astro'\n${script}---\n<main>\n${template}\n</main>\n`

async function open(source: string, body: string, { files = {}, editing }: { files?: Record<string, string>; editing?: EditingMode } = {}) {
	const config =
		`import { defineConfig } from '@nuasite/nua/config'\nexport default defineConfig({ nua: { cms: { cmsConfig: { editing: '${editing}' } } } })\n`
	const fs = createMemoryFileSystem({
		[TITLE]: TITLE_SOURCE,
		[CARD]: CARD_SOURCE,
		[PAGE]: source,
		...(editing && { 'astro.config.mjs': config }),
		...files,
	})
	const host = await createEditorHost({ root: '/project', fs, parseAstro: parse, compileAstro: nodeCompileAstro })
	const html = await host.processPage('/', `<html><head></head><body>${body}</body></html>`)
	const manifest = await (await host.fetch(new Request('http://preview.test/index.json')))!.json() as {
		entries: Record<string, ManifestEntry>
		components: Record<string, ComponentInstance>
	}
	const marked = Object.values(manifest.entries).filter(entry => entry.propAddress)
	const save = async (...edits: Array<[entry: ManifestEntry, newValue: string]>): Promise<{ updated: number; errors?: unknown[] }> => {
		const changes = edits.map(([entry, newValue]) => ({
			cmsId: entry.id,
			sourceFileHash: entry.sourceFileHash,
			origin: { page: '/', tag: entry.tag, text: entry.text, allowStyling: entry.allowStyling },
			originalValue: entry.text,
			newValue,
			sourcePath: entry.sourcePath,
			sourceLine: entry.sourceLine,
			sourceSnippet: entry.sourceSnippet,
			propName: entry.propAddress?.split('#')[1],
		}))
		const response = await host.fetch(
			new Request('http://preview.test/_nua/cms/update', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ changes, meta: { source: 'test', url: 'http://preview.test/' } }),
			}),
		)
		return await response!.json() as { updated: number; errors?: unknown[] }
	}
	return { fs, manifest, marked, save, source: () => fs.readFile(PAGE) }
}

/** The titles the page gives its components, compiled by Astro 7 and by the compiler before it. */
async function givenTitles(source: string): Promise<{ astro: unknown[]; before: unknown[] }> {
	const titles = (code: string) => {
		const found: unknown[] = []
		traverseFast(parseModule(code, { sourceType: 'module', plugins: ['typescript'] }), node => {
			if (!isObjectProperty(node) || !isStringLiteral(node.key, { value: 'title' })) return
			if (isStringLiteral(node.value)) found.push(node.value.value)
			else found.push(isTemplateLiteral(node.value) ? node.value.quasis[0]?.value.cooked : node.value.type)
		})
		return found
	}
	const astro = transform(source, { filename: PAGE, internalURL: 'astro/compiler-runtime', resolvePath: specifier => specifier })
	return { astro: titles(astro.code), before: titles((await nodeCompileAstro(source, PAGE)).code) }
}

const locks = async (...args: Parameters<typeof open>) => (await open(...args)).marked.map(({ propLock, sourcePath }) => propLock ?? sourcePath)

describe('an element marked with a prop of its component', () => {
	const source = page('\t<SectionTitle id="garden" title="Garden" />')

	for (const editing of ['auto', 'mixed', 'explicit'] as const) {
		test(`is saved into the tag that uses the component, in ${editing} mode`, async () => {
			const { marked, manifest, save, source: written, fs } = await open(source, main(heading('Garden')), { editing })
			expect(marked).toMatchObject([{ tag: 'h2', text: 'Garden', sourcePath: PAGE, sourceSnippet: '<SectionTitle id="garden" title="Garden" />' }])
			// The link beside the text is the component's, not text of the page.
			expect(Object.values(manifest.entries).filter(({ tag }) => tag !== 'h2')).toEqual([])
			expect((await save([marked[0]!, 'Our garden'])).updated).toBe(1)
			expect(await written()).toBe(source.replace('title="Garden"', 'title="Our garden"'))
			expect(await fs.readFile(TITLE)).toBe(TITLE_SOURCE)
		})
	}

	test('is the one of its own use, however many give the same value', async () => {
		const twice = page('\t<SectionTitle id="Garden" title="Garden" />\n\t<p>Garden</p>\n\t<SectionTitle id="Garden" title="Garden" />')
		for (const [index, expected] of [['New', 'Garden'], ['Garden', 'New']].entries()) {
			const { marked, save, source: written } = await open(twice, main(heading('Garden') + el(PAGE, '11:2', 'p', 'Garden') + heading('Garden')))
			expect((await save([marked[index]!, 'New'])).updated).toBe(1)
			expect([...(await written()).matchAll(/id="Garden" title="(\w+)"/g)].map(match => match[1])).toEqual(expected)
		}
	})

	test('shows one component on the page, with a place', async () => {
		const { manifest } = await open(source, main(heading('Garden')))
		expect(Object.values(manifest.components)).toMatchObject([{ componentName: 'SectionTitle', placement: 'tag' }])
	})

	test('is saved with the other props of the same tag, over several lines', async () => {
		const cards = page('\t<Card\n\t\ttitle="Peas"\n\t\tnote="Sow in March"\n\t/>\n\t<Card title="Beans" note="Sow in May" />')
		const { marked, save, source: written } = await open(cards, main(card('Peas', 'Sow in March') + card('Beans', 'Sow in May')))
		expect((await save([marked[0]!, 'Early peas'], [marked[1]!, 'Sow in April'], [marked[3]!, 'Sow in June'])).updated).toBe(3)
		expect(await written()).toBe(cards.replace('"Peas"', '"Early peas"').replace('in March', 'in April').replace('in May', 'in June'))
	})

	test('keeps the way the value is written, and gives the component what was typed', async () => {
		const cases: Array<[attribute: string, shown: string, typed: string, written: string]> = [
			// Astro 7 shows an entity of the attribute as it is written, the compiler before it decoded.
			['title="Peas &amp; beans"', 'Peas &amp;amp; beans', 'Peas & "big" beans', 'title=\'Peas & "big" beans\''],
			['title="Peas &amp; beans"', 'Peas &amp; beans', 'Peas & beans, too', 'title="Peas & beans, too"'],
			['title="Peas"', 'Peas', 'Type &amp; {x}', 'title={"Type &amp; {x}"}'],
			['title="Peas"', 'Peas', 'Peas ${1} `<b>`', 'title="Peas ${1} `<b>`"'],
			['title="Peas"', 'Peas', 'Peas \\ beans', 'title={"Peas \\\\ beans"}'],
			["title='Peas'", 'Peas', "Mum's peas", 'title="Mum\'s peas"'],
			["title='Peas'", 'Peas', 'Mum\'s "big" peas', 'title={"Mum\'s \\"big\\" peas"}'],
			["title={'Peas'}", 'Peas', "Mum's \\ peas", "title={'Mum\\'s \\\\ peas'}"],
			['title={`Peas`}', 'Peas', 'Beans', 'title={`Beans`}'],
			['title=`Peas`', 'Peas', 'Beans', 'title=`Beans`'],
			// Astro's compiler does not read the escapes of a template literal here.
			['title={`Peas`}', 'Peas', 'Peas ${1} `"', 'title={"Peas ${1} `\\""}'],
			['title=`Peas`', 'Peas', 'Peas `', 'title={"Peas `"}'],
			['title="  Peas\n\t\tand beans"', 'Peas and beans', 'Beans', 'title="Beans"'],
		]
		for (const [attribute, shown, typed, expected] of cases) {
			const { marked, save, source: written } = await open(page(`\t<SectionTitle ${attribute} level={2} />`), main(heading(shown)))
			expect({ attribute, ...await save([marked[0]!, typed]) }).toEqual({ attribute, updated: 1 })
			expect(await written()).toBe(page(`\t<SectionTitle ${expected} level={2} />`))
			expect(await givenTitles(await written())).toEqual({ astro: [typed], before: [typed] })
		}
	})

	describe('beside another tag on the line that gives the same value', () => {
		const twice = 'src/components/Twice.astro'
		const template =
			"---\nimport { editable, propsOf } from '@nuasite/cms/fields'\nconst p = propsOf(Astro)\n---\n<div><h3 {...editable(p.title)}>{p.title.value}</h3><p {...editable(p.title)}>{p.title.value}</p></div>\n"
		const part = (loc: string, tag: string) => el(twice, loc, tag, 'Same', marker(twice, 'title'))
		const shown = el(twice, '5:1', 'div', part('5:6', 'h3') + part('5:55', 'p'))
		const line = '\t<h2>Text</h2><Twice id="left" title="Same" /><Twice id="right" title="Same" />'
		const source = page(line).replace('---\n', "---\nimport Twice from '../components/Twice.astro'\n")
		const start = () => open(source, main(el(PAGE, '7:2', 'h2', 'Text') + shown + shown), { files: { [twice]: template } })

		test('is saved into its own when both elements that show the prop are edited', async () => {
			const { marked, save, source: written } = await start()
			expect(marked).toHaveLength(4)
			expect(await save([marked[0]!, 'Same new'], [marked[1]!, 'Same new'])).toEqual({ updated: 1 })
			expect(await written()).toBe(source.replace('"left" title="Same"', '"left" title="Same new"'))
		})

		test('is refused for the second of two different values', async () => {
			const { marked, save, source: written } = await start()
			expect(await save([marked[0]!, 'One'], [marked[1]!, 'Two'])).toMatchObject({ updated: 1, errors: [{ cmsId: marked[1]!.id }] })
			expect(await written()).toBe(source.replace('"left" title="Same"', '"left" title="One"'))
		})

		test('stays in place when the rest of the line is written too', async () => {
			const { manifest, marked, save, source: written } = await start()
			const heading = Object.values(manifest.entries).find(({ tag }) => tag === 'h2')!
			expect(await save([marked[2]!, 'R'], [heading, 'A much longer text'], [marked[0]!, 'Left'])).toEqual({ updated: 3 })
			const tags = '<Twice id="left" title="Left" /><Twice id="right" title="R" />'
			expect(await written()).toBe(source.replace(line, `\t<h2>A much longer text</h2>${tags}`))
		})
	})

	test('is found behind a tag whose string has an escaped quote', async () => {
		const source = page("\t<SectionTitle title={'Mum\\'s'} />\n\t<SectionTitle title=\"Garden\" />")
		expect(await locks(source, main(heading("Mum's") + heading('Garden')))).toEqual([PAGE, PAGE])
	})

	test('is refused when the tag has changed meanwhile', async () => {
		const { fs, marked, save, source: written } = await open(source, main(heading('Garden')))
		const changed = source.replace('title="Garden"', 'title="Orchard"')
		await fs.writeFile(PAGE, changed)
		expect(await save([marked[0]!, 'New'])).toMatchObject({ updated: 0, errors: [{}] })
		expect(await written()).toBe(changed)
	})
})

describe('an element marked with a prop is locked, with the reason,', () => {
	test('when the component is not given a plain string', async () => {
		const body = main(heading('Garden'))
		const script = "const title = 'Garden'\nconst rest = { title }\n"
		const lockOf = (tag: string) => locks(page(`\t<SectionTitle ${tag} />`, script), body)
		expect(await lockOf('title={title}')).toEqual(['expression'])
		expect(await lockOf('{title}')).toEqual(['expression'])
		expect(await lockOf('title={`${title}`}')).toEqual(['expression'])
		expect(await lockOf('title={title + "x"}')).toEqual(['expression'])
		expect(await lockOf('{...rest}')).toEqual(['spread'])
		expect(await lockOf('title="Garden" {...rest}')).toEqual(['spread'])
		expect(await lockOf('id="Garden"')).toEqual(['default'])
		expect(await lockOf('title="Garden" title="Garden"')).toEqual(['place'])
		// What a spread before the attribute holds is written over by it.
		expect(await lockOf('{...rest} title="Garden"')).toEqual([PAGE])
	})

	test('when it shows something else than the prop', async () => {
		const source = page('\t<SectionTitle title="Garden" />')
		expect(await locks(source, main(heading('GARDEN')))).toEqual(['other-text'])
		const split = `<h2${marker(TITLE, 'title')}>Gar<br>den${link('Garden')}</h2>`
		expect(await locks(source, main(split))).toEqual(['other-text'])
		const nested = `<h2${marker(TITLE, 'title')}><span>Garden</span>${link('Garden')}</h2>`
		expect(await locks(source, main(nested))).toEqual(['other-text'])
	})

	test('when it is not certain which tag rendered it', async () => {
		const cases = [
			// Another one may be shown or not.
			page('\t{open && <SectionTitle title="Garden" />}'),
			// More on the page than tags, as from the content of a collection.
			page('\t<SectionTitle title="Garden" />\n\t<SectionTitle title="Garden" />\n\t<SectionTitle title="Garden" />'),
			// Two tags alike on a line.
			page('\t<SectionTitle title="Garden" /><SectionTitle title="Garden" />'),
		]
		expect(await locks(cases[0]!, main(heading('Garden')))).toEqual(['place'])
		expect(await locks(cases[1]!, main(heading('Garden') + heading('Garden')))).toEqual(['place', 'place'])
		expect(await locks(cases[2]!, main(heading('Garden') + heading('Garden')))).toEqual(['place', 'place'])
	})

	test('when the item of a loop gives it', async () => {
		const script = "const items = [\n\t{ title: 'Garden' },\n\t{ title: 'Orchard' },\n]\n"
		for (const tag of ['<SectionTitle {...item} />', '<SectionTitle title={item.title} />']) {
			const source = page(`\t{items.map((item) => ${tag})}`, script)
			expect(await locks(source, main(heading('Garden') + heading('Orchard')))).toEqual(['expression', 'expression'])
		}
	})

	test('when the component can hold itself, or one of its uses is inside another', async () => {
		const box = 'src/components/Box.astro'
		const template = (extra: string) =>
			`---\nimport { editable, propsOf } from '@nuasite/cms/fields'\nconst p = propsOf(Astro)\n---\n<section><h2 {...editable(p.title)}>{p.title.value}</h2>${extra}<slot /></section>\n`
		const boxed = (inside = '') => el(box, '5:1', 'section', el(box, '5:10', 'h2', 'Garden', marker(box, 'title')) + inside)
		const using = (tags: string) => page(tags).replace('---\n', "---\nimport Box from '../components/Box.astro'\n")
		const files = { [box]: template('') }
		expect(await locks(using('\t<Box title="Garden" />'), main(boxed()), { files })).toEqual([PAGE])
		expect(await locks(using('\t<Box title="Garden"><Box title="Garden" /></Box>'), main(boxed(boxed())), { files })).toEqual(['place', 'place'])
		const nested = { [box]: template('{Astro.props.again && <Astro.self title="Garden" />}') }
		expect(await locks(using('\t<Box title="Garden" again />'), main(boxed(boxed())), { files: nested })).toEqual(['place', 'place'])
	})

	test('when the server does not say where elements come from', async () => {
		const body = main(heading('Garden')).replace(/ data-astro-source-\w+="[^"]*"/g, '')
		expect(await locks(page('\t<SectionTitle title="Garden" />'), body)).toEqual(['place'])
	})
})

describe('the marker of a prop', () => {
	test('gives way to the field the prop was given', async () => {
		const attributes = `${marker(TITLE, 'title')} data-nua-field="site/site#title"`
		const source = page('\t<SectionTitle title={f.title} />\n\t<SectionTitle title="Garden" />')
		const { manifest, marked } = await open(source, main(heading('Welcome', attributes) + heading('Garden')), { editing: 'mixed' })
		expect(Object.values(manifest.entries).find(({ text }) => text?.startsWith('Welcome'))).toMatchObject({ fieldAddress: 'site/site#title' })
		// The other use still has its place: the first one counts as one too.
		expect(marked).toMatchObject([{ text: 'Garden', sourcePath: PAGE, sourceLine: 7 }])
	})

	test('gives way to the list the prop was given', async () => {
		const list = `<ul${marker(TITLE, 'items')} data-nua-list="site/site#items"><li data-nua-field="site/site#items[0]">Peas</li></ul>`
		expect((await open(page('\t<SectionTitle items={f.items} />'), main(list))).marked).toEqual([])
	})

	test('never names a file above the project', async () => {
		expect(parsePropAddress('../../elsewhere/Title.astro#title')).toBeNull()
		expect(parsePropAddress('src\\..\\..\\Title.astro#title')).toBeNull()
		expect(parsePropAddress('src/components/Title..old.astro#title')).toEqual({ file: 'src/components/Title..old.astro', prop: 'title' })
		const body = main(heading('Garden', marker('../elsewhere/Title.astro', 'title')))
		expect((await open(page('\t<SectionTitle title="Garden" />'), body)).marked).toEqual([])
	})

	test('written by hand, with the file or without it, needs no import', async () => {
		const byHand = (address: string) => `---\nconst { title } = Astro.props\n---\n<h2 data-nua-prop="${address}">{title}</h2>\n`
		const source = page('\t<SectionTitle title="Garden" />')
		for (const address of [`${TITLE}#title`, '#title']) {
			const body = main(el(TITLE, '4:1', 'h2', 'Garden', ` data-nua-prop="${address}"`))
			expect(await locks(source, body, { files: { [TITLE]: byHand(address) } })).toEqual([PAGE])
		}
	})

	test('on the Text component is one of the component that uses it', async () => {
		const template =
			"---\nimport { Text } from '@nuasite/components'\nimport { propsOf } from '@nuasite/cms/fields'\nconst p = propsOf(Astro)\n---\n<Text field={p.title} as=\"h2\" />\n"
		const body = main(`<h2${marker(TITLE, 'title')}>Garden</h2>`)
		expect(await locks(page('\t<SectionTitle title="Garden" />'), body, { files: { [TITLE]: template } })).toEqual([PAGE])
	})
})

describe('tagAttributes', () => {
	test('reads an opening tag, and nothing it does not understand', () => {
		const read = (tag: string) => tagAttributes(tag)?.map(({ name, literal }) => [name, literal?.value])
		expect(read('<Card a="1" b=\'{x}\' {...rest} {c} d={"}"} e={{ f: "g" }} /* */ />')).toBeUndefined()
		expect(read('<Card\n\ta="1 > 0" b=\'{x}\' {...rest} {c} d={"}"} e={{ f: "g" }} g client:load />')).toEqual([
			['a', '1 > 0'],
			['b', '{x}'],
			[null, undefined],
			['c', undefined],
			['d', '}'],
			['e', undefined],
			['g', undefined],
			['client:load', undefined],
		])
		expect(read('<Card title="open')).toBeUndefined()
	})
})
