import { createCmsCore, createNodeFs, scanCollections } from '@nuasite/cms-core'
import type { CollectionDefinition } from '@nuasite/cms-types'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { editYamlSource } from '../../../cms-core/src/handlers/edit-in-place'
import { n } from '../../src/fields'
import { type FieldWriteOperation, readField, writeField } from '../../src/handlers/field-ops'

const CONFIG = `import { defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
const hero = n.section(n.object({ background: n.enum(['plain', 'dark'], { group: 'Look' }), title: n.text() }), {
	label: 'Opening',
	presets: [{ values: { background: 'dark', title: 'Hello' } }],
})
const home = defineCmsSingleton({
	loader: glob({ pattern: 'home.yaml', base: './src/content/pages' }),
	schema: n.object({
		title: n.text(),
		sections: n.sections({
			hero,
			cards: n.section(n.object({ title: n.textarea(), items: n.array(n.object({ label: n.text() })) })),
		}),
	}),
})
export const collections = { home }
`

const HERO = `  # Keep the greeting short.
  - type: hero
    background: plain
    title: "Welcome"
`
const CARDS = `  # Prices are elsewhere on purpose.
  - type: cards
    title: What we do
    items:
      - label: Bowls # the bestseller
      - label: Cups
`
const RETIRED = `  - type: retired
    note: Kept as it was
`
const HEAD = `# The home page
title: Home

sections:
`
const page = (...sections: string[]) => HEAD + sections.join('\n')

describe('sections of a page', () => {
	let root: string
	let file: string
	let definitions: Record<string, CollectionDefinition>
	let core: ReturnType<typeof createCmsCore>

	beforeEach(async () => {
		root = path.join(import.meta.dir, `__sections-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
		file = path.join(root, 'src/content/pages/home.yaml')
		await fs.mkdir(path.dirname(file), { recursive: true })
		await fs.writeFile(path.join(root, 'src/content.config.ts'), CONFIG)
		await fs.writeFile(file, page(HERO, CARDS, RETIRED))
		const nodeFs = createNodeFs(root)
		definitions = await scanCollections(nodeFs)
		core = createCmsCore(nodeFs)
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	const source = () => fs.readFile(file, 'utf8')
	const write = (operation: FieldWriteOperation, at: string, body: Record<string, unknown> = {}) =>
		writeField(operation, { address: `home/home#${at}`, ...body }, core, definitions)

	test('the scan lists the section types with their own fields and presets', () => {
		const field = definitions['home']!.fields.find(({ name }) => name === 'sections')!
		expect(field).toMatchObject({ type: 'array', itemType: 'object' })
		expect(field.fields).toBeUndefined()
		expect(field.sections?.map(({ type, label }) => [type, label])).toEqual([['hero', 'Opening'], ['cards', undefined]])
		expect(field.sections?.[0]?.presets).toEqual([{ values: { background: 'dark', title: 'Hello' } }])
		// The same name in two types is two fields.
		expect(field.sections?.map(section => section.fields.find(({ name }) => name === 'title')?.type)).toEqual(['text', 'textarea'])
	})

	test('adding a section adds its lines and leaves the others, with their comments, as they were', async () => {
		const result = await write('add-item', 'sections', { index: 1, value: { type: 'hero', background: 'dark', title: 'Hello' } })
		expect(result.status).toBe(200)
		expect(await source()).toBe(page(HERO, '  - type: hero\n    background: dark\n    title: Hello\n', CARDS, RETIRED))
	})

	test('a moved section takes its comments with it, and moving it back restores the file', async () => {
		expect((await write('move-item', 'sections.1', { index: 2 })).status).toBe(200)
		expect(await source()).toBe(page(HERO, RETIRED, CARDS))
		await write('move-item', 'sections.2', { index: 1 })
		expect(await source()).toBe(page(HERO, CARDS, RETIRED))
	})

	test('so does the first one, there and back', async () => {
		expect((await write('move-item', 'sections.0', { index: 1 })).status).toBe(200)
		expect(await source()).toBe(page(CARDS, HERO, RETIRED))
		await write('move-item', 'sections.1', { index: 0 })
		expect(await source()).toBe(page(HERO, CARDS, RETIRED))
	})

	test('removing a section takes out its lines only', async () => {
		expect((await write('remove-item', 'sections.1')).status).toBe(200)
		expect(await source()).toBe(page(HERO, RETIRED))
	})

	test('a duplicate goes in as a section of its own', async () => {
		const { body } = await readField('home/home#sections.0', core, definitions)
		expect((await write('add-item', 'sections', { index: 1, value: body.value })).status).toBe(200)
		await write('update', 'sections.1.title', { value: 'Second' })
		expect((await readField('home/home#sections.0.title', core, definitions)).body.value).toBe('Welcome')
		expect((await readField('home/home#sections.1.title', core, definitions)).body.value).toBe('Second')
	})

	test('hiding marks the section, and showing it again leaves the file as it was', async () => {
		expect((await write('update', 'sections.1.hidden', { value: true })).status).toBe(200)
		expect((await readField('home/home#sections.1.hidden', core, definitions)).body.value).toBe(true)
		expect((await write('update', 'sections.1.hidden', { value: false })).status).toBe(200)
		expect(await source()).toBe(page(HERO, CARDS, RETIRED))
	})

	test('saving the settings form changes the line of the one setting', async () => {
		const { body } = await readField('home/home#sections.0', core, definitions)
		const value = { ...(body.value as object), background: 'dark' }
		expect((await write('update', 'sections.0', { value })).status).toBe(200)
		expect(await source()).toBe(page(HERO.replace('plain', 'dark'), CARDS, RETIRED))
	})

	test('a field is writable only in a section whose type declares it', async () => {
		expect((await write('update', 'sections.1.items.0.label', { value: 'Plates' })).status).toBe(200)
		expect((await write('update', 'sections.0.items', { value: [] })).status).toBe(400)
		expect((await write('update', 'sections.1.background', { value: 'dark' })).status).toBe(400)
	})

	test('a section of a type removed from the code is kept: it moves, hides and goes, but is not added or edited', async () => {
		expect((await write('update', 'sections.2.note', { value: 'x' })).status).toBe(400)
		expect((await write('add-item', 'sections', { value: { type: 'retired' } })).status).toBe(400)
		expect((await write('add-item', 'sections', { value: { title: 'No type' } })).status).toBe(400)
		expect(await source()).toBe(page(HERO, CARDS, RETIRED))
		expect((await write('update', 'sections.2.hidden', { value: true })).status).toBe(200)
		expect((await write('move-item', 'sections.2', { index: 0 })).status).toBe(200)
		expect((await write('remove-item', 'sections.0')).status).toBe(200)
	})

	test('an operation is taken back by writing the list as it was, unless the file changed since', async () => {
		const { body: before } = await readField('home/home#sections', core, definitions)
		const removed = await write('remove-item', 'sections.2')
		const undo = { value: before.value, baseHash: removed.body.sourceHash }
		expect((await write('update', 'sections', undo)).status).toBe(200)
		expect(await source()).toBe(page(HERO, CARDS, RETIRED))
		await write('update', 'title', { value: 'Changed elsewhere' })
		expect((await write('update', 'sections', undo)).status).toBe(409)
	})

	test('the last section can go and a first one be added', async () => {
		for (let i = 0; i < 3; i++) expect((await write('remove-item', 'sections.0')).status).toBe(200)
		expect((await write('add-item', 'sections', { value: { type: 'hero', background: 'dark', title: 'Hello' } })).status).toBe(200)
		expect(await source()).toContain('sections:\n  - type: hero\n')
	})

	describe('the addresses in them', () => {
		const REFUSED = 'javascript:alert(1)'
		const OLD = 'javascript:old()'
		const PROMO = `  - type: promo
    label: Shop
    cover: /cup.jpg
    page: /shop
    intro: "See [the shop](/shop)."
    buttonHref: /shop
    offers:
      - label: Cups
        page: /cups
`
		const OLD_PROMO = PROMO.replace('page: /shop', `page: ${OLD}`)

		/** The page with these sections, in a site that has read nothing of it yet. */
		async function load(...sections: string[]): Promise<void> {
			const promo = `promo: n.section(n.object({
				label: n.text(), cover: n.image(), page: n.url(), intro: n.markdown(), buttonHref: n.text(),
				offers: n.array(n.object({ label: n.text(), page: n.url() })),
			})),`
			await fs.writeFile(path.join(root, 'src/content.config.ts'), CONFIG.replace('			hero,\n', `			hero,\n${promo}\n`))
			await fs.writeFile(file, page(...sections))
			const nodeFs = createNodeFs(root)
			definitions = await scanCollections(nodeFs)
			core = createCmsCore(nodeFs)
		}

		const valueOf = async (at: string) => (await readField(`home/home#${at}`, core, definitions)).body.value

		test.each([
			['an address', 'page', REFUSED, 'sections > page'],
			['an image', 'cover', REFUSED, 'sections > cover'],
			['a link in Markdown', 'intro', `See [the shop](${REFUSED}).`, 'sections > intro'],
			['a text named as an address', 'buttonHref', REFUSED, 'sections > buttonHref'],
			['an address in a list item', 'offers.0.page', REFUSED, 'sections > offers > page'],
		])('%s that cannot be used is refused and named', async (_, name, value, field) => {
			await load(HERO, PROMO)
			const { status, body } = await write('update', `sections.1.${name}`, { value })
			expect(status).toBe(400)
			expect(body.error).toContain(`"${REFUSED}" in the field "${field}"`)
			expect(await source()).toBe(page(HERO, PROMO))
		})

		test('so it is in the settings form, a new list item and a new section', async () => {
			await load(HERO, PROMO)
			const section = await valueOf('sections.1') as Record<string, unknown>
			const answers = [
				await write('update', 'sections.1', { value: { ...section, page: REFUSED } }),
				await write('add-item', 'sections.1.offers', { value: { label: 'Bowls', page: REFUSED } }),
				await write('add-item', 'sections', { value: { ...section, cover: REFUSED } }),
			]
			for (const { status, body } of answers) {
				expect(status).toBe(400)
				expect(body.error).toContain(REFUSED)
			}
			expect(await source()).toBe(page(HERO, PROMO))
		})

		test('usual ones and ordinary text are written', async () => {
			await load(HERO, PROMO)
			const edits = { page: 'https://example.com', cover: '/bowl.jpg', intro: '[Write](mailto:shop@example.com)', label: 'Note: open' }
			for (const [name, value] of Object.entries(edits)) expect((await write('update', `sections.1.${name}`, { value })).status).toBe(200)
			expect(await valueOf('sections.1')).toMatchObject(edits)
		})

		test('one the section has does not stand in the way of moving, duplicating, hiding or editing it', async () => {
			await load(HERO, OLD_PROMO)
			expect((await write('move-item', 'sections.1', { index: 0 })).status).toBe(200)
			expect((await write('add-item', 'sections', { index: 1, value: await valueOf('sections.0') })).status).toBe(200)
			expect((await write('update', 'sections.0.hidden', { value: true })).status).toBe(200)
			expect((await write('update', 'sections.0.label', { value: 'Store' })).status).toBe(200)
			expect(await valueOf('sections.0')).toMatchObject({ label: 'Store', page: OLD, hidden: true })
		})

		test('a removed section that had one comes back, and can go and come back again', async () => {
			await load(HERO, OLD_PROMO)
			const value = await valueOf('sections.1')
			for (let i = 0; i < 2; i++) {
				expect((await write('remove-item', 'sections.1')).status).toBe(200)
				expect(await source()).not.toContain(OLD)
				expect((await write('add-item', 'sections', { index: 1, value })).status).toBe(200)
				expect(await valueOf('sections.1')).toEqual(value)
			}
		})

		test('settings that replaced one are taken back', async () => {
			await load(HERO, OLD_PROMO)
			const value = await valueOf('sections.1') as Record<string, unknown>
			expect((await write('update', 'sections.1', { value: { ...value, page: '/shop' } })).status).toBe(200)
			expect((await write('update', 'sections.1', { value })).status).toBe(200)
			expect(await valueOf('sections.1.page')).toBe(OLD)
		})

		test('only one that was in the file comes back so, and only in this file', async () => {
			await load(HERO, OLD_PROMO)
			const value = await valueOf('sections.1') as Record<string, unknown>
			await write('remove-item', 'sections.1')
			expect((await write('add-item', 'sections', { value: { ...value, page: REFUSED } })).status).toBe(400)
			// Refused, it is not remembered either.
			expect((await write('add-item', 'sections', { value: { ...value, page: REFUSED } })).status).toBe(400)
			const configFile = path.join(root, 'src/content.config.ts')
			await fs.writeFile(configFile, (await fs.readFile(configFile, 'utf8')).replace("'home.yaml'", "'*.yaml'"))
			await fs.writeFile(path.join(path.dirname(file), 'other.yaml'), page(HERO))
			definitions = await scanCollections(createNodeFs(root))
			const other = await writeField('add-item', { address: 'home/other#sections', value }, core, definitions)
			expect(other.body.error).toContain(OLD)
		})

		test.each<[string, () => Promise<unknown>]>([
			['deleted', () => core.deleteEntry('home', 'home')],
			['renamed', () => core.renameEntry('home', 'home', 'start')],
			['deleted outside the editor', () => fs.rm(file)],
		])('another entry at the path of one that was %s does not get them', async (_, leave) => {
			await load(HERO, OLD_PROMO)
			// An ordinary collection: the entry of a singleton is not deleted or renamed through the core.
			const configFile = path.join(root, 'src/content.config.ts')
			await fs.writeFile(configFile, (await fs.readFile(configFile, 'utf8')).replaceAll('defineCmsSingleton', 'defineCmsCollection'))
			core = createCmsCore(createNodeFs(root))
			const value = await valueOf('sections.1')
			await write('remove-item', 'sections.1')
			await leave()
			const created = await core.createEntry({ collection: 'home', slug: 'home', frontmatter: { title: 'New', sections: [] } })
			expect(created).toMatchObject({ success: true })
			const { status, body } = await write('add-item', 'sections', { value })
			expect(status).toBe(400)
			expect(body.error).toContain(OLD)
		})

		test('the latest 30 are remembered', async () => {
			const promos = Array.from({ length: 31 }, (_, at) => PROMO.replace('page: /shop', `page: javascript:old(${at})`))
			await load(HERO, ...promos)
			const values = await valueOf('sections') as unknown[]
			for (const _ of promos) expect((await write('remove-item', 'sections.1')).status).toBe(200)
			expect((await write('add-item', 'sections', { value: values[1] })).status).toBe(400)
			expect((await write('add-item', 'sections', { value: values[2] })).status).toBe(200)
			expect((await write('add-item', 'sections', { value: values[31] })).status).toBe(200)
		})
	})
})

test('only a list written with keepItems takes comments along: any other one is written as it was before sections', () => {
	const list = 'tags:\n  # The first one.\n  - a\n  - b\n'
	expect(editYamlSource(list, { tags: ['b', 'a'] })).toBe('tags:\n  # The first one.\n  - b\n  - a\n')
	expect(editYamlSource(list, { tags: ['b', 'a'] }, true)).toBe('tags:\n  - b\n  # The first one.\n  - a\n')
	expect(editYamlSource(list, { tags: ['a', 'b', 'c'] })).toBe('tags:\n  - a\n  - b\n  - c\n')
})

describe('n.sections: the schema of a page', () => {
	const schema = n.sections({ hero: n.section(n.object({ title: n.text() })), cards: n.section(n.object({ count: n.number() })) })

	test('each section is checked against its own type', () => {
		expect(schema.safeParse([{ type: 'hero', title: 'Hi', hidden: true }, { type: 'cards', count: 2 }]).success).toBe(true)
		const wrong = schema.safeParse([{ type: 'hero', title: 'Hi' }, { type: 'cards', count: 'two' }])
		expect(wrong.error?.issues.map(issue => issue.path)).toEqual([[1, 'count']])
	})

	test('a section of an unknown type does not fail the page', () => {
		const sections = [{ type: 'retired', note: 'Kept' }]
		expect(schema.parse(sections) as unknown).toEqual(sections)
	})
})
