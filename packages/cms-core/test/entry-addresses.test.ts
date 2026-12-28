import { createCmsCore, createNodeFs } from '@nuasite/cms-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'

const CONFIG = `import { n } from '@nuasite/cms'
import { defineCollection } from 'astro:content'
import { glob } from 'astro/loaders'

const articles = defineCollection({
	loader: glob({ pattern: '*.{md,mdx}', base: './src/content/articles' }),
	schema: n.object({
		title: n.text().optional(),
		intro: n.markdown().optional(),
		website: n.url().optional(),
		cover: n.image().optional(),
		buttonHref: n.text().optional(),
		kind: n.select({ options: ['a', 'b'] }).optional(),
		menu: n.array(n.object({ label: n.text(), target: n.url() })).optional(),
		links: n.array(n.object({ caption: n.text(), target: n.url() })).optional(),
		link: n.object({ caption: n.text(), page: n.url() }).optional(),
		footer: n.object({ note: n.markdown() }).optional(),
	}),
})

export const collections = { articles }
`

const REFUSED = 'javascript:alert(1)'
const OLD = 'javascript:old()'

describe('the addresses in an entry', () => {
	let root: string

	beforeEach(async () => {
		root = path.join(import.meta.dir, `__entry-addresses-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
		await write('src/content.config.ts', CONFIG)
		await write('src/content/articles/plain.md', '---\ntitle: Peas\n---\nText\n')
		await write('src/content/articles/rich.mdx', '---\ntitle: Peas\n---\nText\n')
		await write('src/content/articles/old.md', `---\ntitle: Peas\nwebsite: ${OLD}\nmenu:\n  - label: Old\n    target: ${OLD}\n---\n[old](${OLD})\n`)
		await write('src/content/notes/one.json', '{ "title": "Peas" }\n')
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	async function write(relative: string, content: string): Promise<void> {
		await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true })
		await fs.writeFile(path.join(root, relative), content)
	}

	const core = () => createCmsCore(createNodeFs(root))
	const read = (relative: string) => fs.readFile(path.join(root, 'src/content', relative), 'utf8')
	const refused = { success: false, error: expect.stringContaining("This address can't be used") }

	const BODIES = {
		'a link': `See [this](${REFUSED}).`,
		'a link in angle brackets': `See [this](<${REFUSED}>).`,
		'a link in other case with a reference': 'See [this](JavaScript&colon;alert).',
		'a reference link': `See [this].\n\n[this]: ${REFUSED}`,
		'an image': `![this](${REFUSED})`,
		'a link in a list in a quote': `> - See [this](${REFUSED})`,
	}
	const HTML = {
		'a tag': `See <a class="x" href="${REFUSED}">this</a>.`,
		'a tag over more lines': `<div>\n<a\n  href='${REFUSED}'\n>this</a>\n</div>`,
	}

	describe('of a Markdown article', () => {
		test.each(Object.entries({
			...BODIES,
			...HTML,
			'an automatic link': `See <${REFUSED}>.`,
			'a tag without quotes': `See <a title=peas href=${REFUSED}>this</a>.`,
		}))('%s is checked', async (_, body) => {
			const before = await read('articles/plain.md')
			expect(await core().updateEntry({ collection: 'articles', slug: 'plain', body })).toMatchObject(refused)
			expect(await read('articles/plain.md')).toBe(before)
			expect(await core().createEntry({ collection: 'articles', slug: 'new', frontmatter: {}, body })).toMatchObject(refused)
			expect(await core().getEntry('articles', 'new')).toBeNull()
		})

		test.each(Object.entries({
			...BODIES,
			...HTML,
			'a string in braces': `See <a href={'${REFUSED}'}>this</a>.`,
			'a prop of a component': `<Button url="${REFUSED}" />`,
			'a prop with a list': `<Menu items={[{ label: 'This', href: '${REFUSED}' }]} />`,
			'a spread object': `<Button {...{ href: '${REFUSED}' }} />`,
			'an exported object': `export const menu = [{ href: '${REFUSED}' }]\n\nText`,
			'a prop with a list next to a mistake': `<Menu items={[{ href: '${REFUSED}' }]} />\n\nand {`,
			'a tag in an expression': `{true && <a href="${REFUSED}">this</a>}`,
			'a tag next to an unfinished expression': `<a href="${REFUSED}">this</a> and {`,
		}))('%s in MDX is checked', async (_, body) => {
			expect(await core().updateEntry({ collection: 'articles', slug: 'rich', body })).toMatchObject(refused)
			expect(await core().createEntry({ collection: 'articles', slug: 'new', frontmatter: {}, body, fileExtension: 'mdx' })).toMatchObject(refused)
		})

		test.each(['plain', 'rich'])('what is not an address, and every usual address, is saved (%s)', async slug => {
			const body = [
				'[a](/page) [b](../page.html) [c](#part) [d](?q=1) [e](https://example.com/a:b)',
				'[f](mailto:garden@example.com) [g](tel:+420123456789) ![h](./cover.jpg) <a href="/page">i</a>',
				`Write javascript:alert(1), or \`[x](${REFUSED})\`.`,
				`\`\`\`html\n<a href="${REFUSED}">x</a>\n\`\`\``,
				'Peas[^1]\n\n[^1]: Source:peas',
			].join('\n\n')
			expect(await core().updateEntry({ collection: 'articles', slug, body })).toMatchObject({ success: true })
		})

		test('MDX with a mistake can be repaired whatever addresses it has, and saved with code in it', async () => {
			const menu = `<Menu items={[{ href: '${OLD}' }]} />\n\n<Card>\n[old](${OLD}#card)\n</Card>`
			await write('src/content/articles/broken.mdx', `---\ntitle: Peas\n---\n${menu}\n\nand {\n`)
			const save = (body: string) => core().updateEntry({ collection: 'articles', slug: 'broken', body })
			expect(await save(`${menu}\n\nand more\n`)).toMatchObject({ success: true })
			expect(await save(`${menu}\n\nand {\n\n\`<a href="${REFUSED}">\`\n\n~~~\n{ href: '${REFUSED}' }\n~~~\n`)).toMatchObject({ success: true })
		})

		test('the refusal names the address', async () => {
			const { error } = await core().updateEntry({ collection: 'articles', slug: 'plain', body: `[a](/page) [b](${REFUSED})` })
			expect(error).toContain(`"${REFUSED}"`)
		})

		test('an address the article has does not stand in the way of another edit', async () => {
			expect(await core().updateEntry({ collection: 'articles', slug: 'old', body: `More [old](${OLD})` })).toMatchObject({ success: true })
			expect(await core().updateEntry({ collection: 'articles', slug: 'old', frontmatter: { title: 'Beans' } })).toMatchObject({ success: true })
			expect(await core().updateEntry({ collection: 'articles', slug: 'old', body: `[new](${REFUSED})` })).toMatchObject(refused)
		})
	})

	describe('of a rich text field', () => {
		test.each(Object.entries({ ...BODIES, ...HTML }))('%s is checked', async (_, text) => {
			expect(await core().updateEntry({ collection: 'articles', slug: 'plain', frontmatter: { intro: text } })).toMatchObject(refused)
			expect(await core().updateEntry({ collection: 'articles', slug: 'plain', frontmatter: { footer: { note: text } } })).toMatchObject(refused)
			expect(await core().createEntry({ collection: 'articles', slug: 'new', frontmatter: { intro: text } })).toMatchObject(refused)
		})

		test('usual links are saved', async () => {
			const intro = '[a](/page), [b](#part), [c](mailto:garden@example.com), [d](tel:123) and note: this'
			expect(await core().updateEntry({ collection: 'articles', slug: 'plain', frontmatter: { intro } })).toMatchObject({ success: true })
		})
	})

	describe('of a content field', () => {
		test.each([
			{ website: REFUSED },
			{ cover: REFUSED },
			{ buttonHref: REFUSED },
			{ menu: [{ label: 'This', target: REFUSED }] },
		])('%j is checked', async frontmatter => {
			const before = await read('articles/plain.md')
			expect(await core().updateEntry({ collection: 'articles', slug: 'plain', frontmatter })).toMatchObject(refused)
			expect(await read('articles/plain.md')).toBe(before)
			expect(await core().createEntry({ collection: 'articles', slug: 'new', frontmatter })).toMatchObject(refused)
		})

		test('an added item is checked', async () => {
			const add = (target: string) => core().addArrayItem({ collection: 'articles', slug: 'plain', field: 'menu', value: { label: 'This', target } })
			expect(await add(REFUSED)).toMatchObject(refused)
			expect(await add('/page')).toMatchObject({ success: true })
		})

		test('a field the config does not declare is known by its name', async () => {
			const update = (frontmatter: Record<string, unknown>) => core().updateEntry({ collection: 'notes', slug: 'one', frontmatter })
			for (const frontmatter of [{ link: REFUSED }, { hero: { imageSrc: REFUSED } }, { links: [REFUSED] }, { items: [{ page_url: REFUSED }] }]) {
				expect(await update(frontmatter)).toMatchObject(refused)
			}
			expect(await update({ links: { shop: '/shop', blog: REFUSED } })).toMatchObject({ error: expect.stringContaining('in the field "links > blog"') })
			expect(await update({ link: { label: 'News: summer', href: '/page' } })).toMatchObject({ success: true })
			expect(await update({ link: { text: 'News: summer', page: '/page' } })).toMatchObject({ success: true })
			expect(await update({ links: [{ label: 'News: summer', target: '/page' }] })).toMatchObject({ success: true })
			expect(await update({ linkLabel: 'Note:peas', title: 'Note:peas', blink: 'Note:peas', link: '#part' })).toMatchObject({ success: true })
		})

		test('a declared text in a link is text, a declared address in it is checked', async () => {
			const update = (frontmatter: Record<string, unknown>) => core().updateEntry({ collection: 'articles', slug: 'plain', frontmatter })
			expect(await update({ links: [{ caption: 'News: summer', target: '/page' }], link: { caption: 'News: summer', page: '/page' } }))
				.toMatchObject({ success: true })
			expect(await update({ links: [{ caption: 'News', target: REFUSED }] })).toMatchObject(refused)
			expect(await update({ link: { caption: 'News', page: REFUSED } })).toMatchObject(refused)
		})

		test('usual addresses and ordinary text are saved', async () => {
			for (const website of ['https://example.com', '/page', '../page', '#part', 'mailto:garden@example.com', 'tel:+420123456789', '']) {
				const frontmatter = { website, buttonHref: website, title: 'Note:peas', cover: './cover.jpg' }
				expect(await core().updateEntry({ collection: 'articles', slug: 'plain', frontmatter })).toMatchObject({ success: true })
			}
		})

		test('an address the entry has does not stand in the way of another edit', async () => {
			const menu = [{ label: 'Renamed', target: OLD }, { label: 'New', target: '/page' }]
			expect(await core().updateEntry({ collection: 'articles', slug: 'old', frontmatter: { title: 'Beans', menu } })).toMatchObject({ success: true })
			expect(await core().addArrayItem({ collection: 'articles', slug: 'old', field: 'menu', value: { label: 'B', target: '/b' } }))
				.toMatchObject({ success: true })
			expect(await core().updateEntry({ collection: 'articles', slug: 'old', frontmatter: { website: REFUSED } })).toMatchObject(refused)
		})
	})
})
