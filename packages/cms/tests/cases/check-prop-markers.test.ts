import { parse } from '@astrojs/compiler'
import { checkFieldMarkers } from '@nuasite/cms-core'
import { describe, expect, test } from 'bun:test'
import { createMemoryFileSystem } from '../utils/memory-fs'

const FILE = 'src/components/SectionTitle.astro'

/** The findings on a component, as `code line field`. */
async function check(source: string, packageJson?: object) {
	const fs = createMemoryFileSystem({ [FILE]: source, ...(packageJson && { 'package.json': JSON.stringify(packageJson) }) })
	const findings = await checkFieldMarkers(fs, [{ file: FILE, source }], {
		parseAstro: async text => (await parse(text, { position: true })).ast,
	})
	return findings.map(({ severity, code, line, field }) => [severity, code, line, field].filter(part => part !== undefined).join(' '))
}

const component = (props: string, template: string) =>
	`---\nimport { editable, propsOf } from '@nuasite/cms/fields'\nimport { Text } from '@nuasite/components'\n${props}\nconst p = propsOf(Astro)\nconst Tag = 'h2'\n---\n${template}\n`

const PROPS = 'interface Props { title: string; note?: string }'

describe('markers of props in nua check', () => {
	test('naming a prop the component has are fine', async () => {
		const template = '<Tag {...editable(p.title)}>{Astro.props.title}<a href="#x">#</a></Tag>\n<Text field={p.note} />\n<p data-nua-prop="#note">x</p>'
			+ `<p data-nua-prop="${FILE}#title">x</p>`
		expect(await check(component(PROPS, template))).toEqual([])
		expect(await check(component('export type Props = { title: string; "note": string }', template))).toEqual([])
	})

	test('naming another one are errors, each on its line', async () => {
		const template =
			'<Tag {...editable(p.titel)}>x</Tag>\n<Text field={p.heading} />\n<p data-nua-prop="#text">x</p>\n<p data-nua-prop="title">x</p>\n<p data-nua-prop="src/components/Card.astro#title">x</p>'
		expect(await check(component(PROPS, template))).toEqual([
			'error markers/bad-prop 8 titel',
			'error markers/bad-prop 9 heading',
			'error markers/bad-prop 10 text',
			'error markers/bad-prop 11',
			'error markers/bad-prop 12',
		])
	})

	test('are not judged where the props are not all known', async () => {
		const template = '<Tag {...editable(p.other)}>x</Tag>'
		const declarations = [
			'',
			'interface Props extends Base { title: string }',
			'type Props = Base & { title: string }',
			'interface Props { title: string; [key: string]: string }',
			"import type { Props } from './types'",
		]
		for (const props of declarations) expect(await check(component(props, template))).toEqual([])
		const own = component(PROPS, template).replace('@nuasite/cms/fields', '../lib/fields')
		expect(await check(own)).toEqual([])
	})

	test('need a nuasite that has propsOf', async () => {
		const source = component(PROPS, '<Tag {...editable(p.title)}>x</Tag>')
		const withRange = (range: string, field = 'dependencies') => check(source, { [field]: { astro: '^7.0.0', '@nuasite/nua': range } })
		for (const range of ['^0.72.6', '0.73.0-beta.7', '~0.72.0']) {
			expect(await withRange(range)).toEqual(['error markers/old-version 2'])
			expect(await withRange(range, 'devDependencies')).toEqual(['error markers/old-version 2'])
		}
		expect(await withRange('^0.73.0-beta.3')).toEqual(['warning markers/old-version 2'])
		for (const range of ['^0.73.0', '0.73.0-beta.8', '^0.74.1', '1.0.0', 'workspace:*', 'beta', '>=0.70.0']) expect(await withRange(range)).toEqual([])
		expect(await check(source)).toEqual([])
		// Written by hand it is an attribute like any other.
		expect(await check(`---\n${PROPS}\n---\n<h2 data-nua-prop="#title">x</h2>\n`, { dependencies: { '@nuasite/nua': '^0.72.6' } })).toEqual([])
	})
})
