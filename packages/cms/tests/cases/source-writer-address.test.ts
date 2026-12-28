import { describe, expect, test } from 'bun:test'
import type { ChangePayload } from '../../src/editor/types'
import { applyTextChange } from '../../src/handlers/source-writer'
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

	test('a tag in a paragraph of Markdown is checked', () => {
		const result = edit('Some peas', 'src/content/articles/peas.md', {
			originalValue: 'Some peas',
			newValue: 'Some <a href="javascript:alert">peas</a>',
		})
		expect(result).toMatchObject(REFUSED)
	})
})
