import { createCmsCore, createNodeFs } from '@nuasite/cms-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'

// ---------------------------------------------------------------------------
// An update merges what it is sent, so a key it is not sent stays. Removing one has to be said,
// and the file must then not hold the key at all: `z.date().optional()` refuses a `null`.
// ---------------------------------------------------------------------------

let root: string

beforeEach(async () => {
	root = path.join(import.meta.dir, `__unset-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
	await write(
		'src/content/config.ts',
		`import { defineCollection, z } from 'astro:content'
const schema = z.object({ title: z.string(), until: z.date().optional() })
export const collections = { news: defineCollection({ schema }), posts: defineCollection({ schema }) }
`,
	)
})

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true })
})

async function write(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
	await fs.writeFile(path.join(root, file), content)
}

const read = (file: string) => fs.readFile(path.join(root, file), 'utf8')

describe('updateEntry removes the keys in unset', () => {
	const cases = [
		{ file: 'news/a.yaml', before: '# Kept\ntitle: One\nuntil: 2026-05-04\n', after: '# Kept\ntitle: Two\n' },
		{ file: 'news/a.json', before: '{\n  "title": "One",\n  "until": "2026-05-04"\n}\n', after: '{\n  "title": "Two"\n}\n' },
		{ file: 'posts/a.md', before: '---\ntitle: One\nuntil: 2026-05-04\n---\nText\n', after: '---\ntitle: Two\n---\nText\n' },
		// An anchor cannot be edited in place, so the block is written afresh.
		{ file: 'posts/a.md', before: '---\ntitle: &t One\nuntil: 2026-05-04\n---\nText\n', after: '---\ntitle: Two\n---\nText\n' },
	]
	test.each(cases)('$file', async ({ file, before, after }) => {
		await write(`src/content/${file}`, before)
		const core = createCmsCore(createNodeFs(root))

		const result = await core.updateEntry({ collection: path.dirname(file), slug: 'a', frontmatter: { title: 'Two' }, unset: ['until'] })

		expect(result.success).toBe(true)
		expect(await read(`src/content/${file}`)).toBe(after)
	})

	test('a required key is not removed', async () => {
		const before = 'title: One\nuntil: 2026-05-04\n'
		await write('src/content/news/a.yaml', before)
		const core = createCmsCore(createNodeFs(root))

		const result = await core.updateEntry({ collection: 'news', slug: 'a', unset: ['title'] })

		expect(result).toEqual({ success: false, error: 'Field "title" is required' })
		expect(await read('src/content/news/a.yaml')).toBe(before)
	})

	test('a key that is only left out stays', async () => {
		await write('src/content/news/a.yaml', 'title: One\nuntil: 2026-05-04\n')
		const core = createCmsCore(createNodeFs(root))

		await core.updateEntry({ collection: 'news', slug: 'a', frontmatter: { title: 'Two' } })

		expect(await read('src/content/news/a.yaml')).toBe('title: Two\nuntil: 2026-05-04\n')
	})
})
