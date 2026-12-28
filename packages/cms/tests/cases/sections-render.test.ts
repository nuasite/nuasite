import { transform as transformWasm } from '@astrojs/compiler'
import { transform as transformRs } from '@astrojs/compiler-rs'
import { experimental_AstroContainer } from 'astro/container'
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import path from 'node:path'

// What `Sections` puts in a page: for an editor every section, for a visitor never one that is hidden or
// that the site has no component for. Compiled by both compilers a site can be built with.

const SOURCES = path.resolve(import.meta.dir, '../../../components/src/sections')
const OUT = path.join(import.meta.dir, `__sections-render-${Date.now()}-${Math.random().toString(36).slice(2)}__`)

const HERO = `---
const { section } = Astro.props
---
<h2>{section.title.value}</h2>
`
const PAGE = `---
import { fieldsOf } from '@nuasite/cms-types'
import Sections from './index.astro'
import Hero from './Hero.astro'
const sections = [
	{ type: 'hero', title: 'Shown' },
	{ type: 'hero', title: 'Secret offer', hidden: true },
	{ type: 'retired', title: 'Old text' },
	{ type: 'retired', title: 'Older text', hidden: true },
	{ type: 'toString', title: 'Not a type' },
	{ type: 'hero', title: 'Last' },
]
const page = fieldsOf({ collection: 'home', id: 'home', data: { sections } })
---
<html><body><Sections as="main" class="page" field={page.sections} components={{ hero: Hero }} /></body></html>
`

type Options = Parameters<typeof transformRs>[1]
const compilers = {
	'@astrojs/compiler': async (source: string, options: Options) => (await transformWasm(source, options as object)).code,
	'@astrojs/compiler-rs': async (source: string, options: Options) => transformRs(source, options).code,
}

/** What the renderer says of `import.meta.env.DEV`; one that is not Vite says nothing, in a build either. */
type Dev = 'true' | 'false' | 'undefined'

async function render(compiler: keyof typeof compilers, dev: Dev): Promise<string> {
	const dir = path.join(OUT, `${compiler.split('/')[1]}-${dev}`)
	await fs.mkdir(dir, { recursive: true })
	const sources = {
		Items: await Bun.file(path.join(SOURCES, 'Items.astro')).text(),
		index: await Bun.file(path.join(SOURCES, 'index.astro')).text(),
		Hero: HERO,
		Page: PAGE,
	}
	for (const [name, source] of Object.entries(sources)) {
		const code = await compilers[compiler](source, {
			filename: path.join(dir, `${name}.astro`),
			internalURL: 'astro/compiler-runtime',
			resolvePath: async (specifier: string) => specifier,
		} as never)
		const imported = code.replaceAll('.astro"', '.ts"').replaceAll(".astro'", ".ts'")
		await Bun.write(path.join(dir, `${name}.ts`), imported.replaceAll('import.meta.env.DEV', dev))
	}
	const { default: Page } = await import(path.join(dir, 'Page.ts'))
	const container = await experimental_AstroContainer.create()
	return container.renderToString(Page)
}

const setEditable = (isEditable: boolean) => {
	if (isEditable) Reflect.set(globalThis, '__NUASITE_EDITABLE__', true)
	else Reflect.deleteProperty(globalThis, '__NUASITE_EDITABLE__')
}

afterEach(() => setEditable(false))
afterAll(() => fs.rm(OUT, { recursive: true, force: true }))

describe.each(['@astrojs/compiler', '@astrojs/compiler-rs'] as const)('Sections compiled by %s', compiler => {
	const sectionsOf = (html: string) => [...new DOMParser().parseFromString(html, 'text/html').querySelectorAll('main.page > [data-nua-section]')]

	test.each(['false', 'undefined'] as const)('a page for visitors has nothing of a hidden or unknown section (DEV %s)', async dev => {
		setEditable(false)
		const html = await render(compiler, dev)
		const sections = sectionsOf(html)
		expect(sections.map(section => section.textContent?.trim())).toEqual(['Shown', 'Last'])
		// The places are the file's, not those on the page.
		expect(sections.map(section => section.getAttribute('data-nua-item'))).toEqual(['home/home#sections.0', 'home/home#sections.5'])
		for (const text of ['Secret', 'Old', 'retired', 'toString', 'no longer has', 'data-nua-section-hidden']) expect(html).not.toContain(text)
	})

	const forEditing = [['true', false], ['undefined', true]] as const
	test.each(forEditing)('a page for editing has them all, marked (DEV %s, flag %s)', async (dev, isEditable) => {
		setEditable(isEditable)
		const html = await render(compiler, dev)
		const marks = ['hidden', 'data-nua-section-hidden', 'data-nua-section-missing']
		expect(sectionsOf(html).map(section => marks.map(mark => section.hasAttribute(mark)))).toEqual([
			[false, false, false],
			[true, true, false],
			[true, false, true],
			[true, true, true],
			[true, false, true],
			[false, false, false],
		])
		// Its content stays in the file only.
		expect(html).not.toContain('Old')
	})
})
