import { type ApiError, STATUS_BY_CODE } from './types.ts'

/**
 * Who may talk to the `cms-sidecar` and `cms-studio` CLIs. The `/cms/v1` API has no
 * authentication, so on a developer's machine the browser itself is the threat: a page
 * on any site can post a form to `127.0.0.1`, and a site whose name the attacker
 * re-resolves to `127.0.0.1` (DNS rebinding) counts as same-origin to the browser.
 *
 * - **Host.** While the server listens on a loopback address, a request must name a
 *   loopback host (`localhost`, `127.0.0.1` or `[::1]`, any port). A rebinding page names
 *   its own domain and is refused. Listening on any other address (`--host 0.0.0.0` in a
 *   container) skips this check: a proxy in front names whatever host it is reached by,
 *   and keeping strangers out is that runtime's job.
 * - **Origin.** A write (any method but `GET`, `HEAD`, `OPTIONS`) that carries an `Origin`
 *   is refused unless that origin is the server's own (the host the request names) or on
 *   `allowedOrigins`. This covers the multipart media upload, which a browser sends
 *   cross-site without a preflight. A request without `Origin` is not from a browser page
 *   and passes; reads need nothing more, since the server sends no CORS headers.
 *
 * Only the CLIs wrap their server with this. `createServer` itself is unchanged, so a host
 * that embeds it keeps its own rules.
 */
export interface RequestGuardOptions {
	/** The address the server listens on. A loopback address turns the Host check on. */
	host: string
	/** Origins besides the server's own that may write, e.g. an app that proxies to it: `https://app.example.com`. */
	allowedOrigins?: readonly string[]
}

/** What the guard reads of a request; a `Request` from `Bun.serve` is one. */
export interface GuardedRequest {
	url: string
	method: string
	headers: { get(name: string): string | null }
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/** `localhost`, `::1` or an address in `127.0.0.0/8`. */
export function isLoopbackAddress(host: string): boolean {
	return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/** An origin as the browser sends it (`https://app.example.com`), or an error for anything that is not one. */
export function normalizeOrigin(origin: string): string {
	let url: URL
	try {
		url = new URL(origin.trim())
	} catch {
		throw new Error(`Not an origin: ${origin}`)
	}
	if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin === 'null') throw new Error(`Not an origin: ${origin}`)
	return url.origin
}

/** Whether `origin` is the origin the request names (`host` with its port), over either scheme. */
function isOwnOrigin(origin: string, host: string): boolean {
	try {
		const url = new URL(origin)
		return (url.protocol === 'http:' || url.protocol === 'https:') && url.host === host
	} catch {
		return false
	}
}

function forbidden(message: string): Response {
	const body: ApiError = { error: message, code: 'forbidden' }
	return Response.json(body, { status: STATUS_BY_CODE.forbidden })
}

/** Wrap a server's `fetch` with the Host and Origin rules above. */
export function guardRequests<R extends GuardedRequest>(
	handler: (req: R) => Response | Promise<Response>,
	options: RequestGuardOptions,
): (req: R) => Promise<Response> {
	const checkHost = isLoopbackAddress(options.host)
	const allowed = new Set((options.allowedOrigins ?? []).map(normalizeOrigin))

	return async req => {
		// `Bun.serve` builds `req.url` from the request's `Host` header, so its host is the one the client named
		// (lower-cased, an IPv6 address in brackets).
		const url = new URL(req.url)
		if (checkHost && !LOOPBACK_HOSTNAMES.has(url.hostname)) {
			return forbidden('Host must be localhost, 127.0.0.1 or [::1]')
		}
		const origin = req.headers.get('origin')
		if (origin !== null && !SAFE_METHODS.has(req.method.toUpperCase())) {
			const known = isOwnOrigin(origin, url.host) || (origin !== 'null' && allowed.has(origin.toLowerCase()))
			if (!known) return forbidden(`Origin ${origin} may not write here`)
		}
		return handler(req)
	}
}

/** `--allowed-origins a,b` and `CMS_ALLOWED_ORIGINS=a,b`, merged. */
export function readAllowedOrigins(flag: string | undefined, env: string | undefined): string[] {
	return [flag, env]
		.flatMap(list => (list ?? '').split(','))
		.map(origin => origin.trim())
		.filter(Boolean)
		.map(normalizeOrigin)
}
