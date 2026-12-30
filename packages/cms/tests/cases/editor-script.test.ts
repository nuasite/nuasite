import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'
import { editorBundleMiddleware, loadEditorBundle, resolveEditorScript } from '../../src/editor-script'
import { withTempDir } from '../utils/temp-directory'

describe('which editor script a dev page loads', () => {
	test('src wins over the environment, and the environment over the built editor', () => {
		const envSrc = 'https://cdn.example/env.js'
		expect(resolveEditorScript({ src: '/mine.js', envSrc, hasBundle: true })).toEqual({ from: 'elsewhere', url: '/mine.js' })
		expect(resolveEditorScript({ envSrc, hasBundle: true })).toEqual({ from: 'elsewhere', url: envSrc })
	})

	test('an installed package serves its own editor, at an address without an origin', () => {
		expect(resolveEditorScript({ hasBundle: true })).toEqual({ from: 'bundle', url: '/@nuasite/cms-editor.js' })
	})

	test('the address lies below the base, however the config writes it', () => {
		for (const base of ['/docs', '/docs/', 'docs']) {
			expect(resolveEditorScript({ base, hasBundle: true }).url).toBe('/docs/@nuasite/cms-editor.js')
		}
		expect(resolveEditorScript({ base: '/', hasBundle: true }).url).toBe('/@nuasite/cms-editor.js')
	})

	test('without a built editor the source is served', () => {
		expect(resolveEditorScript({ base: '/docs', hasBundle: false })).toEqual({ from: 'source', url: '/@nuasite/cms-editor.js' })
	})
})

withTempDir('the built editor on the dev server', (getCtx) => {
	let server: Server | undefined

	afterEach(async () => {
		await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve())
		server = undefined
	})

	async function serve(url: string, code: string): Promise<string> {
		const ctx = getCtx()
		await ctx.writeFile('dist/editor.js', code)
		const bundle = loadEditorBundle(ctx.tempDir)
		if (!bundle) throw new Error('the built editor was not found')
		const middleware = editorBundleMiddleware(url, bundle)
		server = createServer((req, res) => middleware(req, res, () => void res.writeHead(404).end('not handled')))
		await new Promise<void>(resolve => server?.listen(0, '127.0.0.1', resolve))
		const address = server.address()
		if (address === null || typeof address === 'string') throw new Error('expected a TCP address')
		return `http://127.0.0.1:${address.port}`
	}

	test('is sent as it is, with and without the base', async () => {
		const origin = await serve('/docs/@nuasite/cms-editor.js', 'export const a = "ř"')
		for (const path of ['/docs/@nuasite/cms-editor.js', '/@nuasite/cms-editor.js?hostOrigins=self']) {
			const response = await Bun.fetch(origin + path)
			expect(response.status).toBe(200)
			expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
			expect(await response.text()).toBe('export const a = "ř"')
		}
		expect((await Bun.fetch(`${origin}/other.js`)).status).toBe(404)
	})

	test('the browser checks it every time and downloads it again only when it changed', async () => {
		const url = `${await serve('/@nuasite/cms-editor.js', 'export {}')}/@nuasite/cms-editor.js`
		const first = await Bun.fetch(url)
		expect(first.headers.get('cache-control')).toBe('no-cache')
		const etag = first.headers.get('etag') ?? ''
		for (const known of [etag, `W/${etag}`]) {
			const again = await Bun.fetch(url, { headers: { 'if-none-match': known } })
			expect(again.status).toBe(304)
			expect(await again.text()).toBe('')
		}
		// What a browser holds from before an upgrade.
		expect((await Bun.fetch(url, { headers: { 'if-none-match': '"older"' } })).status).toBe(200)
	})

	test('a file replaced under a running server is not picked up', async () => {
		const ctx = getCtx()
		await ctx.writeFile('dist/editor.js', 'old')
		loadEditorBundle(ctx.tempDir)
		await ctx.writeFile('dist/editor.js', 'new')
		expect(loadEditorBundle(ctx.tempDir)?.body.toString()).toBe('old')
	})

	test('a package without a built editor has none', () => {
		expect(loadEditorBundle(join(getCtx().tempDir, 'nowhere'))).toBeUndefined()
	})
})
