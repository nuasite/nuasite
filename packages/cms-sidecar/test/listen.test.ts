import { describe, expect, test } from 'bun:test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HOST, formatHostPort, readHost } from '../src/listen.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(__dirname, '..', 'src', 'cli.ts')
const FIXTURE_ROOT = path.join(__dirname, 'fixtures', 'sample-project')
/** The ready line a service runtime waits for. */
const READY = /cms-sidecar listening on .*:\d+/

describe('readHost', () => {
	test('defaults to loopback', () => {
		expect(DEFAULT_HOST).toBe('127.0.0.1')
		expect(readHost([])).toBe('127.0.0.1')
		expect(readHost(['--port', '4321', '--root', '/site'])).toBe('127.0.0.1')
	})

	test('takes --host <address> and --host=<address>', () => {
		expect(readHost(['--port', '4321', '--host', '0.0.0.0'])).toBe('0.0.0.0')
		expect(readHost(['--host=::'])).toBe('::')
	})

	test('drops URL brackets around an IPv6 address, so the printed URL is not double-bracketed', () => {
		expect(readHost(['--host', '[::1]'])).toBe('::1')
		expect(formatHostPort(readHost(['--host=[::1]']), 4400)).toBe('[::1]:4400')
		expect(() => readHost(['--host', '[]'])).toThrow('--host requires an address')
	})

	test('refuses a --host with no address instead of falling back', () => {
		expect(() => readHost(['--host'])).toThrow('--host requires an address')
		expect(() => readHost(['--host', '--port', '4321'])).toThrow('--host requires an address')
		expect(() => readHost(['--host='])).toThrow('--host requires an address')
	})
})

test('formatHostPort brackets an IPv6 address', () => {
	expect(formatHostPort('127.0.0.1', 4321)).toBe('127.0.0.1:4321')
	expect(formatHostPort('::1', 4321)).toBe('[::1]:4321')
})

interface Started {
	proc: ReturnType<typeof Bun.spawn>
	line?: string
	exitCode?: number
	stderr: string
}

/** Start the CLI and return its first stdout line, or its exit code when it ends first. */
async function startCli(args: string[]): Promise<Started> {
	const proc = Bun.spawn(['bun', CLI, ...args], { stdout: 'pipe', stderr: 'pipe' })
	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
	const decoder = new TextDecoder()
	let buffered = ''
	for (;;) {
		const { value, done } = await reader.read()
		if (done) {
			const exitCode = await proc.exited
			return { proc, exitCode, stderr: await new Response(proc.stderr as ReadableStream<Uint8Array>).text() }
		}
		buffered += decoder.decode(value, { stream: true })
		const newline = buffered.indexOf('\n')
		if (newline !== -1) return { proc, line: buffered.slice(0, newline), stderr: '' }
	}
}

/**
 * Send a hand-written HTTP request to 127.0.0.1 and return the status line of the answer. The suite preloads
 * happy-dom, whose `fetch` follows browser rules (no `Host` of our choosing, its own `Origin`), so the requests
 * a browser page would send are written by hand.
 */
function rawStatusLine(port: number, request: string): Promise<string> {
	return new Promise((resolve, reject) => {
		let received = ''
		Bun.connect({
			hostname: '127.0.0.1',
			port,
			socket: {
				open(socket) {
					socket.write(request)
				},
				data(_socket, chunk) {
					received += new TextDecoder().decode(chunk)
				},
				close() {
					resolve(received.split('\r\n')[0] ?? '')
				},
				error(_socket, err) {
					reject(err)
				},
			},
		}).catch(reject)
	})
}

const healthRequest = (host: string) => `GET /health HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`

/** The multipart media upload a form on any site can post without a CORS preflight. */
function uploadRequest(host: string, origin: string): string {
	const boundary = 'guard-test-boundary'
	const body = [
		`--${boundary}`,
		'Content-Disposition: form-data; name="file"; filename="x.svg"',
		'Content-Type: image/svg+xml',
		'',
		'<svg/>',
		`--${boundary}--`,
		'',
	].join('\r\n')
	const head = [
		'POST /cms/v1/media HTTP/1.1',
		`Host: ${host}`,
		`Origin: ${origin}`,
		`Content-Type: multipart/form-data; boundary=${boundary}`,
		`Content-Length: ${body.length}`,
		'Connection: close',
	]
	return `${head.join('\r\n')}\r\n\r\n${body}`
}

describe('cms-sidecar serve', () => {
	test('listens on 127.0.0.1 by default, prints the ready line, and ignores a flag it does not know', async () => {
		const { proc, line } = await startCli(['serve', '--port', '0', '--root', FIXTURE_ROOT, '--some-future-flag', 'x'])
		try {
			expect(line).toMatch(READY)
			const match = /listening on 127\.0\.0\.1:(\d+)$/.exec(line ?? '')
			expect(match).not.toBeNull()
			const res = await fetch(`http://127.0.0.1:${match![1]}/health`)
			expect(res.status).toBe(200)
			expect(await res.json()).toMatchObject({ ok: true })
		} finally {
			proc.kill()
			await proc.exited
		}
	}, 20_000)

	test('refuses a cross-site media upload, and lets its own origin through', async () => {
		const { proc, line } = await startCli(['serve', '--port', '0', '--root', FIXTURE_ROOT])
		try {
			const port = Number(/:(\d+)$/.exec(line ?? '')![1])
			const own = `127.0.0.1:${port}`
			expect(await rawStatusLine(port, uploadRequest(own, 'https://attacker.example'))).toStartWith('HTTP/1.1 403')
			// Past the guard: whatever the media adapter answers, it is not the guard's 403.
			expect(await rawStatusLine(port, uploadRequest(own, `http://${own}`))).not.toStartWith('HTTP/1.1 403')

			// A DNS-rebinding page reaches 127.0.0.1 but names its own domain.
			expect(await rawStatusLine(port, healthRequest(`attacker.example:${port}`))).toStartWith('HTTP/1.1 403')
			expect(await rawStatusLine(port, healthRequest(`localhost:${port}`))).toStartWith('HTTP/1.1 200')
		} finally {
			proc.kill()
			await proc.exited
		}
	}, 20_000)

	test('exits with an error on --host without an address', async () => {
		const { exitCode, stderr } = await startCli(['serve', '--port', '0', '--root', FIXTURE_ROOT, '--host'])
		expect(exitCode).not.toBe(0)
		expect(stderr).toContain('--host requires an address')
	}, 20_000)
})
