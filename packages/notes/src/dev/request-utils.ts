/**
 * Tiny HTTP helpers for the notes dev API. Mirrors `@nuasite/cms`'s
 * `handlers/request-utils.ts` but kept local so notes has no runtime
 * dependency on CMS internals (only on the published source-finder
 * surface, used in Phase 4).
 */

import type { IncomingMessage, ServerResponse } from 'node:http'

const MAX_BODY_SIZE = 2 * 1024 * 1024 // 2 MB — notes are text, no uploads

export function readBody(req: IncomingMessage, maxSize: number = MAX_BODY_SIZE): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = []
		let totalSize = 0
		req.on('data', (chunk: Buffer) => {
			totalSize += chunk.length
			if (totalSize > maxSize) {
				req.destroy()
				reject(new Error(`Request body exceeds maximum size of ${maxSize} bytes`))
				return
			}
			chunks.push(chunk)
		})
		req.on('end', () => resolve(Buffer.concat(chunks)))
		req.on('error', reject)
	})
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

function headerValue(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value
}

/** Whether a `Content-Type` names JSON: `application/json` (with parameters or without) or an `application/*+json` type. */
export function isJsonContentType(contentType: string | null | undefined): boolean {
	const essence = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
	return essence === 'application/json' || /^application\/[a-z0-9.!#$&^_-]+\+json$/.test(essence)
}

/**
 * Whether a browser page of another site sent the request: its `Origin` names a host other than
 * the one the request was addressed to (`Host`) and the one a proxy in front of the dev server
 * forwarded (`X-Forwarded-Host`). A request without `Origin` does not come from a page, since a
 * browser sends it with every write; `Origin: null` (a sandboxed frame, a local file) is foreign.
 * The default ports (`:80`, `:443`) count as no port; any other port must match. On HTTP/2 (an
 * HTTPS dev server) the host is the `:authority` pseudo-header, since Node does not fill in `Host`.
 *
 * `X-Forwarded-Host` can be trusted only because a page cannot send it without a preflight, and
 * {@link handleCors} refuses a preflight from another site. That holds while this middleware is
 * registered before Vite's own CORS middleware (it is, from `astro:server:setup`).
 */
export function isForeignRequest(req: IncomingMessage): boolean {
	const origin = headerValue(req.headers.origin)
	if (origin === undefined) return false
	let originHost: string
	try {
		originHost = withoutDefaultPort(new URL(origin).host)
	} catch {
		return true
	}
	if (!originHost) return true
	const host = req.headers.host ?? headerValue(req.headers[':authority'])
	const own = [host, headerValue(req.headers['x-forwarded-host'])?.split(',')[0]]
		.filter((value): value is string => !!value?.trim())
		.map(withoutDefaultPort)
	return !own.includes(originHost)
}

function withoutDefaultPort(host: string): string {
	return host.trim().toLowerCase().replace(/:(80|443)$/, '')
}

/** Whether `method` may change something. */
export function isWriteMethod(method: string | undefined): boolean {
	return !['GET', 'HEAD', 'OPTIONS'].includes((method ?? 'GET').toUpperCase())
}

/**
 * The JSON body of a request, refused (`RequestRefusedError`) unless its `Content-Type` says JSON:
 * a body sent as `text/plain` or a form needs no preflight, so it could come from any page.
 */
export async function parseJsonBody<T>(req: IncomingMessage): Promise<T> {
	if (!isJsonContentType(headerValue(req.headers['content-type']))) throw new RequestRefusedError('Content-Type must be application/json', 415)
	const buf = await readBody(req)
	if (buf.length === 0) return {} as T
	try {
		return JSON.parse(buf.toString('utf-8')) as T
	} catch {
		throw new RequestRefusedError('Invalid JSON in request body', 400)
	}
}

/** The origin a response may name in `Access-Control-Allow-Origin`: the request's own, never a foreign one. */
function getCorsOrigin(req: IncomingMessage): string | undefined {
	const origin = headerValue(req.headers.origin)
	return origin && !isForeignRequest(req) ? origin : undefined
}

function corsHeaders(origin: string | undefined): Record<string, string> {
	return {
		...(origin ? { 'Access-Control-Allow-Origin': origin } : {}),
		'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type, Authorization',
	}
}

export function sendJson(res: ServerResponse, data: unknown, status = 200, req?: IncomingMessage): void {
	res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...corsHeaders(req ? getCorsOrigin(req) : '*') })
	res.end(JSON.stringify(data))
}

export function sendError(res: ServerResponse, message: string, status = 400, req?: IncomingMessage): void {
	sendJson(res, { error: message }, status, req)
}

/**
 * Handle CORS preflight. Only the dev server's own pages are let through; they need no preflight
 * anyway, so a page of another site is refused here before it can send a write.
 */
export function handleCors(req: IncomingMessage, res: ServerResponse): boolean {
	if (req.method === 'OPTIONS') {
		if (isForeignRequest(req)) {
			res.writeHead(403)
		} else {
			res.writeHead(204, { ...corsHeaders(headerValue(req.headers.origin) ?? '*'), 'Access-Control-Max-Age': '86400' })
		}
		res.end()
		return true
	}
	return false
}
