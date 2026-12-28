import { describe, expect, test } from 'bun:test'
import type { ChangePayload } from '../../src/editor/types'
import { applyChanges, applyImageChange, applyTextChange } from '../../src/handlers/source-writer'
import type { CmsManifest } from '../../src/types'

const NO_ENTRIES: CmsManifest = { entries: {}, components: {}, componentDefinitions: {} }
const REFUSED = { success: false, error: expect.stringContaining("This address can't be used") }

function edit(content: string, sourcePath: string, change: Partial<ChangePayload> & { originalValue: string; newValue: string }) {
	return applyTextChange(content, { cmsId: 'cms-0', sourcePath, sourceLine: 1, sourceSnippet: content, ...change }, NO_ENTRIES)
}

/** Formats the paragraph `Some peas` of a template as `html`. */
const format = (html: string, content = '<p>Some peas</p>') =>
	edit(content, 'src/pages/index.astro', { originalValue: 'Some peas', newValue: 'Some peas', htmlValue: html, hasStyledContent: true })

describe('the addresses in formatted text', () => {
	test.each([
		'Some <a href="javascript:alert(1)">peas</a>',
		'Some <a class="x" href=\'JavaScript&colon;alert(1)\'>peas</a>',
		'Some <strong><a title="a>b" href="data:text/html,x">peas</a></strong>',
	])('%s is refused', html => {
		expect(format(html)).toMatchObject(REFUSED)
	})

	test.each([
		'/page',
		'../page',
		'#part',
		'mailto:garden@example.com',
		'tel:+420123456789',
		'https://example.com/?a=1&amp;b=2',
	])('%s is written', address => {
		const html = `Some <a href="${address}">peas</a>`
		expect(format(html)).toEqual({ success: true, content: `<p>${html}</p>` })
	})

	test('an address the source has does not stand in the way of another edit', () => {
		const link = '<a href="javascript:old(1, 2)">peas</a>'
		const result = edit(`<p>Some ${link}</p>`, 'src/pages/index.astro', {
			originalValue: 'Some peas',
			newValue: 'More peas',
			htmlValue: `More ${link}`,
			hasStyledContent: true,
		})
		expect(result).toEqual({ success: true, content: `<p>More ${link}</p>` })
	})

	test('text that only reads like an address or a tag is text', () => {
		const result = edit('<p>Some peas</p>', 'src/pages/index.astro', { originalValue: 'Some peas', newValue: 'Write <a href="javascript:x">' })
		expect(result.success).toBe(true)
	})

	test.each(['src/content/articles/peas.md', 'src/content/articles/peas.mdx'])('a paragraph of %s is checked as Markdown', path => {
		const write = (newValue: string) => edit('Some peas', path, { originalValue: 'Some peas', newValue })
		expect(write('Some [peas](javascript:alert)')).toMatchObject(REFUSED)
		expect(write('Some [peas](/page)')).toEqual({ success: true, content: 'Some [peas](/page)' })
	})

	describe('of a field of an entry', () => {
		const definition = (sourcePath: string): CmsManifest => ({
			...NO_ENTRIES,
			collectionDefinitions: {
				articles: {
					name: 'articles',
					label: 'Articles',
					path: 'src/content/articles',
					entryCount: 1,
					fileExtension: 'md',
					entries: [{ slug: 'peas', sourcePath }],
					fields: [
						{ name: 'target', type: 'url', required: false },
						{ name: 'intro', type: 'markdown', required: false },
						{ name: 'title', type: 'text', required: false },
					],
				},
			},
		})
		const write = (sourcePath: string, line: string, originalValue: string, newValue: string, manifest = definition(sourcePath)) => {
			const isMarkdown = sourcePath.endsWith('.md')
			const content = isMarkdown ? `---\n${line}\n---\nText\n` : `${line}\n`
			const change = { cmsId: 'cms-0', sourcePath, sourceLine: isMarkdown ? 2 : 1, sourceSnippet: line, originalValue, newValue }
			return applyTextChange(content, change, manifest)
		}

		test.each(['src/content/articles/peas.md', 'src/content/articles/peas.yaml'])('%s is checked by the types of the collection', path => {
			expect(write(path, 'target: /page', '/page', 'javascript:x')).toMatchObject({ error: expect.stringContaining('in the field "target"') })
			expect(write(path, 'intro: Some peas', 'Some peas', 'Some [peas](javascript:x)')).toMatchObject(REFUSED)
			expect(write(path, 'target: /page', '/page', '/other')).toMatchObject({ success: true })
			expect(write(path, 'title: Peas', 'Peas', 'Note:peas')).toMatchObject({ success: true })
		})

		test('a field of a section is checked by the type the section declares', () => {
			const path = 'src/content/articles/peas.yaml'
			const manifest = definition(path)
			const fields = [{ name: 'target', type: 'url' as const, required: false }]
			manifest.collectionDefinitions!.articles!.fields = [
				{ name: 'sections', type: 'array', itemType: 'object', required: true, sections: [{ type: 'promo', fields }] },
			]
			const content = 'sections:\n  - type: promo\n    target: /page\n'
			const change = { cmsId: 'cms-0', sourcePath: path, sourceLine: 3, sourceSnippet: '    target: /page', originalValue: '/page' }
			expect(applyTextChange(content, { ...change, newValue: 'javascript:x' }, manifest)).toMatchObject({
				error: expect.stringContaining('in the field "sections > target"'),
			})
			expect(applyTextChange(content, { ...change, newValue: '/other' }, manifest)).toMatchObject({ success: true })
		})

		test.each([
			['src/content/articles/peas.md', 'link: /page'],
			['src/data/menu.yaml', 'link: /page'],
			['src/data/menu.json', '{ "link": "/page" }'],
		])('%s without a collection is checked by name', (path, line) => {
			expect(write(path, line, '/page', 'javascript:x', NO_ENTRIES)).toMatchObject(REFUSED)
			expect(write(path, line, '/page', '/other', NO_ENTRIES)).toMatchObject({ success: true })
		})
	})

	test('a prop of a component shown as text is checked', async () => {
		const tag = '<Card url="/page" />'
		const save = (newValue: string) =>
			applyChanges(
				tag,
				[{ cmsId: 'cms-0', sourcePath: 'src/pages/index.astro', sourceLine: 1, sourceSnippet: tag, originalValue: '/page', newValue, propName: 'url' }],
				NO_ENTRIES,
				'/src/pages/index.astro',
				'http://localhost/',
			)
		expect(await save('javascript:x')).toMatchObject({ appliedCount: 0, failedChanges: [{ error: REFUSED.error }] })
		expect(await save('/other')).toMatchObject({ newContent: '<Card url="/other" />', failedChanges: [] })
	})

	test.each([
		['src/pages/index.astro', '<img src="/old.jpg" alt="Peas" />'],
		['src/data/peas.yaml', 'cover: /old.jpg'],
		['src/data/peas.json', '{ "cover": "/old.jpg" }'],
	])('a changed image in %s is checked', async (sourcePath, content) => {
		const save = (newSrc: string) =>
			applyImageChange(content, {
				cmsId: 'cms-0',
				sourcePath,
				sourceLine: 1,
				sourceSnippet: content,
				originalValue: '/old.jpg',
				newValue: '',
				imageChange: { newSrc },
			})
		expect(await save('javascript:x')).toMatchObject(REFUSED)
		expect(await save('/new.jpg')).toEqual({ success: true, content: content.replace('/old.jpg', '/new.jpg') })
	})

	test('a tag in a paragraph of Markdown is checked', () => {
		const result = edit('Some peas', 'src/content/articles/peas.md', {
			originalValue: 'Some peas',
			newValue: 'Some <a href="javascript:alert">peas</a>',
		})
		expect(result).toMatchObject(REFUSED)
	})
})
