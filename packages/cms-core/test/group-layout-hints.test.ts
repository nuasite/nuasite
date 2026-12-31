import { createNodeFs, scanCollections } from '@nuasite/cms-core'
import type { FieldDefinition } from '@nuasite/cms-types'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'

// `n.array` and `n.object` take their hints in the second argument, as `n.enum` does.
describe('scanCollections: labels of lists, groups and the fields inside them', () => {
	let root: string

	beforeEach(async () => {
		root = path.join(import.meta.dir, `__group-hints-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
		await fs.mkdir(root, { recursive: true })
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	async function scan(fields: string, entry: string, collection = 'pages') {
		const files = {
			[`src/content/${collection}/a.yaml`]: entry,
			'src/content.config.ts': `import { defineCmsCollection, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
import { reference, z } from 'astro:content'
const pages = defineCmsCollection({
	loader: glob({ pattern: '*.yaml', base: './src/content/${collection}' }),
	schema: n.object({ ${fields} }),
})
export const collections = { '${collection}': pages }
`,
		}
		for (const [relative, content] of Object.entries(files)) {
			await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true })
			await fs.writeFile(path.join(root, relative), content)
		}
		return (await scanCollections(createNodeFs(root)))[collection]!
	}

	const named = (fields: FieldDefinition[] | undefined, name: string) => fields?.find(field => field.name === name)

	const BENEFITS = `benefits: n.array(n.object({ icon: n.text({ label: 'Ikona' }), title: n.text() }), { label: 'Výhody', help: 'Tři stačí' })`

	const STATES = [['with items in the entry', 'benefits:\n  - icon: star\n    title: Fast\n'], ['in no entry yet', 'other: x\n']] as const
	for (const [state, entry] of STATES) {
		test(`a list ${state} has its label, and so has a field of its items`, async () => {
			const benefits = named((await scan(BENEFITS, entry)).fields, 'benefits')
			expect(benefits).toMatchObject({ type: 'array', itemType: 'object', required: true, label: 'Výhody', help: 'Tři stačí' })
			expect(named(benefits?.fields, 'icon')?.label).toBe('Ikona')
			expect(named(benefits?.fields, 'title')?.label).toBeUndefined()
		})
	}

	test('a group has its label, also under a wrapper', async () => {
		const { fields } = await scan(`seo: n.object({ title: n.text({ label: 'Titulek' }) }, { label: 'Vyhledávače' }).optional()`, 'seo:\n  title: A\n')
		const seo = named(fields, 'seo')
		expect(seo).toMatchObject({ type: 'object', required: false, label: 'Vyhledávače' })
		expect(named(seo?.fields, 'title')?.label).toBe('Titulek')
	})

	test('a list of references has its label', async () => {
		const { fields } = await scan(`related: n.array(reference('pages'), { label: 'Související' })`, 'related: [a]\n')
		expect(named(fields, 'related')).toMatchObject({ type: 'array', itemType: 'reference', collection: 'pages', label: 'Související' })
	})

	test('a list in a section has its label, and so has a field of its items', async () => {
		const { fields } = await scan(`sections: n.sections({ perks: n.section(n.object({ ${BENEFITS} })) })`, 'sections: []\n')
		const benefits = named(named(fields, 'sections')?.sections?.[0]?.fields, 'benefits')
		expect(benefits?.label).toBe('Výhody')
		expect(named(benefits?.fields, 'icon')?.label).toBe('Ikona')
	})

	test('without hints nothing is added, nor from the parameters of Zod', async () => {
		const { fields } = await scan(
			`tags: n.array(n.text()), seo: n.object({ title: n.text() }), list: z.array(z.string(), { message: 'Bad' })`,
			'tags: [a]\nseo:\n  title: A\nlist: [b]\n',
		)
		for (const name of ['tags', 'seo', 'list']) {
			const field = named(fields, name)!
			expect(field).toBeDefined()
			for (const key of ['label', 'help', 'group', 'hidden']) expect(field).not.toHaveProperty(key)
		}
	})

	test('the label made from a collection name has capitals only at the start of words', async () => {
		expect((await scan('title: n.text()', 'title: A\n', 'růžové-šaty')).label).toBe('Růžové Šaty')
	})
})
