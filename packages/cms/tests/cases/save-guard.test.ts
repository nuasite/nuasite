import { describe, expect, test } from 'bun:test'
import type { ChangePayload } from '../../src/editor/types'
import { SOURCE_CHANGED } from '../../src/handlers/change-place'
import { applyChanges } from '../../src/handlers/source-writer'
import type { CmsManifest } from '../../src/types'
import { generateSourceHash } from '../../src/utils'

const FILE = 'src/pages/index.astro'
const PAGE = 'http://localhost/about/'

/** The manifest of another render: whatever is looked up in it by ID is of another element. */
const manifest: CmsManifest = {
	entries: { 'cms-0': { id: 'cms-0', tag: 'h2', text: 'Another', sourcePath: FILE } },
	components: {},
	componentDefinitions: {},
}

/** An edit of the text on a line of the file, as the editor read it when the edit began. */
function edit(file: string, line: number, text: string, newValue: string, more: Partial<ChangePayload> = {}): ChangePayload {
	return {
		cmsId: 'cms-0',
		origin: { page: '/about', tag: 'p', text },
		sourceFileHash: generateSourceHash(file),
		newValue,
		originalValue: text,
		sourcePath: FILE,
		sourceLine: line,
		sourceSnippet: file.split('\n')[line - 1]!,
		...more,
	}
}

async function save(file: string, ...changes: ChangePayload[]) {
	const { newContent, appliedCount, failedChanges } = await applyChanges(file, changes, manifest, `/project/${FILE}`, PAGE)
	return { file: newContent, written: appliedCount, errors: failedChanges.map(({ error }) => error) }
}

const refusedFrom = (file: string) => ({ file, written: 0, errors: [SOURCE_CHANGED] })
const row = '<p>Read more</p>'

describe('a change is written only where its source still is what the editor read', () => {
	test('a line was added above, or the text was changed', async () => {
		const before = `<h1>Title</h1>\n<p>Welcome</p>`
		const change = edit(before, 2, 'Welcome', 'Hello')
		expect(await save(before, change)).toEqual({ file: '<h1>Title</h1>\n<p>Hello</p>', written: 1, errors: [] })
		for (const now of [`<h1>Title</h1>\n<hr>\n<p>Welcome</p>`, '<h1>Title</h1>\n<p>Changed</p>', '<h1>Title</h1>']) {
			expect(await save(now, change)).toEqual(refusedFrom(now))
		}
	})

	test('one of two equal rows was deleted', async () => {
		const before = `${row}\n<hr>\n${row}`
		const now = `<hr>\n${row}`
		expect(await save(now, edit(before, 1, 'Read more', 'Edited'))).toEqual(refusedFrom(now))
		expect(await save(now, edit(before, 3, 'Read more', 'Edited'))).toEqual(refusedFrom(now))
	})

	test('a line was added above two equal elements next to each other, of one line or of three', async () => {
		for (const element of [row, '<p>\n\tRead more\n</p>']) {
			const before = `${element}\n${element}`
			const second = edit(before, element.split('\n').length + 1, 'Read more', 'Edited', { sourceSnippet: element })
			expect(await save(before, second)).toEqual({ file: `${element}\n${element.replace('Read more', 'Edited')}`, written: 1, errors: [] })
			const now = `<hr>\n${before}`
			expect(await save(now, second)).toEqual(refusedFrom(now))
		}
	})

	test('the line holds two equal elements, or the edit is from another page', async () => {
		const twice = `${row}${row}`
		expect(await save(twice, edit(twice, 1, 'Read more', 'Edited'))).toEqual(refusedFrom(twice))
		const change = edit(row, 1, 'Read more', 'Edited', { origin: { page: '/', tag: 'p', text: 'Read more' } })
		expect(await save(row, change)).toEqual(refusedFrom(row))
	})

	test('a change without a line or a snippet, or with an attribute from another file', async () => {
		const link = '<a href="/a">Go</a>'
		const origin = { page: '/about', tag: 'a', text: 'Go' }
		const href = { attributeName: 'href', oldValue: '/a', newValue: '/b', sourceLine: 1, sourceSnippet: link }
		const change = edit(link, 1, 'Go', '', { origin, attributeChanges: [href] })
		expect(await save(link, change)).toEqual({ file: '<a href="/b">Go</a>', written: 1, errors: [] })
		for (
			const unknown of [
				{ ...change, attributeChanges: [{ ...href, sourcePath: 'src/data.ts' }] },
				{ ...change, attributeChanges: [{ ...href, sourceSnippet: '<a href="/a">Went</a>' }] },
				{ ...change, sourceLine: 0, attributeChanges: [{ ...href, sourceLine: undefined }] },
				{ ...change, sourceSnippet: '', attributeChanges: [{ ...href, sourceSnippet: undefined }] },
			]
		) {
			expect(await save(link, unknown)).toEqual(refusedFrom(link))
		}
	})

	test('an image whose source is not on its line is not replaced further on', async () => {
		const file = '<img src={hero} alt="">\n<hr>\n<img src="/a.jpg" alt="">'
		const image = (content: string) => ({
			origin: { page: '/about', tag: 'img' },
			sourceFileHash: generateSourceHash(content),
			imageChange: { newSrc: '/new.jpg' },
		})
		expect((await save(file, edit(file, 1, '/a.jpg', '/new.jpg', image(file)))).file).toBe(file)
		const two = '<img src="/a.jpg" alt="">\n<img src="/a.jpg" alt="">'
		expect((await save(two, edit(two, 2, '/a.jpg', '/new.jpg', image(two)))).file).toBe('<img src="/a.jpg" alt="">\n<img src="/new.jpg" alt="">')
	})

	test('an edit that would change nothing is not reported as saved', async () => {
		const { file, written, errors } = await save(row, edit(row, 1, 'Read more', 'Read more', { htmlValue: 'Read more' }))
		expect({ file, written }).toEqual({ file: row, written: 0 })
		expect(errors).toHaveLength(1)
	})
})

describe('changes of one save do not refuse each other', () => {
	test('two texts on one line, and one below a text that grew', async () => {
		const file = '<p>One</p><p>Two</p>\n<p>Three</p>'
		const changes = [edit(file, 1, 'One', 'First\nline'), edit(file, 1, 'Two', 'Second'), edit(file, 2, 'Three', 'Third')]
			.map((change, i) => ({ ...change, cmsId: `cms-${i}` }))
		expect(await save(file, ...changes)).toEqual({ file: '<p>First\nline</p><p>Second</p>\n<p>Third</p>', written: 3, errors: [] })
	})

	test('a text in the frontmatter whose snippet reaches down over another edited one', async () => {
		const file = `---\nconst intro = 'Hi'\n---\n<h1>Title</h1>\n<p>{intro}</p>`
		const intro = edit(file, 2, 'Hi', 'Hello', {
			origin: { page: '/about', tag: 'p', text: 'Hi', variableName: 'intro' },
			sourceSnippet: file.split('\n').slice(1).join('\n'),
		})
		const title = edit(file, 4, 'Title', 'New', { cmsId: 'cms-1', origin: { page: '/about', tag: 'h1', text: 'Title' } })
		expect(await save(file, intro, title)).toEqual({ file: `---\nconst intro = 'Hello'\n---\n<h1>New</h1>\n<p>{intro}</p>`, written: 2, errors: [] })
	})

	test('the text and the colour of one element', async () => {
		const file = '<p class="text-red-500">One</p>'
		const color = { oldClass: 'text-red-500', newClass: 'text-blue-500', type: 'text', sourceLine: 1, sourceSnippet: file } as const
		expect(await save(file, edit(file, 1, 'One', 'First'), edit(file, 1, 'One', '', { originalValue: '', styleChange: color })))
			.toEqual({ file: '<p class="text-blue-500">First</p>', written: 2, errors: [] })
	})
})
