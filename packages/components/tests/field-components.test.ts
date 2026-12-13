import { transform } from '@astrojs/compiler-rs'
import { experimental_AstroContainer } from 'astro/container'
import { plugin } from 'bun'
import { describe, expect, test } from 'bun:test'

// Compiles this package's `.astro` files, the test fixtures' included, with Astro's own compiler.
plugin({
	name: 'astro-component-fixtures',
	setup(build) {
		build.onLoad({ filter: /[\\/]packages[\\/]components[\\/](src|tests[\\/]fixtures)[\\/].*\.astro$/ }, async ({ path }) => {
			const result = transform(await Bun.file(path).text(), {
				filename: path,
				internalURL: 'astro/compiler-runtime',
				resolvePath: specifier => specifier,
			})
			return { contents: result.code, loader: 'ts' }
		})
	},
})

const renderPage = async () => {
	const { default: Page } = await import('./fixtures/field-page.astro')
	const container = await experimental_AstroContainer.create()
	const html = await container.renderToString(Page)
	return new DOMParser().parseFromString(html, 'text/html')
}

describe('Text', () => {
	test('renders the value, escaped, in the tag it is given, marked with the address', async () => {
		const page = await renderPage()
		const title = page.querySelector('h1')
		expect(title?.textContent).toBe('Example <Site>')
		expect(title?.getAttribute('data-nua-field')).toBe('site/site#name')
		expect(title?.className).toBe('title')
	})

	test("a fallback value says whose it is and keeps the requested locale's address", async () => {
		const motto = (await renderPage()).querySelector('p')
		expect(motto?.textContent).toBe('Rychle')
		expect(motto?.getAttribute('data-nua-field')).toBe('site/site#translations.en.motto')
		expect(motto?.getAttribute('data-nua-fallback')).toBe('cs')
	})

	test('an absent value renders an empty, still addressed element', async () => {
		// The entry has translations, so a key it holds nowhere is addressed as translated.
		const tagline = (await renderPage()).querySelector('[data-nua-field="site/site#translations.en.tagline"]')
		expect(tagline?.tagName).toBe('SPAN')
		expect(tagline?.textContent).toBe('')
	})
})

describe('List', () => {
	test('marks the container, wraps each item with its address and calls the child per item', async () => {
		const list = (await renderPage()).querySelector('ul.nav')
		expect(list?.getAttribute('data-nua-list')).toBe('site/site#links')
		const items = [...(list?.children ?? [])]
		expect(items.map(item => item.tagName)).toEqual(['LI', 'LI'])
		expect(items.map(item => item.getAttribute('data-nua-item'))).toEqual(['site/site#links.0', 'site/site#links.1'])
		expect(items.map(item => item.querySelector('a')?.getAttribute('href'))).toEqual(['/', '/contact'])
		expect(items.map(item => item.querySelector('span')?.getAttribute('data-nua-field'))).toEqual([
			'site/site#links.0.label',
			'site/site#links.1.label',
		])
	})

	test('itemAs={false} renders the items unwrapped and passes the index', async () => {
		const nav = (await renderPage()).querySelector('nav')
		expect(nav?.getAttribute('data-nua-list')).toBe('site/site#links')
		expect([...(nav?.children ?? [])].map(child => [child.tagName, child.getAttribute('data-index'), child.textContent])).toEqual([
			['A', '0', 'Home'],
			['A', '1', 'Contact'],
		])
	})
})

describe('Image', () => {
	test('takes src from an image field and marks the image with its address', async () => {
		const img = (await renderPage()).querySelector('img')
		// Outside `astro dev` the source goes through the transform endpoint.
		expect(img?.getAttribute('src')).toBe('/cdn-cgi/image/quality=85,format=auto,width=1400/logo.png')
		expect(img?.getAttribute('alt')).toBe('Logo')
		expect(img?.getAttribute('data-nua-field')).toBe('site/site#logo')
	})
})
