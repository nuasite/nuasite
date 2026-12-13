import { describe, expect, test } from 'bun:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { handleCmsApiRoute, type RouteContext } from '../../src/handlers/api-routes'
import {
	handleCors,
	isForeignNodeRequest,
	isForeignOrigin,
	isJsonContentType,
	nodeRequestHost,
	parseJsonBody,
	RequestRefusedError,
} from '../../src/handlers/request-utils'
import { ADMIN_API_PREFIX, type AdminViteServerLike, createLocalAdminMiddleware } from '../../src/local-admin'

function nodeRequest(method: string, url: string, headers: IncomingMessage['headers'], body = ''): IncomingMessage {
	const req = Readable.from([Buffer.from(body)]) as IncomingMessage
	req.method = method
	req.url = url
	req.headers = headers
	return req
}

function nodeResponse() {
	const sent: { status?: number; headers?: Record<string, string>; body?: string } = {}
	const res = {
		writeHead(status: number, headers?: Record<string, string>) {
			sent.status = status
			sent.headers = headers
			return res
		},
		end(body?: string | Buffer) {
			sent.body = body === undefined ? '' : String(body)
		},
	}
	return { res: res as unknown as ServerResponse, sent }
}

describe('local admin sidecar mount', () => {
	type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void

	function adminMount(): Middleware {
		const middlewares: Middleware[] = []
		const server: AdminViteServerLike = {
			middlewares: { use: (mw: Middleware) => void middlewares.push(mw) },
			transformIndexHtml: async (_url: string, html: string) => html,
		} as unknown as AdminViteServerLike
		createLocalAdminMiddleware(server, { contentDir: 'src/content', componentDirs: [], maxUploadSize: 1024, entryModuleId: '/admin.js' })
		return middlewares[0]!
	}

	/** A response that records what the middleware wrote, through `writeHead` or `statusCode`. */
	function recordingResponse() {
		const sent: { status?: number; body?: string } = {}
		const res = {
			statusCode: 200,
			setHeader() {},
			writeHead(status: number) {
				sent.status = status
				return res
			},
			end(body?: string) {
				sent.status ??= res.statusCode
				sent.body = body ?? ''
			},
		}
		return { res: res as unknown as ServerResponse, sent }
	}

	test('a write from a page of another site is refused before the sidecar is loaded', () => {
		const { res, sent } = recordingResponse()
		const req = nodeRequest('POST', `${ADMIN_API_PREFIX}/cms/v1/collections/blog/entries`, {
			host: 'localhost:4321',
			origin: 'https://elsewhere.example',
			'content-type': 'text/plain',
		})
		adminMount()(req, res, () => {
			throw new Error('passed on')
		})
		expect(sent.status).toBe(403)
	})

	test('a preflight from another site is refused', () => {
		const { res, sent } = recordingResponse()
		const headers = { host: 'localhost:4321', origin: 'https://elsewhere.example' }
		const req = nodeRequest('OPTIONS', `${ADMIN_API_PREFIX}/cms/v1/collections/blog/entries`, headers)
		adminMount()(req, res, () => {
			throw new Error('passed on')
		})
		expect(sent.status).toBe(403)
	})
})

describe('isForeignOrigin', () => {
	test("an origin of the request's own host, or of the host a proxy forwarded, is not foreign", () => {
		expect(isForeignOrigin('http://localhost:4321', 'localhost:4321')).toBe(false)
		expect(isForeignOrigin('http://LOCALHOST:4321', 'localhost:4321')).toBe(false)
		expect(isForeignOrigin('https://preview.example', 'localhost:4321', 'preview.example')).toBe(false)
		expect(isForeignOrigin('https://preview.example', 'localhost:4321', 'preview.example, inner.example')).toBe(false)
	})

	test('a default port counts as no port, on either side; any other port must match', () => {
		expect(isForeignOrigin('https://site.example', 'localhost:4321', 'site.example:443')).toBe(false)
		expect(isForeignOrigin('https://site.example:443', 'localhost:4321', 'site.example')).toBe(false)
		expect(isForeignOrigin('http://site.example', 'site.example:80')).toBe(false)
		expect(isForeignOrigin('https://site.example:8443', 'localhost:4321', 'site.example')).toBe(true)
	})

	test('a request with no Origin does not come from a page', () => {
		expect(isForeignOrigin(undefined, 'localhost:4321')).toBe(false)
		expect(isForeignOrigin(null, 'localhost:4321')).toBe(false)
	})

	test('another host, another port, an opaque origin or garbage is foreign', () => {
		expect(isForeignOrigin('https://elsewhere.example', 'localhost:4321')).toBe(true)
		expect(isForeignOrigin('http://localhost:9999', 'localhost:4321')).toBe(true)
		expect(isForeignOrigin('null', 'localhost:4321')).toBe(true)
		expect(isForeignOrigin('not a url', 'localhost:4321')).toBe(true)
		expect(isForeignOrigin('http://localhost:4321', undefined)).toBe(true)
	})
})

describe('isJsonContentType', () => {
	test('accepts JSON with or without parameters, and +json types', () => {
		expect(isJsonContentType('application/json')).toBe(true)
		expect(isJsonContentType('Application/JSON; charset=utf-8')).toBe(true)
		expect(isJsonContentType('application/merge-patch+json')).toBe(true)
	})

	test('refuses the types a page can send without a preflight, and a missing type', () => {
		const types = ['text/plain', 'text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', '', undefined]
		for (const type of types) expect(isJsonContentType(type)).toBe(false)
	})
})

describe('dev server requests (Node)', () => {
	test('a preflight from another site is refused, one from the dev server itself names its own origin', () => {
		const foreign = nodeResponse()
		const foreignRequest = nodeRequest('OPTIONS', '/_nua/cms/update', { host: 'localhost:4321', origin: 'https://elsewhere.example' })
		expect(handleCors(foreignRequest, foreign.res)).toBe(true)
		expect(foreign.sent.status).toBe(403)
		expect(foreign.sent.headers?.['Access-Control-Allow-Origin']).toBeUndefined()

		const own = nodeResponse()
		handleCors(nodeRequest('OPTIONS', '/_nua/cms/update', { host: 'localhost:4321', origin: 'http://localhost:4321' }), own.res)
		expect(own.sent.status).toBe(204)
		expect(own.sent.headers?.['Access-Control-Allow-Origin']).toBe('http://localhost:4321')
	})

	test('a write from another site is refused before any route runs', async () => {
		const { res, sent } = nodeResponse()
		const headers = { host: 'localhost:4321', origin: 'https://elsewhere.example', 'content-type': 'text/plain' }
		const req = nodeRequest('POST', '/_nua/cms/update', headers, '{}')
		// No dependencies: a route reached here would throw.
		await handleCmsApiRoute({ req, res, route: 'update' } as unknown as RouteContext)
		expect(sent.status).toBe(403)
	})

	test('on HTTP/2 (an HTTPS dev server) the own host is :authority, as Host is not filled in', () => {
		const own = nodeRequest('POST', '/_nua/cms/update', { ':authority': 'localhost:4321', origin: 'https://localhost:4321' })
		expect(isForeignNodeRequest(own)).toBe(false)
		expect(nodeRequestHost(own)).toBe('localhost:4321')
		const foreign = nodeRequest('POST', '/_nua/cms/update', { ':authority': 'localhost:4321', origin: 'https://elsewhere.example' })
		expect(isForeignNodeRequest(foreign)).toBe(true)
	})

	test('parseJsonBody refuses a body not sent as JSON, and invalid JSON', async () => {
		const plain = parseJsonBody(nodeRequest('POST', '/', { 'content-type': 'text/plain' }, '{}'))
		await expect(plain).rejects.toBeInstanceOf(RequestRefusedError)
		await expect(plain).rejects.toMatchObject({ status: 415 })
		await expect(parseJsonBody(nodeRequest('POST', '/', { 'content-type': 'application/json' }, '{'))).rejects.toMatchObject({ status: 400 })
		expect(await parseJsonBody<unknown>(nodeRequest('POST', '/', { 'content-type': 'application/json' }, '{"a":1}'))).toEqual({ a: 1 })
	})
})
