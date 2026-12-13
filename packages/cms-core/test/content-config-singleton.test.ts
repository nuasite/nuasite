import { checkContent, collectionScanReport, createCmsCore, createNodeFs, parseConfigSource, scanCollections } from '@nuasite/cms-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'

// A singleton is a collection of one file: site settings, a footer, the copy of one page.
// `defineCmsSingleton` declares it; `cms: { singleton: true }` is the same thing spelled
// as a key, for a config that already uses `defineCmsCollection`.
describe('parseConfigSource — singletons', () => {
	const IMPORTS = `import { defineCmsCollection, defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
`
	const LOADER = `loader: glob({ pattern: 'site.json', base: './src/content/site' })`

	test('a collection declared with defineCmsSingleton is a singleton', () => {
		const parsed = parseConfigSource(`${IMPORTS}
const site = defineCmsSingleton({ ${LOADER}, schema: n.object({ name: n.text() }) })
export const collections = { site }
`).get('site')
		expect(parsed?.singleton).toBe(true)
		expect(parsed?.loaderPattern).toBe('site.json')
		expect(parsed?.fields.map(f => f.name)).toEqual(['name'])
	})

	test('the inline form of the collections export is read too', () => {
		const parsed = parseConfigSource(`${IMPORTS}
export const collections = { site: defineCmsSingleton({ ${LOADER}, schema: n.object({ name: n.text() }) }) }
`).get('site')
		expect(parsed?.singleton).toBe(true)
	})

	test('its cms block is read as for any collection', () => {
		const parsed = parseConfigSource(`${IMPORTS}
const site = defineCmsSingleton({ ${LOADER}, schema: n.object({ name: n.text() }), cms: { label: 'Site settings', group: 'Settings', display: 'tabs' } })
export const collections = { site }
`).get('site')
		expect(parsed?.singleton).toBe(true)
		expect(parsed?.label).toBe('Site settings')
		expect(parsed?.group).toBe('Settings')
		expect(parsed?.layout).toEqual({ display: 'tabs' })
	})

	test('cms: { singleton: true } on defineCmsCollection is the same; false or a non-literal is not', () => {
		const singleton = (value: string) =>
			parseConfigSource(`${IMPORTS}
const site = defineCmsCollection({ ${LOADER}, schema: n.object({ name: n.text() }), cms: { singleton: ${value} } })
export const collections = { site }
`).get('site')?.singleton
		expect(singleton('true')).toBe(true)
		expect(singleton('false')).toBeUndefined()
		expect(singleton(`'yes'`)).toBeUndefined()
		expect(singleton('isSingleton')).toBeUndefined()
	})

	test('a collection declared any other way is not a singleton', () => {
		const parsed = parseConfigSource(`${IMPORTS}
const blog = defineCmsCollection({ loader: glob({ pattern: '*.md', base: './src/content/blog' }), schema: n.object({ title: n.text() }), cms: { label: 'Blog' } })
export const collections = { blog }
`).get('blog')
		expect(parsed).toBeDefined()
		expect(parsed && 'singleton' in parsed).toBe(false)
	})
})

describe('scanCollections and checkContent — singletons', () => {
	let root: string

	beforeEach(async () => {
		root = path.join(import.meta.dir, `__singleton-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
		await fs.mkdir(root, { recursive: true })
	})

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true })
	})

	async function write(files: Record<string, string>): Promise<void> {
		for (const [relative, content] of Object.entries(files)) {
			const target = path.join(root, relative)
			await fs.mkdir(path.dirname(target), { recursive: true })
			await fs.writeFile(target, content)
		}
	}

	function config(pattern: string): string {
		return `import { defineCmsCollection, defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
const site = defineCmsSingleton({
	loader: glob({ pattern: '${pattern}', base: './src/content/site' }),
	schema: n.object({ name: n.text(), links: n.array(n.object({ label: n.text(), href: n.url() })) }),
})
const blog = defineCmsCollection({
	loader: glob({ pattern: '*.md', base: './src/content/blog' }),
	schema: n.object({ title: n.text() }),
})
export const collections = { site, blog }
`
	}

	test('the scan flags the singleton and lists its one entry with its data', async () => {
		await write({
			'src/content.config.ts': config('site.json'),
			'src/content/site/site.json': JSON.stringify({ name: 'Example', links: [{ label: 'Home', href: '/' }] }),
			'src/content/blog/hello.md': '---\ntitle: Hello\n---\n',
		})

		const collections = await scanCollections(createNodeFs(root))

		expect(collections['site']?.singleton).toBe(true)
		expect(collections['site']?.type).toBe('data')
		expect(collections['site']?.entries?.map(e => e.slug)).toEqual(['site'])
		expect(collections['site']?.entries?.[0]?.data).toEqual({ name: 'Example', links: [{ label: 'Home', href: '/' }] })
		expect(collections['blog'] && 'singleton' in collections['blog']).toBe(false)
		// Nothing the scan could not follow: defineCmsSingleton hands its loader on like defineCmsCollection.
		expect(collectionScanReport(collections)).toBeUndefined()
	})

	test('a YAML singleton outside src/ is scanned, written and checked like a JSON one', async () => {
		await write({
			'src/content.config.ts': `import { defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
const home = defineCmsSingleton({
	loader: glob({ pattern: 'home.yaml', base: './content/pages' }),
	schema: n.object({ title: n.text(), features: n.array(n.object({ label: n.text() })) }),
})
const site = defineCmsSingleton({
	loader: glob({ pattern: 'site.yaml', base: './content' }),
	schema: n.object({ name: n.text() }),
})
export const collections = { home, site }
`,
			'content/pages/home.yaml': 'title: Welcome\nfeatures:\n  - label: Fast\n',
			'content/pages/about.yaml': 'title: About\nfeatures: []\n',
			'content/site.yaml': 'name: Example\n',
		})
		const nodeFs = createNodeFs(root)

		const collections = await scanCollections(nodeFs)
		expect(collections['home']?.singleton).toBe(true)
		expect(collections['home']?.fileExtension).toBe('yaml')
		expect(collections['home']?.entries?.map(e => e.slug)).toEqual(['home'])
		expect(collections['home']?.entries?.[0]?.data).toEqual({ title: 'Welcome', features: [{ label: 'Fast' }] })
		// The pattern names one file: a sibling page in the same folder is not part of the singleton,
		// and `content/pages/*` under the site singleton's base is not either.
		expect(collections['site']?.entries?.map(e => e.slug)).toEqual(['site'])

		const core = createCmsCore(nodeFs)
		expect((await core.updateEntry({ collection: 'home', slug: 'home', frontmatter: { title: 'Hello' } })).success).toBe(true)
		expect((await core.addArrayItem({ collection: 'home', slug: 'home', field: 'features', value: { label: 'Safe' } })).success).toBe(true)
		expect(await fs.readFile(path.join(root, 'content/pages/home.yaml'), 'utf8')).toBe('title: Hello\nfeatures:\n  - label: Fast\n  - label: Safe\n')

		expect((await checkContent(nodeFs)).findings).toEqual([])
	})

	test('a singleton with its one file passes the check', async () => {
		await write({
			'src/content.config.ts': config('site.json'),
			'src/content/site/site.json': JSON.stringify({ name: 'Example', links: [] }),
			'src/content/blog/hello.md': '---\ntitle: Hello\n---\n',
		})

		const report = await checkContent(createNodeFs(root))
		expect(report.findings).toEqual([])
	})

	test('a singleton whose loader matches more than one file is a warning', async () => {
		await write({
			'src/content.config.ts': config('*.json'),
			'src/content/site/site.json': JSON.stringify({ name: 'Example', links: [] }),
			'src/content/site/old.json': JSON.stringify({ name: 'Old', links: [] }),
			'src/content/blog/hello.md': '---\ntitle: Hello\n---\n',
		})

		const report = await checkContent(createNodeFs(root))
		expect(report.findings.map(f => [f.severity, f.code, f.file, f.field])).toEqual([
			['warning', 'config/singleton-entries', 'src/content.config.ts', 'site'],
		])
		expect(report.findings[0]?.message).toContain('matched 2 entries')
	})
})
