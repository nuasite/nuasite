import type { IncomingMessage, ServerResponse } from 'node:http'

/** Maximum request body size: 10 MB */
const MAX_BODY_SIZE = 10 * 1024 * 1024

/** Thrown by readBody when the streamed body exceeds the configured limit.
 *  Lets callers distinguish "client sent too much" from transport errors. */
export class BodyTooLargeError extends Error {
	readonly maxSize: number

	constructor(maxSize: number) {
		super(`Request body exceeds maximum size of ${maxSize} bytes`)
		this.maxSize = maxSize
		this.name = 'BodyTooLargeError'
	}
}

export function readBody(req: IncomingMessage, maxSize: number = MAX_BODY_SIZE): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []
		let totalSize = 0
		req.on('data', (chunk: Buffer) => {
			totalSize += chunk.length
			if (totalSize > maxSize) {
				req.destroy()
				reject(new BodyTooLargeError(maxSize))
				return
			}
			chunks.push(chunk)
		})
		req.on('end', () => resolve(Buffer.concat(chunks)))
		req.on('error', reject)
	})
}

/** The JSON body of a Node request, refused like {@link parseJsonRequest} unless its `Content-Type` says JSON. */
export async function parseJsonBody<T>(req: IncomingMessage): Promise<T> {
	if (!isJsonContentType(firstHeader(req.headers['content-type']))) throw new RequestRefusedError('Content-Type must be application/json', 415)
	const buf = await readBody(req)
	try {
		return JSON.parse(buf.toString('utf-8')) as T
	} catch {
		throw new RequestRefusedError('Invalid JSON in request body', 400)
	}
}

export interface ParsedFile {
	buffer: Buffer
	filename: string
	contentType: string
}

/**
 * Minimal multipart/form-data parser.
 * Extracts the first file part from the request body.
 */
export function parseMultipartFile(body: Buffer, contentTypeHeader: string): ParsedFile | null {
	const boundaryMatch = contentTypeHeader.match(/boundary=(?:"([^"]+)"|([^\s;]+))/)
	if (!boundaryMatch) return null
	const boundary = boundaryMatch[1] ?? boundaryMatch[2]!

	const boundaryBuf = Buffer.from(`--${boundary}`)
	const crlfcrlf = Buffer.from('\r\n\r\n')

	// Find parts by splitting on the boundary buffer
	let offset = 0
	while (offset < body.length) {
		const partStart = body.indexOf(boundaryBuf, offset)
		if (partStart === -1) break

		const contentStart = partStart + boundaryBuf.length
		// Skip the \r\n after the boundary
		const afterBoundary = contentStart
		if (body[afterBoundary] === 0x2d && body[afterBoundary + 1] === 0x2d) {
			// End boundary (--boundary--)
			break
		}

		const nextBoundary = body.indexOf(boundaryBuf, contentStart)
		if (nextBoundary === -1) break

		// Extract the part between this boundary and the next
		// Skip leading \r\n after boundary line
		let partContentStart = contentStart
		if (body[partContentStart] === 0x0d && body[partContentStart + 1] === 0x0a) {
			partContentStart += 2
		}

		// Find header/body separator (\r\n\r\n)
		const headerEnd = body.indexOf(crlfcrlf, partContentStart)
		if (headerEnd === -1 || headerEnd >= nextBoundary) {
			offset = nextBoundary
			continue
		}

		// Headers are ASCII-safe, read as utf-8
		const headerSection = body.slice(partContentStart, headerEnd).toString('utf-8')

		// Body is raw binary data between header end and next boundary (minus trailing \r\n)
		const bodyStart = headerEnd + 4
		let bodyEnd = nextBoundary
		// Remove trailing \r\n before the next boundary
		if (bodyEnd >= 2 && body[bodyEnd - 2] === 0x0d && body[bodyEnd - 1] === 0x0a) {
			bodyEnd -= 2
		}

		// Check if this is a file part
		const dispositionMatch = headerSection.match(/Content-Disposition:\s*form-data;[\s\S]*?filename="([^"]*)"/)
		if (!dispositionMatch) {
			offset = nextBoundary
			continue
		}

		// Sanitize filename: strip path separators and dots prefix to prevent traversal
		const rawFilename = dispositionMatch[1] ?? 'upload'
		const filename = rawFilename.replace(/[/\\]/g, '_').replace(/^\.+/, '') || 'upload'
		const ctMatch = headerSection.match(/Content-Type:\s*(\S+)/)
		const contentType = ctMatch?.[1] ?? 'application/octet-stream'

		return {
			buffer: body.slice(bodyStart, bodyEnd),
			filename,
			contentType,
		}
	}

	return null
}

/** A request refused before any route runs, with the status to answer it with. */
export class RequestRefusedError extends Error {
	readonly status: number

	constructor(message: string, status: number) {
		super(message)
		this.status = status
		this.name = 'RequestRefusedError'
	}
}

/** Methods that only read, and the preflight. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Whether `method` may change something. */
export function isWriteMethod(method: string | undefined): boolean {
	return !READ_METHODS.has((method ?? 'GET').toUpperCase())
}

/** Whether a `Content-Type` names JSON: `application/json` (with parameters or without) or an `application/*+json` type. */
export function isJsonContentType(contentType: string | null | undefined): boolean {
	const essence = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
	return essence === 'application/json' || /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(essence)
}

/**
 * Whether a browser page of another site sent the request: its `Origin` names a host other than
 * the one the request was addressed to (`host`) and the one a proxy in front of the dev server
 * forwarded (`X-Forwarded-Host`). A request without `Origin` does not come from a page, since a
 * browser sends it with every write; `Origin: null` (a sandboxed frame, a local file) is foreign.
 * The default ports (`:80`, `:443`) count as no port; any other port must match.
 *
 * `X-Forwarded-Host` can be trusted only because a page cannot send it without a preflight, and
 * {@link handleCors} refuses a preflight from another site. That holds while the CMS and notes
 * middlewares are registered before Vite's own CORS middleware (they are, from
 * `astro:server:setup`), which would let a preflight from any `localhost` port through.
 */
export function isForeignOrigin(origin: string | null | undefined, host: string | null | undefined, forwardedHost?: string | null): boolean {
	if (origin === undefined || origin === null) return false
	let originHost: string
	try {
		originHost = withoutDefaultPort(new URL(origin).host)
	} catch {
		return true
	}
	if (!originHost) return true
	const own = [host, forwardedHost?.split(',')[0]].filter((value): value is string => !!value?.trim()).map(withoutDefaultPort)
	return !own.includes(originHost)
}

function withoutDefaultPort(host: string): string {
	return host.trim().toLowerCase().replace(/:(80|443)$/, '')
}

/**
 * The host a Node request was addressed to: `Host`, or on HTTP/2 (an HTTPS dev server) the
 * `:authority` pseudo-header, since Node's compatibility request does not fill in `Host`.
 */
export function nodeRequestHost(req: IncomingMessage): string | undefined {
	return req.headers.host ?? firstHeader(req.headers[':authority'])
}

/** {@link isForeignOrigin} for a Node request. */
export function isForeignNodeRequest(req: IncomingMessage): boolean {
	return isForeignOrigin(req.headers.origin, nodeRequestHost(req), firstHeader(req.headers['x-forwarded-host']))
}

/** {@link isForeignOrigin} for a Fetch request: its own host is the one in its URL. */
export function isForeignRequest(request: Request): boolean {
	return isForeignOrigin(request.headers.get('origin'), new URL(request.url).host, request.headers.get('x-forwarded-host'))
}

/** The first value of a Node request header. */
export function firstHeader(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value
}

/** The origin a response may name in `Access-Control-Allow-Origin`: the request's own, never a foreign one. */
function getCorsOrigin(req: IncomingMessage): string | undefined {
	const origin = req.headers.origin
	return origin && !isForeignNodeRequest(req) ? origin : undefined
}

function corsHeaders(origin: string | undefined): Record<string, string> {
	return {
		...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
		'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
	}
}

export function sendJson(res: ServerResponse, data: unknown, status = 200, req?: IncomingMessage): void {
	res.writeHead(status, { 'Content-Type': 'application/json', ...corsHeaders(req ? getCorsOrigin(req) : '*') })
	res.end(JSON.stringify(data))
}

export function sendError(res: ServerResponse, message: string, status = 400, req?: IncomingMessage): void {
	sendJson(res, { error: message }, status, req)
}

/**
 * Handle CORS preflight. Returns true if the request was an OPTIONS request and was handled.
 * Only the dev server's own pages are let through; they need no preflight anyway, so a page of
 * another site is refused here before it can send a write.
 */
export function handleCors(req: IncomingMessage, res: ServerResponse): boolean {
	if (req.method === 'OPTIONS') {
		if (isForeignNodeRequest(req)) {
			res.writeHead(403)
		} else {
			res.writeHead(204, { ...corsHeaders(req.headers.origin ?? '*'), 'Access-Control-Max-Age': '86400' })
		}
		res.end()
		return true
	}
	return false
}

// ============================================================================
// Fetch API (Request → Response), shared by the dev server and other hosts
// ============================================================================

const CORS_HEADERS = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
	'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

export function jsonResponse(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS_HEADERS } })
}

export function errorResponse(message: string, status = 400): Response {
	return jsonResponse({ error: message }, status)
}

/** The answer to a CORS preflight: refused for a page of another site, as {@link handleCors}. */
export function preflightResponse(request: Request): Response {
	if (isForeignRequest(request)) return new Response(null, { status: 403 })
	return new Response(null, {
		status: 204,
		headers: { ...CORS_HEADERS, 'Access-Control-Allow-Origin': request.headers.get('origin') ?? '*', 'Access-Control-Max-Age': '86400' },
	})
}

/** The refusal of a write a page of another site sent, or `undefined` when the request may go on. */
export function foreignWriteResponse(request: Request): Response | undefined {
	return isWriteMethod(request.method) && isForeignRequest(request) ? errorResponse('Cross-origin writes are refused', 403) : undefined
}

/** The request body, refused with `BodyTooLargeError` once it grows past `maxSize`. */
export async function readRequestBody(request: Request, maxSize: number = MAX_BODY_SIZE): Promise<Buffer> {
	if (!request.body) return Buffer.alloc(0)
	const chunks: Uint8Array[] = []
	let totalSize = 0
	const reader = request.body.getReader()
	for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
		totalSize += chunk.value.byteLength
		if (totalSize > maxSize) {
			await reader.cancel()
			throw new BodyTooLargeError(maxSize)
		}
		chunks.push(chunk.value)
	}
	return Buffer.concat(chunks)
}

/**
 * The JSON body of a request, refused (`RequestRefusedError`) unless its `Content-Type` says JSON:
 * a body sent as `text/plain` or a form needs no preflight, so it could come from any page.
 */
export async function parseJsonRequest<T>(request: Request): Promise<T> {
	if (!isJsonContentType(request.headers.get('content-type'))) throw new RequestRefusedError('Content-Type must be application/json', 415)
	const buf = await readRequestBody(request)
	try {
		const value: T = JSON.parse(buf.toString('utf-8'))
		return value
	} catch {
		throw new RequestRefusedError('Invalid JSON in request body', 400)
	}
}
