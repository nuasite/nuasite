import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import { getProjectRoot, resetProjectRoot, setProjectRoot } from '../../src/config'
import { createDevMiddleware } from '../../src/dev-middleware'
import { ManifestWriter } from '../../src/manifest-writer'
import type { CmsMarkerOptions } from '../../src/types'
import { defaultMockConfig } from '../utils/mocks'

/** The wire name a host sends; spelled out, since a host in another repository sends it literally. */
const READ_ONLY = { 'x-nua-read-only': '1' }

const SECRET = 'outside-the-root-secret'

const config: Required<CmsMarkerOptions> = {
	...defaultMockConfig,
	manifestFile: 'cms-manifest.json',
	seo: {},
}

let base: string
let root: string
let outside: string
let server: ViteDevServer
let port: number

/** A GET with the path sent as it is: `fetch` would resolve its dot segments before Vite saw them. */
function get(rawPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const request = http.request({ host: '127.0.0.1', port, path: rawPath, headers }, response => {
			let body = ''
			response.setEncoding('utf8')
			response.on('data', chunk => {
				body += chunk
			})
			response.on('end', () => resolve({ status: response.statusCode ?? 0, body }))
		})
		request.on('error', reject)
		request.end()
	})
}

beforeAll(async () => {
	base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cms-read-only-')))
	root = path.join(base, 'site')
	outside = path.join(base, 'shared')
	await fs.mkdir(path.join(root, 'src'), { recursive: true })
	await fs.mkdir(outside, { recursive: true })
	await fs.writeFile(path.join(root, 'index.html'), '<html><body>site</body></html>')
	await fs.writeFile(path.join(root, 'src', 'page.ts'), 'export const page = "in the root"\n')
	await fs.writeFile(path.join(root, 'data.json'), '{"own":"file"}')
	await fs.writeFile(path.join(outside, 'secret.ts'), `export const secret = "${SECRET}"\n`)
	await fs.writeFile(path.join(outside, 'hero.png'), 'not really a png')
	await fs.mkdir(path.join(outside, 'lib'))
	await fs.writeFile(path.join(outside, 'lib', 'index.ts'), `export const lib = "${SECRET}"\n`)

	const manifestWriter = new ManifestWriter('cms-manifest.json')
	manifestWriter.addPage('/about', {}, {})
	setProjectRoot(root)
	server = await createServer({
		root,
		configFile: false,
		logLevel: 'silent',
		appType: 'custom',
		server: { host: '127.0.0.1', port: 0, fs: { allow: [base] }, ws: false },
		optimizeDeps: { noDiscovery: true, include: [] },
		plugins: [{
			name: 'cms-dev-middleware',
			configureServer(vite) {
				createDevMiddleware(vite, config, manifestWriter, {}, { value: 0 }, { maxUploadSize: 1024 })
			},
		}],
	})
	await server.listen()
	const address = server.httpServer?.address()
	if (address === null || address === undefined || typeof address === 'string') throw new Error('The dev server has no port')
	port = address.port
})

afterAll(async () => {
	await server.close()
	resetProjectRoot()
	await fs.rm(base, { recursive: true, force: true })
})

describe('dev middleware: a read-only request', () => {
	test('the project root is the one the middleware guards', () => {
		expect(getProjectRoot()).toBe(root)
	})

	test('an editor gets the page and the global manifest', async () => {
		const page = await get('/about.json')
		expect(page.status).toBe(200)
		expect(JSON.parse(page.body).page).toBe('/about')
		expect((await get('/cms-manifest.json')).status).toBe(200)
	})

	test("gets neither manifest, and the site's own .json files still load", async () => {
		expect((await get('/about.json', READ_ONLY)).body).not.toContain('"page"')
		expect((await get('/cms-manifest.json', READ_ONLY)).body).not.toContain('componentDefinitions')
		const own = await get('/data.json', READ_ONLY)
		expect(own.status).toBe(200)
		expect(own.body).toContain('"own"')
	})

	test('an editor reads a file outside the root', async () => {
		expect((await get(`/@fs${outside}/secret.ts`)).body).toContain(SECRET)
	})

	test.each([
		'/@fs{outside}/secret.ts',
		'/@fs{outside}/secret.ts?import',
		'/@id//@fs{outside}/secret.ts',
		'{outside}/secret.ts',
		'{outside}/secret.ts?import',
		'{outside}/secret',
		'/@id/{outside}/secret?import',
		'{outside}/lib',
		'//@fs{outside}/secret.ts',
		'/src/../../shared/secret.ts',
		'/src/%2e%2e/%2e%2e/shared/secret.ts',
	])('gets no file outside the root at %s', async template => {
		const response = await get(template.replace('{outside}', outside), READ_ONLY)
		expect({ status: response.status, leaked: response.body.includes(SECRET) }).toEqual({ status: 403, leaked: false })
	})

	test('an editor gets what Vite completes an extension-less path to', async () => {
		expect((await get(`${outside}/secret`)).body).toContain(SECRET)
		expect((await get(`${outside}/lib`)).body).toContain(SECRET)
	})

	test("still loads an image outside the root: Astro dev serves an imported image's `.src` from /@fs/", async () => {
		const image = await get(`/@fs${outside}/hero.png?origWidth=800&origHeight=600&origFormat=png`, READ_ONLY)
		expect(image.status).toBe(200)
	})

	test('a page route that names a host directory Vite may not serve goes on to the site', async () => {
		expect((await get('/home', READ_ONLY)).status).not.toBe(403)
	})

	test('still loads a module in the root', async () => {
		const module = await get('/src/page.ts', READ_ONLY)
		expect(module.status).toBe(200)
		expect(module.body).toContain('in the root')
	})
})
