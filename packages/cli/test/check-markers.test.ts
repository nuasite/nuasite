import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { checkCode } from '../src/check-code'

const astroConfig = (editing: string) =>
	`import { defineConfig } from '@nuasite/nua/config'\nexport default defineConfig({ nua: { cms: { cmsConfig: { editing: '${editing}' } } } })\n`

const CONTENT_CONFIG = `
import { defineCollection, z } from 'astro:content'
import { file, glob } from 'astro/loaders'

const shared = { draft: z.boolean() }

export const collections = {
	site: defineCollection({
		loader: glob({ pattern: '*.json', base: './src/content/site' }),
		schema: z.object({ name: z.string(), tagline: z.string(), links: z.array(z.object({ label: z.string() })) }),
	}),
	posts: defineCollection({ schema: z.object({ title: z.string() }) }),
	notes: defineCollection({ schema: z.object({ ...shared, body: z.string() }) }),
	blog: defineCollection({
		loader: glob({ pattern: '**/*.md', base: './src/content/blog' }),
		schema: z.object({ title: z.string(), features: z.array(z.object({ heading: z.string() })) }),
	}),
	authors: defineCollection({ loader: file('src/data/authors.json'), schema: z.object({ name: z.string() }).strict() }),
}
`

const GOOD_PAGE = `---
import { getCollection, getEntry } from 'astro:content'
import { editable, fieldsOf } from '@nuasite/cms/fields'
import { Text } from '@nuasite/components'

const site = await getEntry('site', 'site')
const f = fieldsOf(site!)
const posts = await getCollection('posts')
---
<html>
	<head><title>{site.data.name}</title></head>
	<body>
		<h1 {...editable(f.name)}>{f.name.value}</h1>
		<Text field={f.tagline} />
		<a {...editable(f.links.items[0].label)}>{f.links.items[0].label.value}</a>
		<p data-nua-field="site/site#tagline">{site!.data.tagline}</p>
		<ul>
			{posts.map(post => <li>{post.data.title}</li>)}
		</ul>
		<p>{f.tagline.value}</p>
	</body>
</html>
`

const BAD_PAGE = `---
import { getEntry } from 'astro:content'
import { editable, fieldsOf } from '@nuasite/cms/fields'

const site = await getEntry('site', 'site')
const f = fieldsOf(site!)
const note = await getEntry('notes', 'one')
const n = fieldsOf(note!)
---
<h1 {...editable(f.subtitle)}>{f.subtitle.value}</h1>
<p data-nua-field="sites/site#name">Name</p>
<p data-nua-field="site/other#name">Name</p>
<p {...editable(n.whatever)}>{n.whatever.value}</p>
`

describe('field markers in nua check', () => {
	let workspace: string

	async function write(root: string, files: Record<string, string>): Promise<void> {
		for (const [relative, contents] of Object.entries(files)) {
			await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true })
			await fs.writeFile(path.join(root, relative), contents)
		}
	}

	async function site(name: string, editing: string, pages: Record<string, string>): Promise<string> {
		const root = path.join(workspace, name)
		await write(root, {
			'astro.config.mjs': astroConfig(editing),
			'src/content.config.ts': CONTENT_CONFIG,
			'src/content/site/site.json': JSON.stringify({ name: 'Site', tagline: 'Hi', links: [{ label: 'Home' }] }),
			'src/content/posts/hello.md': '---\ntitle: Hello\n---\n',
			'src/content/notes/one.md': '---\ndraft: false\nbody: x\n---\n',
			'src/content/blog/2024/hello.md': '---\ntitle: Hello\nfeatures:\n  - heading: One\n---\n',
			'src/data/authors.json': JSON.stringify([{ id: 'jana', name: 'Jana' }]),
			...pages,
		})
		return root
	}

	async function markerFindings(root: string) {
		const { findings } = await checkCode(root)
		return findings.filter(finding => finding.code.startsWith('markers/')).map(({ severity, code, file, line, field }) => ({
			severity,
			code,
			file,
			line,
			...(field === undefined ? {} : { field }),
		}))
	}

	beforeAll(async () => {
		// Under the git-ignored `temp`, and a dot keeps a crashed run's leftovers out of tsc's include (see live-schema.test.ts).
		workspace = path.join(import.meta.dir, 'temp', `.markers-${Date.now()}-${Math.random().toString(36).slice(2)}`)
	})

	afterAll(async () => {
		await fs.rm(workspace, { recursive: true, force: true })
	})

	test('in mixed mode, entry values shown without a marker are warnings; marked ones, and the title, are not', async () => {
		const root = await site('mixed', 'mixed', { 'src/pages/index.astro': GOOD_PAGE })
		const page = path.join('src', 'pages', 'index.astro')
		expect(await markerFindings(root)).toEqual([
			{ severity: 'warning', code: 'markers/unmarked-text', file: page, line: 18 },
			{ severity: 'warning', code: 'markers/unmarked-text', file: page, line: 20 },
		])
	})

	test('the warning names the value and proposes the marker', async () => {
		const root = await site('mixed-message', 'mixed', { 'src/pages/index.astro': GOOD_PAGE })
		const [first] = (await checkCode(root)).findings.filter(finding => finding.code === 'markers/unmarked-text')
		expect(first?.message).toContain('{post.data.title} shows a value of "posts"')
		expect(first?.hint).toContain('{...editable(f.title)}')
	})

	test.each(['auto', 'explicit'])('in %s mode unmarked values are not reported', async editing => {
		const root = await site(`unmarked-${editing}`, editing, { 'src/pages/index.astro': GOOD_PAGE })
		expect(await markerFindings(root)).toEqual([])
	})

	test('an address naming an undeclared collection, a missing entry or an undeclared field is an error', async () => {
		const root = await site('bad', 'explicit', { 'src/pages/bad.astro': BAD_PAGE })
		const page = path.join('src', 'pages', 'bad.astro')
		expect(await markerFindings(root)).toEqual([
			{ severity: 'error', code: 'markers/bad-field', file: page, line: 10, field: 'subtitle' },
			{ severity: 'error', code: 'markers/bad-field', file: page, line: 11 },
			{ severity: 'error', code: 'markers/bad-field', file: page, line: 12 },
		])
	})

	test('a bad address is reported in auto mode too, and its message names what is missing', async () => {
		const root = await site('bad-auto', 'auto', { 'src/pages/bad.astro': BAD_PAGE })
		const messages = (await checkCode(root)).findings.filter(finding => finding.code === 'markers/bad-field').map(finding => finding.message)
		expect(messages).toEqual([
			'editable(f.subtitle) reads "subtitle", which is not a field of "site", so saving it fails.',
			'data-nua-field="sites/site#name" names collection "sites", which the content config does not declare, so saving it fails.',
			'data-nua-field="site/other#name" names entry "other", which "site" does not hold, so saving it fails.',
		])
	})

	test('a tree passed in from elsewhere is not judged', async () => {
		const root = await site('props', 'mixed', {
			'src/components/Title.astro': `---
import { editable } from '@nuasite/cms/fields'
const { f, post } = Astro.props
---
<h1 {...editable(f.nothing)}>{post.data.title}</h1>
`,
		})
		expect(await markerFindings(root)).toEqual([])
	})

	test('a let binding is not traced, since it may be reassigned', async () => {
		const root = await site('let', 'mixed', {
			'src/pages/index.astro': `---
import { getEntry } from 'astro:content'
import { editable, fieldsOf } from '@nuasite/cms/fields'
let f = fieldsOf((await getEntry('site', 'site'))!)
---
<h1 {...editable(f.subtitle)}>{f.subtitle.value}</h1>
`,
		})
		expect(await markerFindings(root)).toEqual([])
	})

	test('an entry in a subfolder is named by its path below the base, as the dev API names it', async () => {
		const root = await site('nested', 'explicit', {
			'src/pages/post.astro': `---
import { getEntry } from 'astro:content'
import { editable, fieldsOf } from '@nuasite/cms/fields'
const post = await getEntry('blog', '2024/hello')
const f = fieldsOf(post!)
const gone = fieldsOf((await getEntry('blog', '2024/gone'))!)
---
<h1 {...editable(f.title)}>{f.title.value}</h1>
<h2 {...editable(gone.title)}>{gone.title.value}</h2>
`,
		})
		expect(await markerFindings(root)).toEqual([
			{ severity: 'error', code: 'markers/bad-field', file: path.join('src', 'pages', 'post.astro'), line: 9 },
		])
	})

	test('a collection the reader cannot unwrap is still declared, and its fields and ids are not judged', async () => {
		const root = await site('file-loader', 'explicit', {
			'src/pages/author.astro': `---
import { getEntry } from 'astro:content'
import { editable, fieldsOf } from '@nuasite/cms/fields'
const a = fieldsOf((await getEntry('authors', 'jana'))!)
---
<p {...editable(a.name)}>{a.name.value}</p>
<p data-nua-field="authors/jana#name">Jana</p>
`,
		})
		expect(await markerFindings(root)).toEqual([])
	})

	test('a callback parameter shadows the frontmatter name it shares', async () => {
		const root = await site('shadow', 'mixed', {
			'src/pages/post.astro': `---
import { getEntry } from 'astro:content'
import { editable, fieldsOf } from '@nuasite/cms/fields'
const f = fieldsOf((await getEntry('blog', '2024/hello'))!)
---
<ul>{f.features.items.map(f => <li {...editable(f.heading)}>{f.heading.value}</li>)}</ul>
<ol>{f.features.items.map(({ heading }) => <li>{heading.value}</li>)}</ol>
`,
		})
		expect(await markerFindings(root)).toEqual([])
	})

	test('a function of the same name that the site defines itself is not taken for Astro or nuasite one', async () => {
		const root = await site('own-helpers', 'mixed', {
			'src/pages/index.astro': `---
import { getEntry } from '../lib/content'
import { editable, fieldsOf } from '../lib/fields'
const f = fieldsOf(await getEntry('site', 'site'))
const site = await getEntry('site', 'site')
---
<h1 {...editable(f.subtitle)}>{site.data.name}</h1>
`,
		})
		expect(await markerFindings(root)).toEqual([])
	})

	test('only the files given are read', async () => {
		const root = await site('only', 'explicit', { 'src/pages/bad.astro': BAD_PAGE, 'src/pages/ok.astro': '<p>ok</p>\n' })
		const { findings } = await checkCode(root, { projectCode: false, only: new Set([path.join('src', 'pages', 'ok.astro')]) })
		expect(findings).toEqual([])
	})
})
