import { transform } from '@astrojs/compiler-rs'
import { experimental_AstroContainer } from 'astro/container'
import { plugin } from 'bun'
import { expect, test } from 'bun:test'

// Compiles this package's `.astro` files, the test fixtures' included, with Astro's own compiler.
plugin({
	name: 'astro-prop-marker-fixtures',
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

test('propsOf(Astro) marks an element with the file of its component from src on, and the prop', async () => {
	const { default: Card } = await import('./fixtures/src/components/NoteCard.astro')
	const container = await experimental_AstroContainer.create()
	const html = await container.renderToString(Card, { props: { heading: 'Garden', note: 'Sow <peas>' } })
	const page = new DOMParser().parseFromString(html, 'text/html')
	const marks = [...page.querySelectorAll('h2, p')].map(el => [el.textContent, el.getAttribute('data-nua-prop'), el.getAttribute('data-nua-field')])
	expect(marks).toEqual([
		['Own#', 'src/components/SectionTitle.astro#title', null],
		// Handed on, it is still the prop of the component that was given the text.
		['Garden#', 'src/components/NoteCard.astro#heading', null],
		// A field stays the field, and says which component shows it.
		['Example#', 'src/components/SectionTitle.astro#title', 'site/site#name'],
		['Sow <peas>', 'src/components/NoteCard.astro#note', null],
	])
	expect(html).not.toContain(import.meta.dir)
})
