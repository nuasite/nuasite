import { parse } from '@astrojs/compiler'
import { createEditorHost } from '@nuasite/cms/editor-host'
import { describe, expect, test } from 'bun:test'
import type { ChangePayload } from '../../src/editor/types'
import { applyChanges } from '../../src/handlers/source-writer'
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
		// With a heading next to it the body is not one region, so the list itself is looked at.
		for (const rendered of [LIST, LIST.replace('<ul>', '<ul data-cms-markdown-content="">')]) {
			expect(sourceOf(await entriesOf(files, `<main><h2>This year</h2>${rendered}</main>`), 'Sow in spring')).toEqual([undefined])
		}
		// The page that does spell it out keeps its source.
		expect(sourceOf(await entriesOf(files, `<main>${LIST}</main>`, '/literal'), 'Sow in spring\nHarvest in autumn')).toEqual([
			'src/pages/literal.astro',
		])
	})

	test('a markdown list is not attributed to an equal one its page did not render', async () => {
		const files = { ...HOME, 'src/pages/index.astro': `${MARKDOWN_PAGE}{isOpen && ${LIST}}\n` }
		const entries = await entriesOf(files, `<main><h2>This year</h2>${LIST.replace('<ul>', '<ul data-cms-markdown-content="">')}</main>`)
		expect(entries.filter(entry => entry.isList)).toEqual([])
		expect(sourceOf(entries, 'Sow in spring')).toEqual([undefined])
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

	test('text that only starts like another element has no source', async () => {
		const files = { 'src/pages/index.astro': '---\nconst label = await load()\n---\n<a>{label}</a>\n<a>Contact us today</a>\n' }
		expect(sourceOf(await entriesOf(files, '<a>Contact</a><a>Contact us today</a>'), 'Contact')).toEqual([undefined])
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

describe('annotated elements', () => {
	const at = (file: string, line: number) => `data-astro-source-file="/project/src/${file}" data-astro-source-loc="${line}:1"`
	const CARD = '---\nconst { title, href, image } = Astro.props\n---\n<h2>{title}</h2>\n<a href={href}>Read</a>\n<img src={image} />\n'
	const imports = (...names: string[]) => `---\n${names.map(name => `import ${name} from '../components/${name}.astro'\n`).join('')}---\n`

	test('a prop is traced to the one place of the page that passes it', async () => {
		const files = { 'src/components/Card.astro': CARD, 'src/pages/index.astro': `${imports('Card')}<Card title="Our garden" />\n` }
		const [entry] = await entriesOf(files, `<h2 ${at('components/Card.astro', 4)}>Our garden</h2>`)
		expect(entry).toMatchObject({ sourcePath: 'src/pages/index.astro', sourceLine: 4 })
		expect(entry?.textResolved).toBeUndefined()
	})

	test('a prop two uses of the component pass is not certain, on one line or two', async () => {
		for (const between of ['\n', '']) {
			const files = {
				'src/components/Card.astro': CARD,
				'src/pages/index.astro': `${imports('Card')}<Card title="Our garden" />${between}<Card title="Our garden" />\n`,
			}
			const heading = `<h2 ${at('components/Card.astro', 4)}>Our garden</h2>`
			const entries = await entriesOf(files, heading + heading)
			expect(entries.map(entry => entry.textResolved)).toEqual([false, false])
		}
	})

	test('an attribute from a prop is not traced to another page', async () => {
		const files = {
			'src/components/Card.astro': CARD,
			'src/pages/index.astro': "---\nimport Card from '../components/Card.astro'\nconst href = await load()\n---\n<Card href={href} />\n",
			'src/pages/other.astro': "---\nconst links = [{ href: '/basket' }]\n---\n<a href={links[0].href}>Basket</a>\n",
		}
		const [entry] = await entriesOf(files, `<a ${at('components/Card.astro', 5)} href="/basket">Read</a>`)
		expect(entry?.attributes?.href?.sourcePath).toBe('/project/src/components/Card.astro')
	})

	test('of two variables with one value, the one the element shows is taken', async () => {
		const files = { 'src/pages/index.astro': "---\nconst heading = 'More'\nconst cta = 'More'\n---\n<h2>{heading}</h2>\n<a>{cta}</a>\n" }
		const entries = await entriesOf(files, `<h2 ${at('pages/index.astro', 5)}>More</h2><a ${at('pages/index.astro', 6)}>More</a>`)
		expect(entries.map(entry => [entry.sourceLine, entry.variableName])).toEqual([[2, 'heading'], [3, 'cta']])
	})

	test('an image from a prop is found where it is passed, not where another component shows it', async () => {
		const files = {
			'src/components/Card.astro': CARD,
			'src/components/Logo.astro': '<img src="/garden.jpg" />\n',
			'src/pages/index.astro': `${imports('Card', 'Logo')}<Card image="/garden.jpg" />\n<Logo />\n`,
		}
		const entries = await entriesOf(
			files,
			`<img ${at('components/Card.astro', 6)} src="/garden.jpg"><img ${at('components/Logo.astro', 1)} src="/garden.jpg">`,
		)
		expect(entries.map(entry => entry.sourcePath)).toEqual(['src/pages/index.astro', 'src/components/Logo.astro'])
	})

	test('an image is the one of its own file, also when an entry the page reads holds it', async () => {
		const files = {
			'src/content/posts/a.md': '---\ntitle: A\nimage: /garden.jpg\n---\n',
			'src/pages/index.astro':
				"---\nimport { getCollection } from 'astro:content'\nconst posts = await getCollection('posts')\n---\n<img src=\"/garden.jpg\" />\n",
		}
		const [entry] = await entriesOf(files, `<img ${at('pages/index.astro', 5)} src="/garden.jpg">`)
		expect(entry?.sourcePath).toBe('src/pages/index.astro')
	})

	test('two equal images on one line are not certain', async () => {
		const files = { 'src/pages/index.astro': '<p><img src="/garden.jpg" /><img src="/garden.jpg" /></p>\n' }
		const image = `<img ${at('pages/index.astro', 1)} src="/garden.jpg">`
		const entries = await entriesOf(files, image + image)
		expect(entries.filter(entry => entry.imageMetadata).map(entry => entry.sourcePath)).toEqual([undefined, undefined])
	})

	test('a translation key counts only with the rendered text', async () => {
		const files = {
			'src/i18n/cs.json': '{ "nav.shop": "Objednat" }\n',
			'src/i18n/en.json': '{ "nav.shop": "Order a box" }\n',
			'src/pages/index.astro': "---\nimport { t } from '../i18n'\n---\n<p>{t('nav.shop')}</p>\n",
		}
		const shown = async (text: string) => (await entriesOf(files, `<p ${at('pages/index.astro', 4)}>${text}</p>`))[0]
		expect((await shown('Order a box'))?.sourcePath).toBe('src/i18n/en.json')
		expect(await shown('Boutique')).toMatchObject({ sourcePath: '/project/src/pages/index.astro', textResolved: false })
	})
})

describe('a value the page loads from elsewhere', () => {
	const CARD = '---\nconst { title, image } = Astro.props\n---\n<h2>{title}</h2>\n<img src={image} />\n'
	const at = (file: string, line: number) => `data-astro-source-file="/project/src/${file}" data-astro-source-loc="${line}:1"`

	test('is not attributed to an equal prop, text or image of another component', async () => {
		const files = {
			'src/components/Card.astro': CARD,
			'src/components/Banner.astro': '---\nconst { heading } = Astro.props\n---\n<p>{heading}</p>\n',
			'src/components/Footer.astro': '<h2>Our garden</h2>\n<img src="/garden.jpg" />\n',
		}
		const page = (body: string) =>
			"---\nimport Card from '../components/Card.astro'\nimport Banner from '../components/Banner.astro'\nimport Footer from '../components/Footer.astro'\n"
			+ `const { title, image } = await load()\n---\n<Card title={title} image={image} />\n${body}\n`
		for (const other of ['<Banner heading="Our garden" />', '<Footer />']) {
			const entries = await entriesOf(
				{ ...files, 'src/pages/index.astro': page(other) },
				`<h2 ${at('components/Card.astro', 4)}>Our garden</h2><img ${at('components/Card.astro', 5)} src="/garden.jpg">`,
			)
			expect(entries[0]).toMatchObject({ sourcePath: '/project/src/components/Card.astro', textResolved: false })
			expect(entries[1]?.sourcePath).toBeUndefined()
		}
	})

	test('is not attributed to another variable of the file, unless its own names that one', async () => {
		const shown = async (label: string) => {
			const files = { 'src/pages/index.astro': `---\nconst texts = { more: 'More' }\nconst label = ${label}\n---\n<a>{label}</a>\n` }
			return (await entriesOf(files, `<a ${at('pages/index.astro', 5)}>More</a>`))[0]
		}
		expect(await shown('await load()')).toMatchObject({ textResolved: false })
		expect(await shown('texts[Astro.params.key]')).toMatchObject({ sourceLine: 2, variableName: 'texts.more' })
	})
})

test('loaded values shown in a loop or by destructuring, and an image from a variable, do not get an equal value of their file', async () => {
	const at = (line: number) => `data-astro-source-file="/project/src/pages/index.astro" data-astro-source-loc="${line}:1"`
	const first = async (page: string, html: string) => (await entriesOf({ 'src/pages/index.astro': page }, html))[0]
	const loop = (posts: string) =>
		`---\nconst nav = [{ href: '/blog', label: 'Blog' }]\nconst posts = ${posts}\n---\n<p>\n{posts.map(post => <a href={post.href}>{post.label}</a>)}\n</p>\n`
	const link = `<p><a ${at(6)} href="/blog">Blog</a></p>`
	const loaded = (await entriesOf({ 'src/pages/index.astro': loop('await load()') }, link)).find(entry => entry.tag === 'a')
	expect(loaded).toMatchObject({ textResolved: false })
	expect(loaded?.attributes?.href?.sourceLine).toBe(6)
	const known = (await entriesOf({ 'src/pages/index.astro': loop('nav.filter(item => item.label)') }, link)).find(entry => entry.tag === 'a')
	expect(known).toMatchObject({ sourceLine: 2, attributes: { href: { sourceLine: 2 } } })

	const title = "---\nconst { title } = await load()\nconst heading = 'More'\n---\n<h2>{title}</h2>\n"
	expect(await first(title, `<h2 ${at(5)}>More</h2>`)).toMatchObject({ textResolved: false })

	const image = (hero: string) => `---\nconst hero = ${hero}\n---\n<img src={hero} />\n<p>Text</p>\n<img src="/garden.jpg" />\n`
	expect(await first(image("'/garden.jpg'"), `<img ${at(4)} src="/garden.jpg">`)).toMatchObject({ sourceLine: 2, variableName: 'hero' })
	expect((await first(image('await load()'), `<img ${at(4)} src="/garden.jpg">`))?.sourcePath).toBeUndefined()
	expect((await first(image('await load()'), `<img ${at(6)} src="/garden.jpg">`))?.sourceLine).toBe(6)
})

describe('an image an expression shows is not given an equal one written in its file', () => {
	const FILE = 'src/pages/index.astro'
	const annotated = `<img data-astro-source-file="/project/${FILE}" data-astro-source-loc="4:1" src="/garden.jpg">`
	/** The entry of the image on line 4, in a page whose line 5 has `below`. */
	const shown = async (line: string, below = '<img src="/garden.jpg" />', hero = 'await load()') => {
		const entries = await entriesOf({ [FILE]: `---\nconst hero = ${hero}\n---\n${line}\n${below}\n` }, annotated)
		return entries.find(entry => entry.imageMetadata)
	}

	test.each([
		['inside a parent on its line', '<p><img src={hero} /></p>'],
		['inside a link to an equal address', '<a href="/garden.jpg"><img src={hero} /></a>'],
		['in a loop', '{hero.map(post => <img src={post.image} />)}'],
		['with another one on its line', '<img src={hero.a} /><img src={hero.b} />'],
		['next to a written one', '<img src={hero} /><img src="/other.jpg" />'],
		['from a spread', '<img {...hero} />'],
		['from a spread after a written one', '<img src="/other.jpg" {...hero} />'],
		['from code', '<img src={hero?.image ?? pick(hero)} />'],
		['from a template literal', '<img src={`/${hero}.jpg`} />'],
		['in a component given an expression', '<p><Picture src={hero} /></p>'],
	])('%s', async (_where, line) => {
		expect((await shown(line))?.sourcePath).toBeUndefined()
		expect((await shown(line.replace('/other', '/garden')))?.sourcePath).toBeUndefined()
	})

	test('while one written there, or a variable the code names, is still found', async () => {
		expect(await shown('<p><img src="/garden.jpg" /></p>')).toMatchObject({ sourcePath: FILE, sourceLine: 4 })
		expect(await shown('<img src="/garden.jpg" /><img src="/other.jpg" />', '')).toMatchObject({ sourcePath: FILE, sourceLine: 4 })
		expect(await shown('<p><img src={hero ?? ""} /></p>', '<p>Text</p>', "'/garden.jpg'")).toMatchObject({ sourceLine: 2, variableName: 'hero' })
	})
})

describe('an image without its own annotation, inside an annotated element', () => {
	const PAGE = 'src/pages/index.astro'
	const PHOTO = 'src/components/Photo.tsx'
	const LITERAL = '<img src="/garden.jpg" />'
	const importing = "---\nimport Photo from '../components/Photo.tsx'\nconst html = await load()\n---\n"
	const inherited = (inner: string) => `<div data-astro-source-file="/project/${PAGE}" data-astro-source-loc="5:1">${inner}</div>`
	const shown = async (body: string, photo = 'export default ({ photo }) => <img src={photo} />\n', rendered = '<img src="/garden.jpg">') => {
		const entries = await entriesOf({ [PAGE]: `${importing}${body}\n`, [PHOTO]: photo }, inherited(rendered))
		return entries.find(entry => entry.imageMetadata || entry.backgroundImage)
	}

	test.each([
		['a component that writes it', '<Photo />', `export default () => ${LITERAL}\n`],
		['a component given it in a prop', '<Photo photo="/garden.jpg" />', undefined],
		['set:html', '<Fragment set:html={html} />', undefined],
	])('of %s is not given an equal one of the page', async (_from, use, photo) => {
		for (const other of [`<div>${use}</div>\n${LITERAL}`, `${LITERAL}\n<div>${use}</div>`, `<div>${use}${LITERAL}</div>`]) {
			const entry = await shown(other, photo)
			expect(entry?.sourcePath).toBeUndefined()
			expect(entry?.sourceLine).toBeUndefined()
		}
	})

	test('given in a prop is not given an equal one of another component', async () => {
		const files = {
			[PAGE]: importing.replace('---\n', "---\nimport Logo from '../components/Logo.tsx'\n") + '<div><Photo photo="/garden.jpg" /><Logo /></div>\n',
			[PHOTO]: 'export default ({ photo }) => <img src={photo} />\n',
			'src/components/Logo.tsx': `export default () => ${LITERAL}\n`,
		}
		const entries = await entriesOf(files, inherited('<img src="/garden.jpg">'))
		expect(entries.find(entry => entry.imageMetadata)?.sourcePath).toBeUndefined()
	})

	test('is found in the only place of the page that writes it', async () => {
		expect(await shown('<div><Photo /></div>', `export default () => ${LITERAL}\n`)).toMatchObject({ sourcePath: PHOTO, sourceLine: 1 })
	})

	test('as a background gets no line of the element around it', async () => {
		const background = '<div class="bg-[url(/garden.jpg)]"></div>'
		const entry = await shown(`<div class="bg-[url(/garden.jpg)]"><Photo /></div>`, undefined, background)
		expect(entry?.backgroundImage).toBeDefined()
		expect(entry?.sourcePath).toBeUndefined()
		expect(entry?.sourceLine).toBeUndefined()
	})

	test('while an <Image> is annotated in its own file and found where the page writes it', async () => {
		const page = '---\nimport { Image } from \'astro:assets\'\n---\n<Image src="/garden.jpg" alt="" />\n'
		const component = 'node_modules/astro/components/Image.astro'
		const files = {
			[component]: '---\nconst image = await getImage(Astro.props)\nconst { class: className, ...attributes } = image.attributes\n---\n'
				+ '<img src={image.src} {...attributes} class={className} />\n',
			'src/assets/hero.jpg': '',
		}
		const image = (src: string) => `<img data-astro-source-file="/project/${component}" data-astro-source-loc="5:6" src="${src}">`
		const [written] = await entriesOf({ ...files, [PAGE]: page }, image('/garden.jpg'))
		expect(written).toMatchObject({ sourcePath: PAGE, sourceLine: 4 })

		const importing = page.replace('\n---\n<', "\nimport hero from '../assets/hero.jpg'\n---\n<").replace('"/garden.jpg"', '{hero}')
		const [imported] = await entriesOf({ ...files, [PAGE]: importing }, image('/_image?href=%2Fproject%2Fsrc%2Fassets%2Fhero.jpg'))
		expect(imported).toMatchObject({ sourcePath: PAGE, sourceLine: 5 })

		// A component given the same import can be the one that shows it.
		const [shared] = await entriesOf(
			{ ...files, [PAGE]: `${importing}<Card image={hero} />\n` },
			image('/_image?href=%2Fproject%2Fsrc%2Fassets%2Fhero.jpg'),
		)
		expect(shared?.sourcePath).toBeUndefined()
	})

	test('on a page without annotations is not given an equal one next to a prop', async () => {
		const page = `${importing}<Photo photo="/garden.jpg" />\n${LITERAL}\n`
		const entries = await entriesOf({ [PAGE]: page, [PHOTO]: 'export default ({ photo }) => <img src={photo} />\n' }, `${LITERAL}${LITERAL}`)
		expect(entries.map(entry => entry.sourcePath)).toEqual([undefined, undefined])
	})
})

test('text an expression computes is not given an equal variable it does not name', async () => {
	const shown = async (code: string, title: string) => {
		const page = `---\nconst title = ${title}\nconst other = 'More'\n---\n<h2>{${code}}</h2>\n`
		const heading = '<h2 data-astro-source-file="/project/src/pages/index.astro" data-astro-source-loc="5:1">More</h2>'
		return (await entriesOf({ 'src/pages/index.astro': page }, heading))[0]
	}
	expect(await shown('title.trim()', 'await load()')).toMatchObject({ textResolved: false })
	expect(await shown("title ?? 'other'", 'await load()')).toMatchObject({ textResolved: false })
	expect(await shown('title.trim()', "'More'")).toMatchObject({ sourceLine: 2, variableName: 'title' })
})

describe('a save', () => {
	const at = (line: number, file = 'pages/index') => `data-astro-source-file="/project/src/${file}.astro" data-astro-source-loc="${line}:1"`

	async function save(files: Record<string, string>, entry: ManifestEntry | undefined, change: Partial<ChangePayload>): Promise<string> {
		const { id = '', tag = '', text, sourcePath = '', sourceLine = 0, sourceSnippet = '', sourceFileHash } = entry ?? {}
		const file = 'src/pages/index.astro'
		expect(sourcePath).toEndWith(file)
		const origin = { page: '/', tag, text }
		const payload = { cmsId: id, origin, sourceFileHash, newValue: '', originalValue: '', sourcePath, sourceLine, sourceSnippet, ...change }
		const manifest = { entries: {}, components: {}, componentDefinitions: {} }
		return (await applyChanges(files[file] ?? '', [payload], manifest, `/project/${file}`, 'http://preview.test/')).newContent
	}

	test('of an image a component is given leaves an equal one next to it alone', async () => {
		const files = {
			'src/components/Card.astro': '---\nconst { image } = Astro.props\n---\n<img src={image} />\n',
			'src/pages/index.astro': '---\nimport Card from \'../components/Card.astro\'\n---\n<Card image="/garden.jpg" />\n<img src="/garden.jpg" />\n',
		}
		const [entry] = await entriesOf(files, `<img ${at(4, 'components/Card')} src="/garden.jpg">`)
		expect(entry?.sourceLine).toBe(4)
		const saved = await save(files, entry, { originalValue: '/garden.jpg', newValue: '/new.jpg', imageChange: { newSrc: '/new.jpg' } })
		expect(saved).toContain('\n<img src="/garden.jpg" />\n')
	})

	test('of an attribute changes the variable it shows, not an equal line above', async () => {
		const files = {
			'src/pages/index.astro':
				"---\nconst primary = {\n\thref: '/contact',\n}\nconst secondary = {\n\thref: '/contact',\n}\n---\n<a href={secondary.href}>Write</a>\n",
		}
		const [entry] = await entriesOf(files, `<a ${at(9)} href="/contact">Write</a>`)
		const href = entry?.attributes?.href
		expect(href?.sourceLine).toBe(6)
		const attribute = {
			attributeName: 'href',
			oldValue: '/contact',
			newValue: '/new',
			sourceLine: href?.sourceLine,
			sourceSnippet: href?.sourceSnippet,
		}
		const saved = await save(files, entry, { attributeChanges: [attribute] })
		expect(saved).toBe(files['src/pages/index.astro'].replace(/(secondary = \{\n\thref: ')\/contact/, '$1/new'))
	})
})

test('components a page loads with a glob belong to it', async () => {
	const files = {
		'src/sections/Intro.astro': '<h2>Our garden</h2>\n',
		'src/sections/drafts/Old.astro': '<h2>Our garden</h2>\n',
		'src/pages/index.astro':
			"---\nconst sections = import.meta.glob(['../sections/**/*.astro', '!../sections/drafts/**'], { eager: true })\n---\n<main />\n",
	}
	expect(sourceOf(await entriesOf(files, '<h2>Our garden</h2>'), 'Our garden')).toEqual(['src/sections/Intro.astro'])
})

describe('an image without an annotation whose file name the page holds more than once', () => {
	const LAYOUT = "---\nimport Card from '../components/Card.astro'\n---\n"
	/** The source lines of the page's images, `undefined` for one whose place is not certain. */
	const linesOf = async (template: string, rendered = template, files: Record<string, string> = {}) => {
		const entries = await entriesOf({ ...files, 'src/pages/index.astro': template }, rendered)
		return entries.filter(entry => entry.imageMetadata).map(entry => entry.sourcePath && entry.sourceLine)
	}

	test.each([
		['its own srcset', '<img src="/a.svg" srcset="/a.svg 800w, /a-2x.svg 1600w" />', [1]],
		['another folder', '<img src="/one/a.svg" />\n<img src="/two/a.svg" />', [1, 2]],
		['the end of another name', '<img src="/1.svg" />\n<img src="/11.svg" />', [1, 2]],
		['another equal image', '<img src="/a.svg" alt="1" />\n<p>Between</p>\n<img src="/a.svg" alt="2" />', [1, 3]],
	])('is found next to %s', async (_what, template, lines) => {
		expect(await linesOf(template)).toEqual(lines)
	})

	test('is not found when something else can show it', async () => {
		const image = '<img src="/one/a.svg" />'
		const card = { 'src/components/Card.astro': '---\nconst { image } = Astro.props\n---\n<img src={image} />\n' }
		expect(await linesOf(`${LAYOUT}<Card image="/one/a.svg" />\n${image}`, image, card)).toEqual([undefined])
		// An address put together in an expression can lead to it.
		expect(await linesOf(`${LAYOUT}<Card image={\`\${base}/a.svg\`} />\n${image}`, image, card)).toEqual([undefined])
	})

	const CARD = { 'src/components/Card.astro': '---\nconst { image } = Astro.props\n---\n<img src={image} />\n' }

	test.each([
		['a longer address', '"/two/garden.jpg"', '/two/garden.jpg'],
		['an address with a query', '"/garden.jpg?v=2"', '/garden.jpg?v=2'],
		['an address on another host', '"https://cdn.example/garden.jpg"', 'https://cdn.example/garden.jpg'],
	])('given to a component by %s does not get the place of a similar one', async (_what, prop, src) => {
		const lines = await linesOf(
			`${LAYOUT}<Card image=${prop} />\n<img src="/garden.jpg" />`,
			`<img src="${src}" /><img src="/garden.jpg" />`,
			CARD,
		)
		expect(lines[0]).toBeUndefined()
	})

	test('given to a component does not get the place of one its srcset names', async () => {
		const card = { 'src/components/Card.astro': '---\nconst { image, srcset } = Astro.props\n---\n<img src={image} srcset={srcset} />\n' }
		const [shown] = await linesOf(
			`${LAYOUT}<Card image={load()} srcset="/garden.jpg 2x" />\n<img src="/garden.jpg" />`,
			'<img src="/loaded.jpg" srcset="/garden.jpg 2x" /><img src="/garden.jpg" />',
			card,
		)
		expect(shown).toBeUndefined()
	})

	test.each(["{base + '/a.svg'}", "{withBase('/a.svg')}"])('is not found next to %s, which can lead to it', async prop => {
		const image = '<img src="/one/a.svg" />'
		expect(await linesOf(`${LAYOUT}<Card image=${prop} />\n${image}`, image, CARD)).toEqual([undefined])
	})

	test('imported by another component too is not found in the <Image> of the page', async () => {
		const page =
			"---\nimport { Image } from 'astro:assets'\nimport Photo from '../components/Photo.astro'\nimport hero from '../assets/hero.jpg'\n---\n"
			+ '<Image src={hero} alt="" />\n<Photo />\n'
		const files = {
			'src/assets/hero.jpg': '',
			'src/components/Photo.astro': "---\nimport Zoom from './Zoom.tsx'\nimport photo from '../assets/hero.jpg'\n---\n<Zoom image={photo} />\n",
			'src/components/Zoom.tsx': 'export default ({ image }) => <img src={image.src} />\n',
		}
		const shown = '<img src="/_image?href=%2Fproject%2Fsrc%2Fassets%2Fhero.jpg">'
		expect(await linesOf(page, shown, files)).toEqual([undefined])
	})

	test('is not told from an equal one in another slot or component', async () => {
		const [first, second] = ['<img src="/a.svg" alt="1" />', '<img src="/a.svg" alt="2" />']
		const layout = { 'src/components/Card.astro': '<main><slot /></main>\n<footer><slot name="footer" /></footer>\n' }
		for (
			const inside of [
				`<Card>\n${first.replace('<img', '<img slot="footer"')}\n${second}\n</Card>`,
				`<Card>\n<div slot="footer">${first}</div>\n${second}\n</Card>`,
				`<Card>${first}</Card>\n<Card>${second}</Card>`,
			]
		) {
			expect(await linesOf(`${LAYOUT}${inside}`, second + first, layout)).toEqual([undefined, undefined])
		}
		expect(await linesOf(`${LAYOUT}<Card>\n${first}\n<div>${second}</div>\n</Card>`, first + second, layout)).toEqual([5, 6])
	})

	test('is not told from an equal one that is not always shown', async () => {
		const image = '<img src="/a.svg" />'
		expect(await linesOf(`{items.map(() => ${image})}\n{isOpen &&\n${image}}`, image + image)).toEqual([undefined, undefined])
		expect(await linesOf(`${image}\n${image}`, image)).toEqual([undefined])
	})
})
