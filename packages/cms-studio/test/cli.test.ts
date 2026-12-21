import { expect, test } from 'bun:test'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(__dirname, '..', 'src', 'cli.ts')
// Read-only here: the only write the test sends is refused before it reaches the media adapter.
const FIXTURE_ROOT = path.join(__dirname, '..', '..', 'cms-sidecar', 'test', 'fixtures', 'sample-project')

/** Start the CLI and wait for the line that names its address. */
async function startStudio(): Promise<{ proc: ReturnType<typeof Bun.spawn>; port: number }> {
	const proc = Bun.spawn(['bun', CLI, '--port', '0', '--root', FIXTURE_ROOT], { stdout: 'pipe', stderr: 'pipe' })
	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
	const decoder = new TextDecoder()
	let buffered = ''
	for (;;) {
		const { value, done } = await reader.read()
		if (done) throw new Error(`cms-studio exited before it listened: ${await new Response(proc.stderr as ReadableStream<Uint8Array>).text()}`)
		buffered += decoder.decode(value, { stream: true })
		const match = /admin \+ API on http:\/\/127\.0\.0\.1:(\d+)/.exec(buffered)
		if (match) return { proc, port: Number(match[1]) }
	}
}

/**
 * Send a hand-written HTTP request to 127.0.0.1 and return the status line of the answer. The suite preloads
 * happy-dom, whose `fetch` follows browser rules (no `Host` of our choosing, its own `Origin`).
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

const getRequest = (host: string) => `GET /cms/v1/project HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`

function uploadRequest(host: string, origin: string): string {
	const boundary = 'studio-guard-boundary'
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

test('cms-studio listens on 127.0.0.1 behind the request guard', async () => {
	const { proc, port } = await startStudio()
	try {
		expect(await rawStatusLine(port, uploadRequest(`127.0.0.1:${port}`, 'https://attacker.example'))).toStartWith('HTTP/1.1 403')
		expect(await rawStatusLine(port, getRequest(`attacker.example:${port}`))).toStartWith('HTTP/1.1 403')
		expect(await rawStatusLine(port, getRequest(`localhost:${port}`))).toStartWith('HTTP/1.1 200')
	} finally {
		proc.kill()
		await proc.exited
	}
}, 20_000)
