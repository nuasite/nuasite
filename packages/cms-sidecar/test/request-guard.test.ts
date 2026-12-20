import { describe, expect, test } from 'bun:test'
import { type GuardedRequest, guardRequests, isLoopbackAddress, readAllowedOrigins } from '../src/request-guard.ts'

/**
 * Plain request objects: the suite preloads happy-dom, whose `Request` follows browser rules and drops a
 * hand-set `Host` and `Origin`. A `Request` from `Bun.serve` keeps both; the CLI test covers the real one.
 */
interface FakeRequest extends GuardedRequest {
	multipart: boolean
}

/** A guarded handler that records whether the request got through. */
function guarded(host: string, allowedOrigins?: string[]) {
	const seen: FakeRequest[] = []
	const fetch = guardRequests<FakeRequest>(req => {
		seen.push(req)
		return new Response('ok')
	}, { host, allowedOrigins })
	return { fetch, seen }
}

/** A request as `Bun.serve` hands it over: its URL carries the host the client named. */
function request(method: string, headers: { host: string; origin?: string }, multipart = false): FakeRequest {
	const { host, origin } = headers
	return {
		url: `http://${host}/cms/v1/media`,
		method,
		headers: { get: name => (name.toLowerCase() === 'origin' ? origin ?? null : null) },
		multipart,
	}
}

const multipart = () => true

describe('Host, while listening on loopback', () => {
	test('a loopback host passes, with or without a port', async () => {
		for (const host of ['127.0.0.1:4400', 'localhost:4400', '[::1]:4400', 'LOCALHOST', '127.0.0.1']) {
			const { fetch, seen } = guarded('127.0.0.1')
			expect((await fetch(request('GET', { host }))).status).toBe(200)
			expect(seen).toHaveLength(1)
		}
	})

	test('any other host is refused before the handler runs: a DNS-rebinding page names its own domain', async () => {
		for (const host of ['attacker.example:4400', 'attacker.example', 'foo.localhost:4400', '127.0.0.1.attacker.example']) {
			const { fetch, seen } = guarded('127.0.0.1')
			const res = await fetch(request('GET', { host }))
			expect(res.status).toBe(403)
			expect(await res.json()).toMatchObject({ code: 'forbidden' })
			expect(seen).toHaveLength(0)
		}
	})

	test('the check is on for every loopback bind address', async () => {
		for (const bind of ['127.0.0.1', '127.0.0.2', 'localhost', '::1']) {
			const { fetch } = guarded(bind)
			expect((await fetch(request('GET', { host: 'attacker.example' }))).status).toBe(403)
		}
	})
})

describe('Host, while listening on another address', () => {
	test('a proxy may name any host', async () => {
		const { fetch, seen } = guarded('0.0.0.0')
		expect((await fetch(request('GET', { host: '4400-sandbox.example.dev' }))).status).toBe(200)
		expect(seen).toHaveLength(1)
	})
})

describe('Origin on writes', () => {
	test('a cross-site multipart upload is refused before the handler runs', async () => {
		const { fetch, seen } = guarded('127.0.0.1')
		const res = await fetch(request('POST', { host: '127.0.0.1:4400', origin: 'https://attacker.example' }, multipart()))
		expect(res.status).toBe(403)
		expect(await res.json()).toMatchObject({ code: 'forbidden', error: 'Origin https://attacker.example may not write here' })
		expect(seen).toHaveLength(0)
	})

	test('every write method is checked, and an opaque null origin is refused', async () => {
		for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
			const { fetch } = guarded('127.0.0.1')
			expect((await fetch(request(method, { host: '127.0.0.1:4400', origin: 'https://attacker.example' }))).status).toBe(403)
			expect((await fetch(request(method, { host: '127.0.0.1:4400', origin: 'null' }))).status).toBe(403)
		}
	})

	test("the server's own origin may write, over http or https", async () => {
		for (const [host, origin] of [['127.0.0.1:4400', 'http://127.0.0.1:4400'], ['localhost:4400', 'https://localhost:4400']] as const) {
			const { fetch, seen } = guarded('127.0.0.1')
			expect((await fetch(request('POST', { host, origin }, multipart()))).status).toBe(200)
			expect(seen).toHaveLength(1)
		}
	})

	test('a page on the same host but another port is another origin', async () => {
		const { fetch } = guarded('127.0.0.1')
		expect((await fetch(request('POST', { host: '127.0.0.1:4400', origin: 'http://127.0.0.1:3000' }))).status).toBe(403)
	})

	test('an allowed origin may write through a proxy that names another host', async () => {
		const { fetch, seen } = guarded('0.0.0.0', ['https://app.example.com/'])
		const res = await fetch(request('POST', { host: '4400-sandbox.example.dev', origin: 'https://app.example.com' }, multipart()))
		expect(res.status).toBe(200)
		expect(seen).toHaveLength(1)
		expect((await fetch(request('POST', { host: '4400-sandbox.example.dev', origin: 'https://other.example.com' }))).status).toBe(403)
	})

	test('a write without Origin is not from a browser page and passes', async () => {
		const { fetch, seen } = guarded('127.0.0.1')
		expect((await fetch(request('POST', { host: '127.0.0.1:4400' }, multipart()))).status).toBe(200)
		expect(seen).toHaveLength(1)
	})

	test('a read is not checked for Origin: without CORS headers the page cannot read the answer', async () => {
		const { fetch } = guarded('127.0.0.1')
		expect((await fetch(request('GET', { host: '127.0.0.1:4400', origin: 'https://attacker.example' }))).status).toBe(200)
	})
})

describe('configuration', () => {
	test('isLoopbackAddress', () => {
		for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1']) expect(isLoopbackAddress(host)).toBe(true)
		for (const host of ['0.0.0.0', '::', '192.168.1.10', 'example.com', '127.0.0.1.example.com']) expect(isLoopbackAddress(host)).toBe(false)
	})

	test('readAllowedOrigins merges the flag and the env, normalized', () => {
		expect(readAllowedOrigins('https://a.example.com/, http://localhost:3000', 'https://B.example.com')).toEqual([
			'https://a.example.com',
			'http://localhost:3000',
			'https://b.example.com',
		])
		expect(readAllowedOrigins(undefined, undefined)).toEqual([])
		expect(readAllowedOrigins(undefined, ' , ')).toEqual([])
	})

	test('readAllowedOrigins refuses what is not an http(s) origin', () => {
		for (const bad of ['app.example.com', 'ftp://example.com', 'null', 'file:///etc']) {
			expect(() => readAllowedOrigins(bad, undefined)).toThrow('Not an origin')
		}
	})
})
