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

	test('exits with an error on --host without an address', async () => {
		const { exitCode, stderr } = await startCli(['serve', '--port', '0', '--root', FIXTURE_ROOT, '--host'])
		expect(exitCode).not.toBe(0)
		expect(stderr).toContain('--host requires an address')
	}, 20_000)
})
