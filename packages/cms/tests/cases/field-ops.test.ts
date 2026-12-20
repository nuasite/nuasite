import { createCmsCore, createNodeFs, scanCollections } from '@nuasite/cms-core'
import type { CollectionDefinition } from '@nuasite/cms-types'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { declaredField, readField, writeField } from '../../src/handlers/field-ops'

const CONFIG = `import { defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
const page = n.object({ title: n.text(), links: n.array(n.object({ label: n.text() })) })
const site = defineCmsSingleton({
	loader: glob({ pattern: 'site.json', base: './src/content/site' }),
	schema: n.object({ name: n.text(), translations: n.object({ en: page, cs: page }) }),
})
const plain = defineCmsSingleton({
	loader: glob({ pattern: 'plain.json', base: './src/content/plain' }),
	schema: n.object({ name: n.text(), translations: n.object({ cs: n.object({ tagline: n.text() }) }) }),
})
export const collections = { site, plain }
`

const SITE = {
	name: 'Example',
	translations: {
		en: { title: 'Welcome', links: [{ label: 'Home' }, { label: 'About' }] },
		cs: { title: 'Vítejte' },
	},
}

describe('field routes', () => {
	let root: string
	let definitions: Record<string, CollectionDefinition>
	let core: ReturnType<typeof createCmsCore>

	beforeEach(async () => {
		root = path.join(import.meta.dir, `__field-ops-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
		const files: Record<string, string> = {
			'src/content.config.ts': CONFIG,
			'src/content/site/site.json': JSON.stringify(SITE, null, 2) + '\n',
			'src/content/plain/plain.json': JSON.stringify({ name: 'Plain' }, null, 2) + '\n',
		}
		for (const [relative, content] of Object.entries(files)) {
			await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true })
			await fs.writeFile(path.join(root, relative), content)
		}
		const nodeFs = createNodeFs(root)
		definitions = await scanCollections(nodeFs)
		core = createCmsCore(nodeFs)
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	const site = async () => JSON.parse(await fs.readFile(path.join(root, 'src/content/site/site.json'), 'utf8'))

	test('a declared path is found in the fields, an undeclared one is not', () => {
		const fields = definitions['site']!.fields
		expect(declaredField(fields, 'translations.en.title')?.field.name).toBe('title')
		expect(declaredField(fields, 'translations.en.links.1')).toMatchObject({ item: true })
		expect(declaredField(fields, 'translations.en.links.1.label')?.field.name).toBe('label')
		expect(declaredField(fields, 'translations.en.subtitle')).toBeNull()
		expect(declaredField(fields, 'name.0')).toBeNull()
	})

	test('a read gives the value and the hash an edit sends back', async () => {
		const read = await readField('site/site#translations.en.title', core, definitions)
		expect(read.status).toBe(200)
		expect(read.body.value).toBe('Welcome')
		expect(read.body.sourceHash).toBeString()
	})

	test('an update writes the one nested value and leaves the rest of the entry', async () => {
		const { body: { sourceHash } } = await readField('site/site#translations.cs.title', core, definitions)
		const result = await writeField('update', { address: 'site/site#translations.cs.title', value: 'Ahoj', baseHash: sourceHash }, core, definitions)
		expect(result).toMatchObject({ status: 200, body: { success: true } })
		expect(await site()).toEqual({ ...SITE, translations: { ...SITE.translations, cs: { title: 'Ahoj' } } })
	})

	test('an edit against a file that changed since is refused and nothing is written', async () => {
		const { body: { sourceHash } } = await readField('site/site#name', core, definitions)
		await writeField('update', { address: 'site/site#name', value: 'Changed elsewhere' }, core, definitions)
		const stale = await writeField('update', { address: 'site/site#name', value: 'Mine', baseHash: sourceHash }, core, definitions)
		expect(stale.status).toBe(409)
		expect((await site()).name).toBe('Changed elsewhere')
	})

	test('an address the scan does not know, or a path the schema does not declare, is refused before writing', async () => {
		const before = await site()
		expect((await writeField('update', { address: 'site/other#name', value: 'x' }, core, definitions)).status).toBe(404)
		expect((await writeField('update', { address: 'nope/site#name', value: 'x' }, core, definitions)).status).toBe(404)
		expect((await writeField('update', { address: 'site/site#translations.cs.subtitle', value: 'x' }, core, definitions)).status).toBe(400)
		// A shared key addressed as translated: the schema declares `name` only at the top.
		expect((await writeField('update', { address: 'site/site#translations.cs.name', value: 'x' }, core, definitions)).status).toBe(400)
		expect((await writeField('update', { address: 'not an address', value: 'x' }, core, definitions)).status).toBe(400)
		expect(await site()).toEqual(before)
	})

	test('a collection name the scan does not hold as its own is unknown, not a property of every object', async () => {
		for (const address of ['constructor/x#y', 'toString/x#y', '__proto__/x#y']) {
			expect((await readField(address, core, definitions)).status).toBe(404)
			expect((await writeField('update', { address, value: 'x' }, core, definitions)).status).toBe(404)
		}
	})

	test('a body without a string address, or an update without a value, is refused and nothing is written', async () => {
		for (const body of [null, 'site/site#name', [], {}, { address: 1, value: 'x' }]) {
			expect((await writeField('update', body, core, definitions)).status).toBe(400)
		}
		expect((await writeField('update', { address: 'site/site#name' }, core, definitions)).status).toBe(400)
		expect((await writeField('add-item', { address: 'site/site#translations.en.links' }, core, definitions)).status).toBe(400)
		expect((await writeField('update', { address: 'site/site#name', value: 'x', baseHash: 1 }, core, definitions)).status).toBe(400)
		expect(await site()).toEqual(SITE)
	})

	test('a translated key on an entry without translations is written under the locale', async () => {
		const result = await writeField('update', { address: 'plain/plain#translations.cs.tagline', value: 'Krátce' }, core, definitions)
		expect(result.status).toBe(200)
		expect(JSON.parse(await fs.readFile(path.join(root, 'src/content/plain/plain.json'), 'utf8'))).toEqual({
			name: 'Plain',
			translations: { cs: { tagline: 'Krátce' } },
		})
	})

	test('editing an item of a list shown from the fallback copies the whole list into the locale first', async () => {
		const edit = { address: 'site/site#translations.cs.links.1.label', value: 'O nás', fallbackFrom: 'en' }
		const result = await writeField('update', edit, core, definitions)
		expect(result.status).toBe(200)
		const written = await site()
		expect(written.translations.cs.links).toEqual([{ label: 'Home' }, { label: 'O nás' }])
		expect(written.translations.en.links).toEqual(SITE.translations.en.links)
	})

	test('an item past the end of a list is not written', async () => {
		const result = await writeField('update', { address: 'site/site#translations.en.links.5.label', value: 'x' }, core, definitions)
		expect(result.status).toBe(400)
		expect(await site()).toEqual(SITE)
	})

	test('items are added to and removed from a nested list', async () => {
		const added = await writeField('add-item', { address: 'site/site#translations.en.links', value: { label: 'Blog' }, index: 1 }, core, definitions)
		expect(added.status).toBe(200)
		expect((await site()).translations.en.links).toEqual([{ label: 'Home' }, { label: 'Blog' }, { label: 'About' }])

		const removed = await writeField('remove-item', { address: 'site/site#translations.en.links.0' }, core, definitions)
		expect(removed.status).toBe(200)
		expect((await site()).translations.en.links).toEqual([{ label: 'Blog' }, { label: 'About' }])

		expect((await writeField('add-item', { address: 'site/site#name', value: 'x' }, core, definitions)).status).toBe(400)
		expect((await writeField('remove-item', { address: 'site/site#translations.en.links' }, core, definitions)).status).toBe(400)
	})

	test('move-item puts an item at a new position in its list, under the entry hash', async () => {
		await writeField('add-item', { address: 'site/site#translations.en.links', value: { label: 'Blog' } }, core, definitions)
		const { body: loaded } = await readField('site/site#translations.en.links', core, definitions)

		const down = await writeField(
			'move-item',
			{ address: 'site/site#translations.en.links.0', index: 2, baseHash: loaded.sourceHash },
			core,
			definitions,
		)
		expect(down.status).toBe(200)
		expect((await site()).translations.en.links).toEqual([{ label: 'About' }, { label: 'Blog' }, { label: 'Home' }])

		// The index was read against the file before the move: it may now name another item.
		const stale = await writeField(
			'move-item',
			{ address: 'site/site#translations.en.links.0', index: 1, baseHash: loaded.sourceHash },
			core,
			definitions,
		)
		expect(stale.status).toBe(409)

		const up = await writeField('move-item', { address: 'site/site#translations.en.links.2', index: 0 }, core, definitions)
		expect(up.status).toBe(200)
		expect((await site()).translations.en.links).toEqual([{ label: 'Home' }, { label: 'About' }, { label: 'Blog' }])
	})

	test('move-item refuses a position outside the list, a missing index, and an address that is not an item', async () => {
		const outside = await writeField('move-item', { address: 'site/site#translations.en.links.0', index: 2 }, core, definitions)
		expect(outside.status).toBe(400)
		expect((await writeField('move-item', { address: 'site/site#translations.en.links.0', index: -1 }, core, definitions)).status).toBe(400)
		expect((await writeField('move-item', { address: 'site/site#translations.en.links.0' }, core, definitions)).status).toBe(400)
		expect((await writeField('move-item', { address: 'site/site#translations.en.links', index: 0 }, core, definitions)).status).toBe(400)
		expect((await site()).translations.en.links).toEqual(SITE.translations.en.links)
	})
})
