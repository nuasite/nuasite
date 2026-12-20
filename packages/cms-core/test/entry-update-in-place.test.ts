import { createCmsCore, createNodeFs } from '@nuasite/cms-core'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'

// ---------------------------------------------------------------------------
// A save changes only what it changed. An update hands the merged record to the writer; the file
// must still keep the comments, quoting, line layout and indentation of everything the save left
// alone, or every edit shows up as a diff of lines nobody touched.
// ---------------------------------------------------------------------------

let root: string

beforeEach(async () => {
	root = path.join(import.meta.dir, `__update-in-place-${Date.now()}-${Math.random().toString(36).slice(2)}__`)
})

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true })
})

async function write(file: string, content: string): Promise<void> {
	await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
	await fs.writeFile(path.join(root, file), content)
}

const read = (file: string) => fs.readFile(path.join(root, file), 'utf8')

const HOME = `# The copy of the home page
hero:
  title: Bread worth getting up for # shown in the browser tab too
  lead: Sourdough, rye and pastries, baked in small batches on Harbor Street. Order by noon and pick up the next morning.
  image: "/images/loaf.svg"
hours:
  - days: Monday to Friday
    time: 7:00 to 18:00
  - days: Sunday
    time: Closed
`

describe('updateEntry keeps what it did not change', () => {
	test('YAML: one nested value changes, comments, quoting and long lines stay', async () => {
		await write('src/content/pages/home.yaml', HOME)
		const core = createCmsCore(createNodeFs(root))
		const entry = await core.getEntry('pages', 'home')
		const hero = { ...(entry?.frontmatter.hero as Record<string, unknown>), title: 'Bread worth waking up for' }

		const result = await core.updateEntry({ collection: 'pages', slug: 'home', frontmatter: { hero } })

		expect(result.success).toBe(true)
		expect(await read('src/content/pages/home.yaml')).toBe(HOME.replace('Bread worth getting up for', 'Bread worth waking up for'))
	})

	test('YAML: one item of a list changes, the other items stay as written', async () => {
		await write('src/content/pages/home.yaml', HOME)
		const core = createCmsCore(createNodeFs(root))
		const hours = [{ days: 'Monday to Friday', time: '7:00 to 18:00' }, { days: 'Sunday', time: '9:00 to 12:00' }]

		await core.updateEntry({ collection: 'pages', slug: 'home', frontmatter: { hours } })

		expect(await read('src/content/pages/home.yaml')).toBe(HOME.replace('time: Closed', 'time: 9:00 to 12:00'))
	})

	test('YAML: a list that grows is written whole, a new date-like string is quoted', async () => {
		await write('src/content/pages/home.yaml', HOME)
		const core = createCmsCore(createNodeFs(root))
		const hours = [
			{ days: 'Monday to Friday', time: '7:00 to 18:00' },
			{ days: 'Sunday', time: 'Closed' },
			{ days: '2026-12-24', time: 'Closed' },
		]

		await core.updateEntry({ collection: 'pages', slug: 'home', frontmatter: { hours } })

		const written = await read('src/content/pages/home.yaml')
		expect(written).toContain("days: '2026-12-24'")
		expect(written).toContain('# shown in the browser tab too')
		const reread = await core.getEntry('pages', 'home')
		expect(reread?.frontmatter.hours).toEqual(hours)
	})

	test('JSON keeps its tab indentation', async () => {
		await write('src/content/site/site.json', '{\n\t"name": "Harbor Street Bakery",\n\t"phone": "+1 555 0100"\n}\n')
		const core = createCmsCore(createNodeFs(root))

		await core.updateEntry({ collection: 'site', slug: 'site', frontmatter: { phone: '+1 555 0199' } })

		expect(await read('src/content/site/site.json')).toBe('{\n\t"name": "Harbor Street Bakery",\n\t"phone": "+1 555 0199"\n}\n')
	})

	test('JSON keeps an indentation of four spaces', async () => {
		await write('src/content/site/site.json', '{\n    "name": "Harbor Street Bakery"\n}\n')
		const core = createCmsCore(createNodeFs(root))

		await core.updateEntry({ collection: 'site', slug: 'site', frontmatter: { name: 'Harbor Bakery' } })

		expect(await read('src/content/site/site.json')).toBe('{\n    "name": "Harbor Bakery"\n}\n')
	})

	test('Markdown frontmatter: the edited key changes, comments and the body stay', async () => {
		const post = `---
title: The winter menu is here
# shown on the news list
excerpt: Spiced rye, chestnut buns and a dark chocolate loaf join the counter until the end of February.
date: '2026-12-01'
---

Winter brings slower doughs.
`
		await write('src/content/news/winter-menu.md', post)
		const core = createCmsCore(createNodeFs(root))

		await core.updateEntry({ collection: 'news', slug: 'winter-menu', frontmatter: { title: 'Winter menu' } })

		expect(await read('src/content/news/winter-menu.md')).toBe(post.replace('title: The winter menu is here', 'title: Winter menu'))
	})

	test.each([
		['four spaces', 'hero:\n    title: Bread worth getting up for\nhours:\n    - days: Sunday\n      time: Closed\n'],
		['a list flush with its key', 'hero:\n  title: Bread worth getting up for\nhours:\n- days: Sunday\n  time: Closed\n'],
	])('YAML: indentation of %s stays as written', async (_name, source) => {
		await write('src/content/pages/home.yaml', source)
		const core = createCmsCore(createNodeFs(root))

		await core.updateEntry({ collection: 'pages', slug: 'home', frontmatter: { hero: { title: 'Bread worth waking up for' } } })

		expect(await read('src/content/pages/home.yaml')).toBe(source.replace('getting up', 'waking up'))
	})

	test('Markdown: a body-only save keeps an empty frontmatter block empty', async () => {
		await write('src/content/news/note.md', '---\n---\nOld body\n')
		const core = createCmsCore(createNodeFs(root))

		const result = await core.updateEntry({ collection: 'news', slug: 'note', body: 'New body\n' })

		expect(result.success).toBe(true)
		expect(await read('src/content/news/note.md')).toBe('---\n---\nNew body\n')
	})
})

describe('updateEntry writes the record it was handed, even where editing in place could not', () => {
	test('YAML: an edit of an anchored value leaves its aliases as they were', async () => {
		await write('src/content/pages/home.yaml', 'cta: &cta Order now\nfooter:\n  cta: *cta\n')
		const core = createCmsCore(createNodeFs(root))

		await core.updateEntry({ collection: 'pages', slug: 'home', frontmatter: { cta: 'Call us' } })

		const reread = await core.getEntry('pages', 'home')
		expect(reread?.frontmatter.cta).toBe('Call us')
		expect(reread?.frontmatter.footer).toEqual({ cta: 'Order now' })
	})

	test('YAML: a change under a key YAML reads as a number edits that key, without a second pair', async () => {
		await write('src/content/pages/history.yaml', 'byYear:\n  2024: Opened\n  2025: Grew\n')
		const core = createCmsCore(createNodeFs(root))
		const byYear = { '2024': 'Opened on Harbor Street', '2025': 'Grew' }

		await core.updateEntry({ collection: 'pages', slug: 'history', frontmatter: { byYear } })

		const written = await read('src/content/pages/history.yaml')
		expect(written.match(/2024/g)).toHaveLength(1)
		const reread = await core.getEntry('pages', 'history')
		expect(reread?.frontmatter.byYear).toEqual(byYear)
	})
})
