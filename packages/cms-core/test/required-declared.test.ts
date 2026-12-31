import { createNodeFs, scanCollections } from '@nuasite/cms-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'

// A form refuses to save an entry with a required field cleared inside an object. With `required` inferred from the
// entries, or left at its default for a schema the parser cannot read, that would lock an entry over a field that may be
// optional, so only a declared one is marked.
describe('scanCollections: requiredDeclared', () => {
	let root: string

	beforeEach(async () => {
		root = path.join(import.meta.dir, `__required-declared-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
		await write('src/content/posts/a.md', '---\ntitle: A\nseo:\n  weight: 2\nitems:\n  - weight: 1\n---\n')
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	async function write(file: string, content: string): Promise<void> {
		await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
		await fs.writeFile(path.join(root, file), content)
	}

	/** `weight` in the object and in the list items. */
	async function scanWeights(config?: string) {
		if (config !== undefined) {
			await write(
				'src/content.config.ts',
				`import { defineCollection, z } from 'astro:content'
import { glob } from 'astro/loaders'
import { seo, weight } from './schemas'
${config}
export const collections = { posts: defineCollection({ loader: glob({ pattern: '*.md', base: './src/content/posts' }), schema }) }
`,
			)
		}
		const fields = (await scanCollections(createNodeFs(root)))['posts']?.fields ?? []
		return ['seo', 'items'].map(name => {
			const field = fields.find(one => one.name === name)?.fields?.find(one => one.name === 'weight')
			return { required: field?.required, requiredDeclared: field?.requiredDeclared }
		})
	}

	const withWeight = (weight: string) =>
		`const schema = z.object({ title: z.string(), seo: z.object({ weight: ${weight} }), items: z.array(z.object({ weight: ${weight} })) })`

	test.each(['z.number()', 'z.number().min(1)', 'z.coerce.number()', 'z.coerce.date()', 'z.enum(["a"])'])('declared: %s', async weight => {
		const declared = { required: true, requiredDeclared: true }
		expect(await scanWeights(withWeight(weight))).toEqual([declared, declared])
	})

	test.each(['z.number().optional()', 'z.number().default(1)', 'weight.optional()'])('optional: %s', async weight => {
		const optional = { required: false, requiredDeclared: undefined }
		expect(await scanWeights(withWeight(weight))).toEqual([optional, optional])
	})

	const unknown = { required: true, requiredDeclared: undefined }

	const unread = ['weight', 'weight.min(1)', 'z.union([z.number(), z.undefined()])', 'z.number().or(z.undefined())', 'z.optional(z.number())']
	test.each(unread)('not known: %s', async weight => {
		expect(await scanWeights(withWeight(weight))).toEqual([unknown, unknown])
	})

	test('not known: the whole object imported from another file', async () => {
		expect(await scanWeights('const schema = z.object({ title: z.string(), seo, items: z.array(seo) })')).toEqual([unknown, unknown])
	})

	test('inferred: a collection with no config', async () => {
		expect(await scanWeights()).toEqual([unknown, unknown])
	})
})
