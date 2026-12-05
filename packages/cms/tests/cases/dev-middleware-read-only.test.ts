import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import fs from 'node:fs/promises'
import net from 'node:net'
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

/** Decodes a `Transfer-Encoding: chunked` body; chunk sizes count bytes. */
function unchunk(body: Buffer): Buffer {
	const chunks: Buffer[] = []
	let offset = 0
	while (offset < body.length) {
		const lineEnd = body.indexOf('\r\n', offset)
		const size = Number.parseInt(body.subarray(offset, lineEnd).toString('latin1'), 16)
		if (!(size > 0)) break
		chunks.push(body.subarray(lineEnd + 2, lineEnd + 2 + size))
		offset = lineEnd + 2 + size + 2
	}
	return Buffer.concat(chunks)
}

/** The status and body of a complete HTTP/1.1 response, or null while bytes are missing. */
function parseResponse(response: Buffer, ended: boolean): { status: number; body: string } | null {
	const headerEnd = response.indexOf('\r\n\r\n')
	if (headerEnd === -1) return null
	const head = response.subarray(0, headerEnd).toString('latin1')
	const body = response.subarray(headerEnd + 4)
	const status = Number(head.split(' ')[1])
	const length = /^content-length:\s*(\d+)$/im.exec(head)?.[1]
	if (length !== undefined) return body.length >= Number(length) ? { status, body: body.subarray(0, Number(length)).toString('utf8') } : null
	if (/^transfer-encoding:\s*chunked$/im.test(head)) {
		return body.indexOf('0\r\n\r\n') === 0 || body.includes('\r\n0\r\n\r\n') ? { status, body: unchunk(body).toString('utf8') } : null
	}
	return ended ? { status, body: body.toString('utf8') } : null
}

/**
 * A GET with the path sent as it is, written to the socket: `fetch`, and the `node:http` client of Bun 1.3,
 * resolve dot segments (encoded ones too) before Vite sees them. The server may keep the socket open, so the
 * response ends at its length, not at the close.
 */
function get(rawPath: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const lines = [`GET ${rawPath} HTTP/1.1`, 'Host: 127.0.0.1', 'Connection: close']
		for (const [name, value] of Object.entries(headers)) lines.push(`${name}: ${value}`)
		const socket = net.connect(port, '127.0.0.1', () => socket.write(`${lines.join('\r\n')}\r\n\r\n`))
		let received = Buffer.alloc(0)
		const settle = (ended: boolean) => {
			const response = parseResponse(received, ended)
			if (response !== null) {
				socket.destroy()
				resolve(response)
			} else if (ended) {
				reject(new Error(`Incomplete response to ${rawPath}`))
			}
		}
		socket.on('data', chunk => {
			received = Buffer.concat([received, typeof chunk === 'string' ? Buffer.from(chunk) : chunk])
			settle(false)
		})
		socket.on('end', () => settle(true))
		socket.on('error', reject)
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
