// Self-contained golden-file mutation tests for cms-core.
//
// F0.2 proved byte parity by running these operations against the legacy
// `@nuasite/cms` handlers and comparing the resulting file trees. Those handlers
// have since been deleted (F0.3 — `@nuasite/cms` now delegates its dev API to
// cms-core), so the proven byte output is committed here as golden literals.
// Each test runs cms-core against a fresh fixture copy and asserts the exact bytes
// written — keeping mutation coverage without importing deleted code.
import { createCmsCore, createNodeFs, digestBytes } from '@nuasite/cms-core'
import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE_ROOT = path.join(__dirname, 'fixtures', 'sample-project')

/** Mirror of the legacy ComponentRegistry default. */
const COMPONENT_DIRS = ['src/components']

const cleanups: string[] = []
afterEach(async () => {
	for (const dir of cleanups.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

async function freshCore(): Promise<{ core: ReturnType<typeof createCmsCore>; root: string }> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cms-core-golden-'))
	await fs.cp(FIXTURE_ROOT, root, { recursive: true })
	cleanups.push(root)
	return { core: createCmsCore(createNodeFs(root), { componentDirs: COMPONENT_DIRS }), root }
}

async function readFile(root: string, rel: string): Promise<string> {
	return fs.readFile(path.join(root, rel), 'utf-8')
}

/** The source hash of a file as the mutation left it: the digest of its bytes. */
async function fileHash(root: string, rel: string): Promise<string> {
	return digestBytes(await fs.readFile(path.join(root, rel)))
}

async function fileExists(root: string, rel: string): Promise<boolean> {
	try {
		await fs.access(path.join(root, rel))
		return true
	} catch {
		return false
	}
}

describe('cms-core mutations — committed golden output (proven byte-parity with the former @nuasite/cms handlers)', () => {
	// ---- createEntry ----
	test('createEntry (markdown) writes the golden frontmatter + body', async () => {
		const { core, root } = await freshCore()
		const res = await core.createEntry({
			collection: 'blog',
			slug: 'new-post',
			// `blog` is declared in the fixture's content config with no `.optional()` field,
			// so every one of its six keys has to be here — cms-core rejects the write otherwise.
			frontmatter: {
				title: 'New Post',
				date: '2024-06-01',
				draft: false,
				cover: './new-post.jpg',
				tags: ['alpha', 'beta'],
				author: 'jane-doe',
			},
			body: '# New Post\n\nBody here.',
		})
		expect(res).toEqual({ success: true, sourcePath: 'src/content/blog/new-post.md', sourceHash: await fileHash(root, 'src/content/blog/new-post.md') })
		expect(await readFile(root, 'src/content/blog/new-post.md')).toBe(
			"---\ntitle: New Post\ndate: '2024-06-01'\ndraft: false\ncover: ./new-post.jpg\ntags:\n  - alpha\n  - beta\nauthor: jane-doe\n---\n# New Post\n\nBody here.",
		)
	})

	test('createEntry (data/json) writes the golden JSON', async () => {
		const { core, root } = await freshCore()
		const res = await core.createEntry({
			collection: 'team',
			slug: 'carol',
			frontmatter: { name: 'Carol', role: 'Designer' },
			fileExtension: 'json',
		})
		expect(res).toEqual({ success: true, sourcePath: 'src/content/team/carol.json', sourceHash: await fileHash(root, 'src/content/team/carol.json') })
		expect(await readFile(root, 'src/content/team/carol.json')).toBe('{\n  "name": "Carol",\n  "role": "Designer"\n}\n')
	})

	// ---- updateEntry ----
	test('updateEntry (frontmatter + body) merges and writes the golden output', async () => {
		const { core, root } = await freshCore()
		const res = await core.updateEntry({
			collection: 'blog',
			slug: 'hello-world',
			frontmatter: { title: 'Hello (edited)', tags: ['intro', 'news', 'update'] },
			body: '# Hello World\n\nEdited body.',
		})
		expect(res).toEqual({
			success: true,
			sourcePath: 'src/content/blog/hello-world.md',
			sourceHash: await fileHash(root, 'src/content/blog/hello-world.md'),
		})
		expect(await readFile(root, 'src/content/blog/hello-world.md')).toBe(
			"---\ntitle: Hello (edited)\ndate: '2024-01-15'\ndraft: false\ncover: ./hello.jpg\ntags:\n  - intro\n  - news\n  - update\nauthor: jane-doe\n---\n# Hello World\n\nEdited body.",
		)
	})

	test('updateEntry (data/yaml) merges and writes the golden output', async () => {
		const { core, root } = await freshCore()
		const res = await core.updateEntry({ collection: 'settings', slug: 'site', frontmatter: { tagline: 'We ship things' } })
		expect(res).toEqual({
			success: true,
			sourcePath: 'src/content/settings/site.yaml',
			sourceHash: await fileHash(root, 'src/content/settings/site.yaml'),
		})
		expect(await readFile(root, 'src/content/settings/site.yaml')).toBe(
			'name: Acme Site\ntagline: We ship things\ncontactEmail: hello@acme.test\nsocial:\n  twitter: acme\n  github: acme-org\n',
		)
	})

	// ---- updateEntry on MDX with a component (proves internal componentDefinitions resolution) ----
	test('updateEntry (.mdx with component) injects the component import resolved internally', async () => {
		const { core, root } = await freshCore()
		const mdxRel = 'src/content/blog/with-hero.mdx'
		// Full `blog` frontmatter: this update only rewrites the body, but cms-core validates
		// the merged result, so the seeded file has to satisfy the schema's required fields.
		await fs.writeFile(
			path.join(root, mdxRel),
			"---\ntitle: With Hero\ndate: '2024-02-01'\ndraft: false\ncover: ./hero.jpg\ntags:\n  - intro\nauthor: jane-doe\n---\n# placeholder\n",
		)

		const res = await core.updateEntry({ collection: 'blog', slug: 'with-hero', body: '# Post\n\n<Hero title="Hi" />' })
		expect(res.success).toBe(true)

		const out = await readFile(root, mdxRel)
		// cms-core resolves <Hero> from src/components internally (no manifest needed).
		expect(out).toContain("import Hero from '../../components/Hero.astro'")
		expect(out).toContain('<Hero title="Hi" />')
	})

	// ---- deleteEntry ----
	test('deleteEntry removes the resolved file', async () => {
		const { core, root } = await freshCore()
		expect(await fileExists(root, 'src/content/blog/draft-post.md')).toBe(true)
		const res = await core.deleteEntry('blog', 'draft-post')
		expect(res).toEqual({ success: true, sourcePath: 'src/content/blog/draft-post.md' })
		expect(await fileExists(root, 'src/content/blog/draft-post.md')).toBe(false)
	})

	// ---- renameEntry ----
	test('renameEntry removes the old file and creates the new one with identical bytes', async () => {
		const { core, root } = await freshCore()
		const before = await readFile(root, 'src/content/blog/hello-world.md')
		const res = await core.renameEntry('blog', 'hello-world', 'hello-renamed')
		expect(res).toEqual({
			success: true,
			sourcePath: 'src/content/blog/hello-renamed.md',
			sourceHash: await fileHash(root, 'src/content/blog/hello-renamed.md'),
		})
		expect(await fileExists(root, 'src/content/blog/hello-world.md')).toBe(false)
		expect(await readFile(root, 'src/content/blog/hello-renamed.md')).toBe(before)
	})

	// ---- addArrayItem / removeArrayItem (entry frontmatter) ----
	test('addArrayItem (markdown frontmatter) appends and writes the golden output', async () => {
		const { core, root } = await freshCore()
		const res = await core.addArrayItem({ collection: 'blog', slug: 'hello-world', field: 'tags', value: 'release' })
		expect(res).toEqual({
			success: true,
			sourcePath: 'src/content/blog/hello-world.md',
			sourceHash: await fileHash(root, 'src/content/blog/hello-world.md'),
		})
		expect(await readFile(root, 'src/content/blog/hello-world.md')).toBe(
			"---\ntitle: Hello World\ndate: '2024-01-15'\ndraft: false\ncover: ./hello.jpg\ntags:\n  - intro\n  - news\n  - release\nauthor: jane-doe\n---\n# Hello World\n\nThis is the first post.\n",
		)
	})

	test('addArrayItem at an explicit index inserts and writes the golden output', async () => {
		const { core, root } = await freshCore()
		await core.addArrayItem({ collection: 'blog', slug: 'hello-world', field: 'tags', value: 'middle', index: 1 })
		expect(await readFile(root, 'src/content/blog/hello-world.md')).toBe(
			"---\ntitle: Hello World\ndate: '2024-01-15'\ndraft: false\ncover: ./hello.jpg\ntags:\n  - intro\n  - middle\n  - news\nauthor: jane-doe\n---\n# Hello World\n\nThis is the first post.\n",
		)
	})

	test('removeArrayItem (markdown frontmatter) removes and writes the golden output', async () => {
		const { core, root } = await freshCore()
		await core.removeArrayItem({ collection: 'blog', slug: 'hello-world', field: 'tags', index: 0 })
		expect(await readFile(root, 'src/content/blog/hello-world.md')).toBe(
			"---\ntitle: Hello World\ndate: '2024-01-15'\ndraft: false\ncover: ./hello.jpg\ntags:\n  - news\nauthor: jane-doe\n---\n# Hello World\n\nThis is the first post.\n",
		)
	})

	test('addArrayItem (data/json frontmatter) appends and writes the golden output', async () => {
		const { core, root } = await freshCore()
		await core.addArrayItem({
			collection: 'team',
			slug: 'alice',
			field: 'links',
			value: { label: 'Blog', url: 'https://alice.example' },
		})
		expect(await readFile(root, 'src/content/team/alice.json')).toBe(
			'{\n  "name": "Alice",\n  "role": "Engineer",\n  "links": [\n    {\n      "label": "GitHub",\n      "url": "https://github.com/alice"\n    },\n    {\n      "label": "Twitter",\n      "url": "https://twitter.com/alice"\n    },\n    {\n      "label": "Blog",\n      "url": "https://alice.example"\n    }\n  ]\n}\n',
		)
	})

	// ---- createPage ----
	test('createPage writes the golden Astro page (default layout)', async () => {
		const { core, root } = await freshCore()
		const res = await core.createPage({ title: 'Contact', slug: 'contact' })
		expect(res).toEqual({ success: true, filePath: 'src/pages/contact.astro', slug: 'contact', url: '/contact' })
		expect(await readFile(root, 'src/pages/contact.astro')).toBe(
			'---\nimport Base from \'../layouts/Base.astro\'\n---\n\n<Base title="Contact" description="">\n\t<main>\n\t\t<h1>Contact</h1>\n\t</main>\n</Base>\n',
		)
	})

	test('createPage with explicit layout writes the golden Astro page', async () => {
		const { core, root } = await freshCore()
		const res = await core.createPage({ title: 'Services', slug: 'services', layoutPath: 'src/layouts/Base.astro' })
		expect(res).toEqual({ success: true, filePath: 'src/pages/services.astro', slug: 'services', url: '/services' })
		expect(await readFile(root, 'src/pages/services.astro')).toBe(
			'---\nimport Base from \'../layouts/Base.astro\'\n---\n\n<Base title="Services" description="">\n\t<main>\n\t\t<h1>Services</h1>\n\t</main>\n</Base>\n',
		)
	})

	// The fixture has a layout, so only an explicit null leaves it out.
	test('createPage with layoutPath null writes a page with no layout', async () => {
		const { core, root } = await freshCore()
		const res = await core.createPage({ title: 'Plain', slug: 'plain', layoutPath: null })
		expect(res).toEqual({ success: true, filePath: 'src/pages/plain.astro', slug: 'plain', url: '/plain' })
		const content = await readFile(root, 'src/pages/plain.astro')
		expect(content).not.toContain('import')
		expect(content).toContain('<title>Plain</title>')
	})

	// ---- duplicatePage ----
	test('duplicatePage copies the source page and rewrites the title (golden output)', async () => {
		const { core, root } = await freshCore()
		const res = await core.duplicatePage({ sourcePagePath: '/about', slug: 'about-copy', title: 'About Copy' })
		expect(res).toEqual({ success: true, filePath: 'src/pages/about-copy.astro', slug: 'about-copy', url: '/about-copy' })
		expect(await readFile(root, 'src/pages/about-copy.astro')).toBe(
			'---\nimport Base from \'../layouts/Base.astro\'\n---\n\n<Base title="About Copy" description="Learn more about us">\n\t<main>\n\t\t<h1>About Copy</h1>\n\t\t<p>We build things.</p>\n\t</main>\n</Base>\n',
		)
	})

	// A title is text: a `{` in the heading would open an expression, a `"` would end the prop.
	test('createPage writes a title with template syntax as text', async () => {
		const { core, root } = await freshCore()
		await core.createPage({ title: 'Hello {world} <b> "q"', slug: 'hello' })
		expect(await readFile(root, 'src/pages/hello.astro')).toBe(
			'---\nimport Base from \'../layouts/Base.astro\'\n---\n\n<Base title={"Hello {world} <b> \\"q\\""} description="">\n\t<main>\n\t\t<h1>Hello &#123;world&#125; &lt;b&gt; &quot;q&quot;</h1>\n\t</main>\n</Base>\n',
		)
	})

	test('duplicatePage writes a title with template syntax as text', async () => {
		const { core, root } = await freshCore()
		await core.duplicatePage({ sourcePagePath: '/about', slug: 'about-copy', title: "Hello {world} $& it's" })
		expect(await readFile(root, 'src/pages/about-copy.astro')).toBe(
			'---\nimport Base from \'../layouts/Base.astro\'\n---\n\n<Base title="Hello {world} $& it\'s" description="Learn more about us">\n\t<main>\n\t\t<h1>Hello &#123;world&#125; $&amp; it&#39;s</h1>\n\t\t<p>We build things.</p>\n\t</main>\n</Base>\n',
		)
	})

	test('duplicatePage rewrites a title prop written as an expression', async () => {
		const { core, root } = await freshCore()
		await core.createPage({ title: 'Say "hi"', slug: 'say-hi' })
		await core.duplicatePage({ sourcePagePath: '/say-hi', slug: 'copy', title: 'Copy' })
		expect(await readFile(root, 'src/pages/copy.astro')).toBe(
			'---\nimport Base from \'../layouts/Base.astro\'\n---\n\n<Base title="Copy" description="">\n\t<main>\n\t\t<h1>Copy</h1>\n\t</main>\n</Base>\n',
		)
	})

	// ---- nested pages: relative imports follow the page's folder ----
	test('createPage under a nested slug imports the layout from its own folder', async () => {
		const { core, root } = await freshCore()
		const res = await core.createPage({ title: 'News', slug: 'blog/news' })
		expect(res).toEqual({ success: true, filePath: 'src/pages/blog/news.astro', slug: 'blog/news', url: '/blog/news' })
		expect(await readFile(root, 'src/pages/blog/news.astro')).toBe(
			'---\nimport Base from \'../../layouts/Base.astro\'\n---\n\n<Base title="News" description="">\n\t<main>\n\t\t<h1>News</h1>\n\t</main>\n</Base>\n',
		)

		await core.createPage({ title: 'Deep', slug: 'docs/guides/deep', layoutPath: 'src/layouts/Base.astro' })
		expect(await readFile(root, 'src/pages/docs/guides/deep.astro')).toStartWith("---\nimport Base from '../../../layouts/Base.astro'\n---\n")
	})

	test('duplicatePage into a nested folder rebases the relative imports', async () => {
		const { core, root } = await freshCore()
		const res = await core.duplicatePage({ sourcePagePath: '/about', slug: 'blog/about-copy', title: 'About Copy' })
		expect(res).toEqual({ success: true, filePath: 'src/pages/blog/about-copy.astro', slug: 'blog/about-copy', url: '/blog/about-copy' })
		expect(await readFile(root, 'src/pages/blog/about-copy.astro')).toBe(
			'---\nimport Base from \'../../layouts/Base.astro\'\n---\n\n<Base title="About Copy" description="Learn more about us">\n\t<main>\n\t\t<h1>About Copy</h1>\n\t\t<p>We build things.</p>\n\t</main>\n</Base>\n',
		)
	})

	// Rebased: what Vite resolves against the page file. Unchanged: what the browser resolves against the page URL.
	test('duplicatePage out of a nested folder rebases what Vite resolves against the page file', async () => {
		const { core, root } = await freshCore()
		await fs.mkdir(path.join(root, 'src/pages/blog'), { recursive: true })
		const source = [
			'---',
			"import Base from '../../layouts/Base.astro'",
			'import Card from "../../components/Card.astro"',
			"import type { Props } from './types.ts'",
			"import '../../styles/global.css'",
			"const data = await import('../../data/posts.json')",
			"const posts = import.meta.glob('../../content/posts/*.md', { eager: true })",
			"const pages = import.meta.glob(['../[a-z]*.astro', '!../index.astro'])",
			"const hero = new URL('./hero.png', import.meta.url)",
			"const remote = 'https://example.com/x.js'",
			'---',
			'<Base title="Post">',
			'\t<Card />',
			'\t<img src="../../assets/a.png" />',
			'</Base>',
			'<script>',
			"\timport '../../scripts/menu.ts'",
			"\tconst notes = import.meta.glob('../../content/notes/*.md')",
			'</script>',
			'<script src="../../scripts/analytics.ts"></script>',
			"<script src='../../scripts/self.ts' />",
			'<script is:inline>',
			"\timport '../../scripts/inline.js'",
			'</script>',
			'<script type="module" src="../../scripts/module.js"></script>',
			'<style>',
			"\t@import '../../styles/base.css';",
			'\t.hero { background: url(../../assets/hero.png); }',
			'</style>',
			'<style is:inline>',
			"\t.x { background: url('../../assets/inline.png'); }",
			'</style>',
			'',
		]
		await fs.writeFile(path.join(root, 'src/pages/blog/post.astro'), source.join('\n'))

		await core.duplicatePage({ sourcePagePath: '/blog/post', slug: 'post-copy' })
		const expected = [...source]
		expected[1] = "import Base from '../layouts/Base.astro'"
		expected[2] = 'import Card from "../components/Card.astro"'
		expected[3] = "import type { Props } from './blog/types.ts'"
		expected[4] = "import '../styles/global.css'"
		expected[5] = "const data = await import('../data/posts.json')"
		expected[6] = "const posts = import.meta.glob('../content/posts/*.md', { eager: true })"
		expected[7] = "const pages = import.meta.glob(['./[a-z]*.astro', '!./index.astro'])"
		expected[8] = "const hero = new URL('./blog/hero.png', import.meta.url)"
		expected[16] = "\timport '../scripts/menu.ts'"
		expected[17] = "\tconst notes = import.meta.glob('../content/notes/*.md')"
		expected[19] = '<script src="../scripts/analytics.ts"></script>'
		expected[20] = "<script src='../scripts/self.ts' />"
		expected[26] = "\t@import '../styles/base.css';"
		expected[27] = '\t.hero { background: url(../assets/hero.png); }'
		expect(await readFile(root, 'src/pages/post-copy.astro')).toBe(expected.join('\n'))

		// Within one folder the copy is byte-identical.
		await core.duplicatePage({ sourcePagePath: '/blog/post', slug: 'blog/post-twin' })
		expect(await readFile(root, 'src/pages/blog/post-twin.astro')).toBe(await readFile(root, 'src/pages/blog/post.astro'))
	})

	// Astro serves `/blog` from `blog/index.*` or `blog.md` as well: a second file there is a route collision.
	test('createPage and duplicatePage refuse an address another page file already serves', async () => {
		const { core, root } = await freshCore()
		await fs.mkdir(path.join(root, 'src/pages/blog'), { recursive: true })
		await fs.writeFile(path.join(root, 'src/pages/blog/index.astro'), '<h1>Blog</h1>\n')
		await fs.writeFile(path.join(root, 'src/pages/news.md'), '# News\n')

		expect(await core.createPage({ title: 'Blog', slug: 'blog' })).toEqual({ success: false, error: 'Page already exists: src/pages/blog/index.astro' })
		expect(await core.duplicatePage({ sourcePagePath: '/about', slug: 'news' })).toEqual({
			success: false,
			error: 'Page already exists: src/pages/news.md',
		})
		expect(await fileExists(root, 'src/pages/blog.astro')).toBe(false)
		expect(await fileExists(root, 'src/pages/news.astro')).toBe(false)
	})

	// A page path names a page under src/pages, never a file next to it or above it.
	test('a page path with a . or .. segment, a backslash or a NUL names no page', async () => {
		const { core, root } = await freshCore()
		await fs.writeFile(path.join(root, 'notes.md'), '# Root notes\n')
		await fs.writeFile(path.join(root, 'src/notes.md'), '# Src notes\n')

		for (const pagePath of ['/../../notes', '/../notes', '/about/../../notes', '/./about', '/..\\..\\notes', '/about\0']) {
			expect(await core.deletePage({ pagePath })).toEqual({ success: false, error: `Page not found: ${pagePath}` })
			expect(await core.duplicatePage({ sourcePagePath: pagePath, slug: 'stolen' })).toEqual({
				success: false,
				error: `Source page not found: ${pagePath}`,
			})
		}
		expect(await fileExists(root, 'notes.md')).toBe(true)
		expect(await fileExists(root, 'src/notes.md')).toBe(true)
		expect(await fileExists(root, 'src/pages/about.astro')).toBe(true)
		expect(await fileExists(root, 'src/pages/stolen.astro')).toBe(false)

		// Doubled and trailing slashes still name the page.
		expect(await core.duplicatePage({ sourcePagePath: '//about/', slug: 'about-copy' })).toMatchObject({ success: true })
	})

	// ---- deletePage ----
	test('deletePage removes the resolved page file', async () => {
		const { core, root } = await freshCore()
		expect(await fileExists(root, 'src/pages/about.astro')).toBe(true)
		const res = await core.deletePage({ pagePath: '/about' })
		expect(res).toEqual({ success: true, filePath: 'src/pages/about.astro', url: '/about' })
		expect(await fileExists(root, 'src/pages/about.astro')).toBe(false)
	})

	// ---- redirects ----
	test('addRedirect appends the golden redirect line (explicit status)', async () => {
		const { core, root } = await freshCore()
		const res = await core.addRedirect({ source: '/promo', destination: '/about', statusCode: 302 })
		expect(res).toEqual({ success: true })
		expect(await readFile(root, 'src/_redirects')).toBe('# Existing redirects\n/old-home /\n/legacy /about 301\n\n/promo /about 302\n')
	})

	test('addRedirect appends the golden redirect line (default status omits the code)', async () => {
		const { core, root } = await freshCore()
		await core.addRedirect({ source: '/x', destination: '/about' })
		expect(await readFile(root, 'src/_redirects')).toBe('# Existing redirects\n/old-home /\n/legacy /about 301\n\n/x /about\n')
	})

	test('updateRedirect rewrites the rule at the given line index (golden output)', async () => {
		const { core, root } = await freshCore()
		const { rules } = await core.listRedirects()
		await core.updateRedirect({ lineIndex: rules[0]!.lineIndex, source: '/old-home', destination: '/home', statusCode: 301 })
		expect(await readFile(root, 'src/_redirects')).toBe('# Existing redirects\n/old-home /home 301\n/legacy /about 301\n')
	})

	test('deleteRedirect removes the rule at the given line index (golden output)', async () => {
		const { core, root } = await freshCore()
		const { rules } = await core.listRedirects()
		await core.deleteRedirect({ lineIndex: rules[0]!.lineIndex })
		expect(await readFile(root, 'src/_redirects')).toBe('# Existing redirects\n/legacy /about 301\n')
	})

	test('a write for a rule that moved to another line is refused and leaves the file alone', async () => {
		const { core, root } = await freshCore()
		const { lineIndex, ...expected } = (await core.listRedirects()).rules[0]!
		// Another writer drops the first rule, so its line now holds the second one.
		await core.deleteRedirect({ lineIndex, expected })
		const after = '# Existing redirects\n/legacy /about 301\n'
		expect(await readFile(root, 'src/_redirects')).toBe(after)

		const refused = { success: false, error: expect.stringContaining('has changed') }
		expect(await core.updateRedirect({ lineIndex, expected, source: '/old-home', destination: '/home' })).toEqual(refused)
		expect(await core.deleteRedirect({ lineIndex, expected })).toEqual(refused)
		expect(await readFile(root, 'src/_redirects')).toBe(after)
	})

	test('updateRedirect applies when the line still holds the expected rule', async () => {
		const { core, root } = await freshCore()
		const { lineIndex, ...expected } = (await core.listRedirects()).rules[0]!
		expect(await core.updateRedirect({ lineIndex, expected, source: '/old-home', destination: '/home', statusCode: 301 })).toEqual({ success: true })
		expect(await readFile(root, 'src/_redirects')).toBe('# Existing redirects\n/old-home /home 301\n/legacy /about 301\n')
	})

	// ---- getLayouts / listRedirects / getEntry read parity ----
	test('getLayouts returns the golden layout list', async () => {
		const core = createCmsCore(createNodeFs(FIXTURE_ROOT), { componentDirs: COMPONENT_DIRS })
		expect(await core.getLayouts()).toEqual([{ name: 'Base', path: 'src/layouts/Base.astro' }])
	})

	test('listRedirects returns the golden parsed rules', async () => {
		const core = createCmsCore(createNodeFs(FIXTURE_ROOT), { componentDirs: COMPONENT_DIRS })
		expect(await core.listRedirects()).toEqual({
			rules: [
				{ source: '/old-home', destination: '/', statusCode: 307, lineIndex: 1 },
				{ source: '/legacy', destination: '/about', statusCode: 301, lineIndex: 2 },
			],
		})
	})

	test('getEntry returns the golden parsed frontmatter + body', async () => {
		const core = createCmsCore(createNodeFs(FIXTURE_ROOT), { componentDirs: COMPONENT_DIRS })
		const entry = await core.getEntry('blog', 'hello-world')
		expect(entry?.content).toBe('# Hello World\n\nThis is the first post.\n')
		expect(entry?.frontmatter).toEqual({
			title: 'Hello World',
			date: '2024-01-15',
			draft: false,
			cover: './hello.jpg',
			tags: ['intro', 'news'],
			author: 'jane-doe',
		})
		expect(entry?.sourcePath).toBe('src/content/blog/hello-world.md')
	})
})
