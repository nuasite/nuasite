import type { CollectionDefinition, EditingMode } from '@nuasite/cms-types'
import { describe, expect, test } from 'bun:test'
import { processHtml } from '../../src/html-processor'

const HTML = `<main>
	<h1 data-nua-field="site/site#translations.en.title">Welcome</h1>
	<p>Plain text found by matching</p>
	<img data-nua-field="site/site#logo" src="/logo.png" alt="Logo">
	<img src="/other.png" alt="Other">
	<p data-nua-field="nope">Not an address</p>
</main>`

const DEFINITIONS: Record<string, CollectionDefinition> = {
	site: {
		name: 'site',
		label: 'Site',
		path: 'src/content/site',
		entryCount: 1,
		fields: [],
		fileExtension: 'json',
		entries: [{ slug: 'site', sourcePath: 'src/content/site/site.json' }],
	},
}

async function mark(editing?: EditingMode, html = HTML) {
	let n = 0
	return processHtml(
		html,
		'/index',
		{
			attributeName: 'data-cms-id',
			includeTags: null,
			excludeTags: ['html', 'head', 'body', 'script', 'style'],
			includeEmptyText: false,
			generateManifest: true,
			seo: { trackSeo: false },
			collectionDefinitions: DEFINITIONS,
			...(editing ? { editing } : {}),
		},
		() => `cms-${n++}`,
	)
}

const byText = (entries: Awaited<ReturnType<typeof mark>>['entries'], text: string) => Object.values(entries).find(entry => entry.text === text)

describe('editing modes', () => {
	test("'auto' marks what it matches and takes nothing from data-nua-field, as before", async () => {
		const { entries } = await mark()
		expect(Object.values(entries).some(entry => entry.fieldAddress)).toBe(false)
		expect(byText(entries, 'Welcome')).toBeDefined()
		expect(byText(entries, 'Plain text found by matching')).toBeDefined()
		expect(await mark('auto')).toEqual(await mark())
	})

	test("'mixed' edits a marked element through its address, with the entry file from the scan", async () => {
		const { entries } = await mark('mixed')
		expect(byText(entries, 'Welcome')).toMatchObject({
			tag: 'h1',
			collectionName: 'site',
			collectionSlug: 'site',
			fieldPath: 'translations.en.title',
			fieldAddress: 'site/site#translations.en.title',
			sourcePath: 'src/content/site/site.json',
		})
		expect(byText(entries, 'Welcome')?.sourceSnippet).toBeUndefined()
		expect(byText(entries, 'Logo')).toMatchObject({ tag: 'img', fieldPath: 'logo', imageMetadata: { src: '/logo.png', alt: 'Logo' } })
		// Everything else is still found by matching, and a malformed address marks nothing by it.
		expect(byText(entries, 'Plain text found by matching')?.fieldAddress).toBeUndefined()
		expect(byText(entries, 'Other')?.fieldAddress).toBeUndefined()
		expect(byText(entries, 'Not an address')?.fieldAddress).toBeUndefined()
	})

	test('a marked text is plain: the editor offers no formatting the field route would drop, and no attributes', async () => {
		const { entries } = await mark('mixed')
		expect(byText(entries, 'Welcome')?.allowStyling).toBe(false)
		expect(byText(entries, 'Welcome')?.attributes).toBeUndefined()
	})

	test('an element with a malformed address is matched as usual, whether or not the page has a valid one', async () => {
		const malformed = '<main><p data-nua-field="nope">Malformed <em>inside</em></p></main>'
		const alone = await mark('mixed', malformed)
		const beside = await mark('mixed', `${malformed}<h2 data-nua-field="site/site#name">Name</h2>`)
		expect(byText(alone.entries, 'Malformed inside')).toBeDefined()
		expect(byText(beside.entries, 'Malformed inside')?.fieldAddress).toBeUndefined()
		expect(byText(beside.entries, 'Name')?.fieldAddress).toBe('site/site#name')
	})

	test('an address naming a property every object has marks the element with no file, and does not throw', async () => {
		const { entries } = await mark('mixed', '<main><h2 data-nua-field="constructor/x#y">Odd</h2></main>')
		expect(byText(entries, 'Odd')).toMatchObject({ fieldAddress: 'constructor/x#y', sourcePath: undefined })
	})

	test("'explicit' offers only the marked elements", async () => {
		const { entries, html } = await mark('explicit')
		expect(Object.values(entries).map(entry => entry.fieldAddress)).toEqual(['site/site#translations.en.title', 'site/site#logo'])
		expect(html).toContain('data-cms-img="true"')
		expect(html).not.toContain('alt="Other" data-cms-id')
	})
})
