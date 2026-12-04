import { parse } from '@astrojs/compiler'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createCmsCore, createNodeFs } from '@nuasite/cms-core'
import { createEditorHost } from '@nuasite/cms/editor-host'
import { build } from 'astro'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { parse as parseHtml } from 'node-html-parser'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { nodeCompileAstro } from '../../src/project/default-node.ts'
import type { ManifestEntry } from '../../src/types'
import { escapeHtml } from '../../src/utils.ts'

// Text the editor or page create and duplicate write into a template has to stay text. A lone `{`
// written as typed opens an expression: it still parses, so the editor's source check passes it,
// and the site's build then fails rendering the page.

// The test preload registers happy-dom, whose timers return numbers. Vite calls `.unref()` on a
// `setTimeout` handle while it starts, so the build runs on the runtime's own globals.
beforeAll(() => GlobalRegistrator.unregister())
afterAll(() => GlobalRegistrator.register({ settings: { fetch: { disableSameOriginPolicy: true } } }))

// A real Astro project, next to this file so it resolves `astro`, and never the working directory.
let root = ''

afterEach(async () => {
	await rm(root, { recursive: true, force: true })
})

const BASE = `---
const { title } = Astro.props
---
<html>
<head><title>{title}</title></head>
<body><slot /></body>
</html>
`

const INDEX = `---
import Base from '../components/Base.astro'
---
<Base title="Home">
<h1>Hello world</h1>
</Base>
`

// The heading's text is a JavaScript template literal inside a template expression.
const TEMPLATE_LITERAL_INDEX = `---
import Base from '../components/Base.astro'
---
<Base title="Home">
<h1>{\`Hello world\`}</h1>
</Base>
`

async function createProject(index: string): Promise<void> {
	root = await mkdtemp(path.join(import.meta.dir, '.project-'))
	await mkdir(path.join(root, 'src/pages'), { recursive: true })
	await mkdir(path.join(root, 'src/components'), { recursive: true })
	await writeFile(path.join(root, 'src/components/Base.astro'), BASE)
	await writeFile(path.join(root, 'src/pages/index.astro'), index)
}

async function editHeading(originalValue: string, newValue: string): Promise<void> {
	const host = await createEditorHost({ root, fs: createNodeFs(root), parseAstro: parse, compileAstro: nodeCompileAstro })
	const file = path.join(root, 'src/pages/index.astro')
	await host.processPage(
		'/',
		`<html><head><title>Home</title></head><body><h1 data-astro-source-file="${file}" data-astro-source-loc="5:1">${
			escapeHtml(originalValue)
		}</h1></body></html>`,
	)
	const manifestResponse = await host.fetch(new Request('http://preview.test/index.json'))
	if (!manifestResponse) throw new Error('The host did not answer the manifest request')
	const manifest: { entries: Record<string, ManifestEntry> } = await manifestResponse.json()
	const heading = Object.values(manifest.entries).find(entry => entry.text === originalValue)
	if (!heading?.sourcePath || heading.sourceLine === undefined || heading.sourceSnippet === undefined) {
		throw new Error('The heading has no source location')
	}

	const change = {
		cmsId: heading.id,
		newValue,
		originalValue: heading.text,
		sourcePath: heading.sourcePath,
		sourceLine: heading.sourceLine,
		sourceSnippet: heading.sourceSnippet,
	}
	const saved = await host.fetch(
		new Request('http://preview.test/_nua/cms/update', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ changes: [change], meta: { source: 'test', url: 'http://preview.test/' } }),
		}),
	)
	expect(await saved?.json()).toEqual({ updated: 1 })
}

async function rendered(page: string): Promise<{ title: string | undefined; heading: string | undefined }> {
	// Parsed like any other element, so `<title>` text is decoded as a browser decodes it.
	const document = parseHtml(await readFile(path.join(root, 'dist', page, 'index.html'), 'utf-8'), { blockTextElements: {} })
	return { title: document.querySelector('title')?.text, heading: document.querySelector('h1')?.text }
}

describe('text with template syntax', () => {
	test('typed in the editor, or as the title of a created or duplicated page, builds and renders as typed', async () => {
		await createProject(INDEX)

		await editHeading('Hello world', 'Hello {world')

		// No `src/layouts`, so a page created without a layout is a whole document of its own.
		const core = createCmsCore(createNodeFs(root))
		const awkward = `Hi {there} <b c={ d "q" $& it's`
		expect(await core.createPage({ title: 'Hello {world', slug: 'standalone' })).toMatchObject({ success: true })
		expect(await core.createPage({ title: 'Hello {world', slug: 'with-layout', layoutPath: 'src/components/Base.astro' })).toMatchObject({
			success: true,
		})
		expect(await core.duplicatePage({ sourcePagePath: '/', slug: 'copy', title: awkward })).toMatchObject({ success: true })

		await build({ root, logLevel: 'error' })

		expect(await rendered('')).toEqual({ title: 'Home', heading: 'Hello {world' })
		expect(await rendered('standalone')).toEqual({ title: 'Hello {world', heading: 'Hello {world' })
		expect(await rendered('with-layout')).toEqual({ title: 'Hello {world', heading: 'Hello {world' })
		expect(await rendered('copy')).toEqual({ title: awkward, heading: awkward })
	}, 60_000)

	test('typed into a template literal, builds and renders as typed, and is edited again', async () => {
		await createProject(TEMPLATE_LITERAL_INDEX)

		// A backtick ends the literal, `${` opens an interpolation, a backslash starts an escape.
		const typed = 'Say `hi` to ${name} in C:\\new {x} <b>'
		await editHeading('Hello world', typed)
		const retyped = `${typed}!`
		await editHeading(typed, retyped)

		await build({ root, logLevel: 'error' })

		expect(await rendered('')).toEqual({ title: 'Home', heading: retyped })
	}, 60_000)
})
