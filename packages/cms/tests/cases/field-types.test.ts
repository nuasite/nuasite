import { defineCmsCollection, defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
import { describe, expect, test } from 'bun:test'

describe('defineCmsCollection — runtime config normalization', () => {
	test('strips the `cms` block from the returned config', () => {
		const result = defineCmsCollection({
			schema: n.object({ title: n.text() }),
			cms: { pathname: [{ field: 'slug' }] },
		})
		expect('cms' in result).toBe(false)
		expect('schema' in result).toBe(true)
	})

	test('stamps `type: content_layer` on a loader (Content Layer) collection', () => {
		// Astro's content-config parser requires a loader collection to carry
		// `type: 'content_layer'` (its own `defineCollection` sets it). Without this
		// the bare config is rejected with "Invalid input" at content-config load.
		const result = defineCmsCollection({
			loader: glob({ pattern: '**/*.md', base: './content/articles' }),
			schema: n.object({ title: n.text() }),
			cms: { pathname: [{ field: 'slug' }] },
		})
		expect((result as { type?: string }).type).toBe('content_layer')
		expect('loader' in result).toBe(true)
	})

	test('leaves a loader-less (folder) collection without a `type`', () => {
		// Legacy `type: 'content'`/`'data'` collections have no `loader`; Astro's
		// parser accepts them with an absent type, so we must not stamp one.
		const result = defineCmsCollection({
			schema: n.object({ title: n.text() }),
			cms: { display: 'tabs' },
		})
		expect('type' in result).toBe(false)
	})

	test('does not override an explicit `type` on a loader collection', () => {
		const result = defineCmsCollection({
			type: 'content_layer',
			loader: glob({ pattern: '**/*.md', base: './content/x' }),
			schema: n.object({ title: n.text() }),
		})
		expect((result as { type?: string }).type).toBe('content_layer')
	})
})

describe('defineCmsSingleton — the same Astro config as defineCmsCollection', () => {
	test('strips the `cms` block and stamps `type: content_layer` on the loader collection', () => {
		const loader = glob({ pattern: 'site.json', base: './src/content/site' })
		const result = defineCmsSingleton({
			loader,
			schema: n.object({ name: n.text() }),
			cms: { label: 'Site settings' },
		})
		expect('cms' in result).toBe(false)
		expect(result.loader).toBe(loader)
		expect((result as { type?: string }).type).toBe('content_layer')
	})
})

describe('hints in the second argument are editor-only', () => {
	// The hints exist purely for the scanner to read out of the config source; they must not
	// reach the Zod schema, or a label would start deciding which values an entry may hold.
	test('accepts and rejects exactly the same values with and without hints', () => {
		const values = ['zpravy', 'tipy'] as const
		const bare = n.enum([...values])
		const hinted = n.enum([...values], { label: 'Rubrika', help: 'Kam článek patří', group: 'Meta', sidebar: true })

		for (const value of ['zpravy', 'tipy', 'zruseno', '', 'Rubrika']) {
			expect(hinted.safeParse(value).success).toBe(bare.safeParse(value).success)
		}
		expect(hinted.safeParse('tipy').success).toBe(true)
		expect(hinted.safeParse('zruseno').success).toBe(false)
		expect(hinted.options).toEqual(bare.options)
	})

	test('n.array and n.object accept and reject the same values with and without hints', () => {
		const shape = { title: n.text() }
		const bare = n.array(n.object(shape))
		const hinted = n.array(n.object(shape, { label: 'Výhoda' }), { label: 'Výhody', help: 'Tři stačí' })

		for (const value of [[], [{ title: 'A' }], [{}], [{ title: 1 }], {}, 'Výhody']) {
			expect(hinted.safeParse(value)).toEqual(bare.safeParse(value))
		}
	})
})
