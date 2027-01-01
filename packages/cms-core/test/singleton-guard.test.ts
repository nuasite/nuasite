import { createCmsCore, createNodeFs } from '@nuasite/cms-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'

// The site reads a singleton's file by name: without it, or with another beside it, the page breaks.
// So its entry is edited, and created when it is missing, and nothing else.
describe('the entry of a singleton', () => {
	const SITE = 'src/content/site/site.json'
	const LOADER = `glob({ pattern: 'site.json', base: './src/content/site' })`
	let root: string

	beforeEach(async () => {
		root = path.join(import.meta.dir, `__singleton-guard-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
		await write('src/content/blog/hello.md', '---\ntitle: Hello\n---\n')
		await write(SITE, '{ "name": "Example" }')
		await declare(LOADER)
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	async function write(file: string, content: string): Promise<void> {
		await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
		await fs.writeFile(path.join(root, file), content)
	}

	/** `site` is a singleton with this loader, `blog` an ordinary collection. */
	async function declare(loader: string | null, blogLoader = `glob({ pattern: '*.{md,json}', base: './src/content/blog' })`): Promise<void> {
		const siteLoader = loader === null ? '' : `loader: ${loader},`
		await write(
			'src/content.config.ts',
			`import { defineCmsCollection, defineCmsSingleton, n } from '@nuasite/cms'
import { file, glob } from 'astro/loaders'
const site = defineCmsSingleton({ ${siteLoader} schema: n.object({ name: n.text() }), cms: { label: 'Site settings' } })
const blog = defineCmsCollection({ loader: ${blogLoader}, schema: n.object({ title: n.text() }) })
export const collections = { site, blog }
`,
		)
	}

	const core = () => createCmsCore(createNodeFs(root))
	const files = async (directory = 'src/content/site') => (await fs.readdir(path.join(root, directory))).sort()
	const create = (slug: string, collection = 'site') =>
		core().createEntry({ collection, slug, frontmatter: { name: 'Other', title: 'Other' }, fileExtension: 'json' })

	test('is not deleted or renamed, and no second one is created', async () => {
		const removed = await core().deleteEntry('site', 'site')
		expect(removed).toEqual({
			success: false,
			error: '"Site settings" is a single entry that the site depends on, so it cannot be deleted. You can edit it instead.',
		})
		expect((await core().renameEntry('site', 'site', 'other')).error).toContain('cannot be renamed')
		expect(await create('site-copy')).toEqual({
			success: false,
			error: `"Site settings" can have only one entry, and it already has one: ${SITE}`,
		})
		expect((await create('site')).error).toContain('can have only one entry')
		expect(await files()).toEqual(['site.json'])
	})

	test('a second one is refused before its fields are asked for', async () => {
		const result = await core().createEntry({ collection: 'site', slug: 'copy', frontmatter: {}, fileExtension: 'json' })
		expect(result.error).toContain('can have only one entry')
	})

	test('is refused through a commit as well, and nothing is committed', async () => {
		const committed: number[] = []
		const staged = createCmsCore(createNodeFs(root), {
			commit: async changeset => {
				committed.push(changeset.changes.length)
			},
		})
		expect((await staged.deleteEntry('site', 'site')).success).toBe(false)
		expect(committed.every(count => count === 0)).toBe(true)
	})

	test('is created when it is missing, also with no folder yet, and is then the only one', async () => {
		await fs.rm(path.join(root, 'src/content/site'), { recursive: true })
		expect(await create('site')).toMatchObject({ success: true, sourcePath: SITE })
		expect((await create('second')).success).toBe(false)
		expect(await files()).toEqual(['site.json'])
	})

	test('is edited, and a rename to the name it has changes nothing', async () => {
		expect((await core().updateEntry({ collection: 'site', slug: 'site', frontmatter: { name: 'New' } })).success).toBe(true)
		expect((await core().renameEntry('site', 'site', 'site')).success).toBe(true)
	})

	test.each([
		['a pattern with a wildcard', `glob({ pattern: '*.json', base: './src/content/site' })`],
		['a list of patterns', `glob({ pattern: ['*.json', '!draft.json'], base: './src/content/site' })`],
		['a pattern that is not run here', `glob({ pattern: '[s]ite.json', base: './src/content/site' })`],
		['no base', `glob({ pattern: 'src/content/site/site.json' })`],
		['a file loader', `file('./src/content/site/site.json')`],
		['no loader', null],
	])('is kept with %s, and created when missing', async (_, loader) => {
		await declare(loader)
		expect((await core().deleteEntry('site', 'site')).success).toBe(false)
		expect((await core().renameEntry('site', 'site', 'other')).success).toBe(false)
		expect((await create('second')).success).toBe(false)
		expect(await files()).toEqual(['site.json'])
		await fs.rm(path.join(root, SITE))
		expect((await create('site')).success).toBe(true)
	})

	test('is kept under another name for the same file', async () => {
		// The dev API takes the folder for the collection: here `pages`, which nothing declares.
		await declare(`glob({ pattern: 'home.json', base: './src/content/pages' })`)
		await write('src/content/pages/home.json', '{ "name": "Home" }')
		await write('src/content/pages/about.json', '{ "name": "About" }')
		expect((await core().deleteEntry('pages', 'home')).success).toBe(false)
		expect((await core().renameEntry('pages', 'home', 'start')).success).toBe(false)
		expect((await core().deleteEntry('blog', '../pages/home')).success).toBe(false)
		// Its neighbour in the folder is not the singleton's.
		expect((await core().renameEntry('pages', 'about', 'team')).success).toBe(true)
		expect((await core().deleteEntry('pages', 'team')).success).toBe(true)
		expect(await files('src/content/pages')).toEqual(['home.json'])
	})

	test('another collection on the same base adds no second one, by a create or a rename', async () => {
		await declare(
			`glob({ pattern: 'site*.json', base: './src/content/site' })`,
			`glob({ pattern: 'post-*.json', base: './src/content/site' })`,
		)
		await write('src/content/site/post-1.json', '{ "title": "One" }')
		expect((await create('site-2', 'blog')).error).toContain('can have only one entry')
		expect((await core().renameEntry('blog', 'post-1', 'site-2')).error).toContain('can have only one entry')
		expect((await create('post-2', 'blog')).success).toBe(true)
		expect(await files()).toEqual(['post-1.json', 'post-2.json', 'site.json'])
	})

	const ANY = `glob({ pattern: '*.json', base: './src/content/site' })`

	test('one that ended up with several entries is brought back to one, and keeps that one', async () => {
		await declare(ANY)
		await write('src/content/site/a.json', '{ "name": "A" }')
		await write('src/content/site/b.json', '{ "name": "B" }')
		expect((await create('c')).success).toBe(false)
		expect((await core().deleteEntry('site', 'site')).success).toBe(true)
		expect((await core().deleteEntry('site', 'a')).success).toBe(true)
		expect((await core().deleteEntry('site', 'b')).error).toContain('cannot be deleted')
		// On a case-insensitive disk this is the same file.
		expect((await core().deleteEntry('site', 'B')).success).toBe(false)
		expect(await files()).toEqual(['b.json'])
	})

	test('a private file beside it is no entry that could take its place', async () => {
		await declare(ANY)
		await write('src/content/site/_draft.json', '{ "name": "Draft" }')
		expect((await core().deleteEntry('site', 'site')).success).toBe(false)
		expect((await core().deleteEntry('site', '_draft')).success).toBe(true)
		expect(await files()).toEqual(['site.json'])
	})

	describe.each([['directly', false], ['through a commit', true]])('two mutations at once, written %s', (_, staged) => {
		const shared = () => {
			const disk = createNodeFs(root)
			if (!staged) return createCmsCore(disk)
			return createCmsCore(disk, {
				commit: async ({ changes }) => {
					await Bun.sleep(20)
					for (const change of changes) {
						if (change.kind === 'write') await disk.writeBytes(change.path, change.content)
						else await disk.remove(change.path)
					}
				},
			})
		}

		test('create one entry', async () => {
			await declare(ANY)
			await fs.rm(path.join(root, SITE))
			const one = shared()
			const results = await Promise.all(
				['a', 'b', 'c'].map(slug => one.createEntry({ collection: 'site', slug, frontmatter: { name: slug }, fileExtension: 'json' })),
			)
			expect(results.filter(result => result.success)).toHaveLength(1)
			expect(await files()).toHaveLength(1)
		})

		test('delete all but one', async () => {
			await declare(ANY)
			await write('src/content/site/a.json', '{ "name": "A" }')
			const one = shared()
			const results = await Promise.all(['site', 'a'].map(slug => one.deleteEntry('site', slug)))
			expect(results.filter(result => result.success)).toHaveLength(1)
			expect(await files()).toHaveLength(1)
		})
	})

	test('a commit that fails does not keep the next mutation waiting', async () => {
		await fs.rm(path.join(root, SITE))
		let commits = 0
		const one = createCmsCore(createNodeFs(root), {
			commit: async () => {
				if (++commits === 1) throw new Error('conflict')
			},
		})
		const add = () => one.createEntry({ collection: 'site', slug: 'site', frontmatter: { name: 'A' }, fileExtension: 'json' })
		await expect(add()).rejects.toThrow('conflict')
		expect((await add()).success).toBe(true)
	})

	test('is kept when its schema is imported and its loader takes a list of patterns', async () => {
		await write(
			'src/content.config.ts',
			`import { defineCmsSingleton } from '@nuasite/cms'
import { glob } from 'astro/loaders'
import { siteSchema } from './schemas'
const site = defineCmsSingleton({ loader: glob({ pattern: ['site.json', '!old.json'], base: './src/content/site' }), schema: siteSchema })
export const collections = { site }
`,
		)
		expect((await core().deleteEntry('site', 'site')).success).toBe(false)
		expect((await core().renameEntry('site', 'site', 'other')).success).toBe(false)
		expect(await files()).toEqual(['site.json'])
	})

	test('does not move away with the folder of another entry', async () => {
		await declare(
			`glob({ pattern: 'home/settings.json', base: './src/content/posts' })`,
			`glob({ pattern: '*/index.md', base: './src/content/posts' })`,
		)
		await write('src/content/posts/home/index.md', '---\ntitle: Home\n---\n')
		await write('src/content/posts/home/settings.json', '{ "name": "Home" }')
		await write('src/content/posts/other/index.md', '---\ntitle: Other\n---\n')
		expect((await core().renameEntry('posts', 'home', 'start')).error).toContain('cannot be renamed')
		expect((await core().renameEntry('posts', 'other', 'another')).success).toBe(true)
		expect(await files('src/content/posts')).toEqual(['another', 'home'])
	})

	test('an entry whose name only ends like the one of a singleton is not its entry', async () => {
		await declare(`glob({ pattern: '**/site.json', base: './src/content' })`)
		await write('src/content/blog/website.json', '{ "title": "Website" }')
		expect((await core().renameEntry('blog', 'website', 'webpage')).success).toBe(true)
		expect((await core().deleteEntry('blog', 'webpage')).success).toBe(true)
		expect((await core().deleteEntry('site', 'site')).success).toBe(false)
	})

	test('an ordinary collection with one entry is not a singleton', async () => {
		expect((await core().renameEntry('blog', 'hello', 'bye')).success).toBe(true)
		expect((await create('second', 'blog')).success).toBe(true)
		expect((await core().deleteEntry('blog', 'bye')).success).toBe(true)
	})
})
