import { type ApiError, STATUS_BY_CODE } from './types.ts'

/**
 * Who may talk to the `cms-sidecar` and `cms-studio` CLIs. The `/cms/v1` API has no
 * authentication, so on a developer's machine the browser itself is the threat: a page
 * on any site can post a form to `127.0.0.1`, and a site whose name the attacker
 * re-resolves to `127.0.0.1` (DNS rebinding) counts as same-origin to the browser.
 *
 * - **Host.** While the server listens on a loopback address, a request must name a
 *   loopback host (`localhost`, `127.0.0.1` or `[::1]`, any port) or one on `allowedHosts`.
 *   A rebinding page names its own domain and is refused. With `allowedHosts` set the check
 *   runs on any listen address. Listening elsewhere (`--host 0.0.0.0` in a container) without
 *   `allowedHosts` skips it: a proxy in front names whatever host it is reached by, and
 *   keeping strangers out is that runtime's job. That also gives up the rebinding protection.
 * - **Origin.** A write (any method but `GET`, `HEAD`, `OPTIONS`) that carries an `Origin`
 *   is refused unless that origin is the server's own or on `allowedOrigins`. Its own means
 *   the host the request names, or the first `X-Forwarded-Host` a proxy sets (a page on
 *   another site can only send that header through a preflight, which is never answered).
 *   This covers the multipart media upload, which a browser sends cross-site without a
 *   preflight. A request without `Origin` is not from a browser page and passes; reads need
 *   nothing more, since the server sends no CORS headers.
 *
 * Only the CLIs wrap their server with this. `createServer` itself is unchanged, so a host
 * that embeds it keeps its own rules.
 */
export interface RequestGuardOptions {
	/** The address the server listens on. A loopback address turns the Host check on. */
	host: string
	/** Origins besides the server's own that may write, e.g. an app that proxies to it: `https://app.example.com`. */
	allowedOrigins?: readonly string[]
	/** Hosts besides the loopback names a request may name, e.g. a forwarder that keeps the public one. Port is ignored. */
	allowedHosts?: readonly string[]
}

/** What the guard reads of a request; a `Request` from `Bun.serve` is one. */
export interface GuardedRequest {
	url: string
	method: string
	headers: { get(name: string): string | null }
}

const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]']
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * A hostname as a URL spells it: lower-cased, no trailing dot, an IPv4 address in dotted form and an
 * IPv6 one compressed in brackets (`0:0:0:0:0:0:0:1` → `[::1]`). A port is dropped. Throws on what is not a host.
 */
export function canonicalHostname(host: string): string {
	const trimmed = host.trim().toLowerCase()
	// A scheme, path, user or query would be read as something else by the URL parser below.
	if (/[/@?#\s]/.test(trimmed)) throw new Error(`Not a host: ${host}`)
	// More than one `:` outside brackets is a bare IPv6 address, which a URL needs in brackets.
	const bracketed = !trimmed.startsWith('[') && trimmed.split(':').length > 2 ? `[${trimmed}]` : trimmed
	let hostname: string
	try {
		hostname = new URL(`http://${bracketed}`).hostname
	} catch {
		throw new Error(`Not a host: ${host}`)
	}
	const withoutDot = hostname.replace(/\.$/, '')
	if (!withoutDot) throw new Error(`Not a host: ${host}`)
	return withoutDot
}

/** `localhost`, an address in `127.0.0.0/8`, `::1`, or `127.0.0.0/8` mapped into IPv6, however it is spelled. */
export function isLoopbackAddress(host: string): boolean {
	let hostname: string
	try {
		hostname = canonicalHostname(host)
	} catch {
		return false
	}
	return hostname === 'localhost'
		|| /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
		|| hostname === '[::1]'
		|| /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(hostname)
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

/** `host:port` as compared between an `Origin` and the host a request names: lower-cased, a default port dropped. */
function withoutDefaultPort(host: string): string {
	return host.trim().toLowerCase().replace(/:(80|443)$/, '')
}

/** Whether `origin` (http or https) names one of `ownHosts`. */
function isOwnOrigin(origin: string, ownHosts: readonly string[]): boolean {
	try {
		const url = new URL(origin)
		return (url.protocol === 'http:' || url.protocol === 'https:') && ownHosts.includes(withoutDefaultPort(url.host))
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
	const allowedHosts = (options.allowedHosts ?? []).map(canonicalHostname)
	const checkHost = isLoopbackAddress(options.host) || allowedHosts.length > 0
	const acceptedHosts = new Set([...LOOPBACK_HOSTNAMES, ...allowedHosts])
	const allowedOrigins = new Set((options.allowedOrigins ?? []).map(normalizeOrigin))

	return async req => {
		// `Bun.serve` builds `req.url` from the request's `Host` header, so its host is the one the client named
		// (lower-cased, an IPv6 address in brackets).
		const url = new URL(req.url)
		if (checkHost && !acceptedHosts.has(url.hostname.replace(/\.$/, ''))) {
			return forbidden(`Host ${url.hostname} is not allowed here`)
		}
		const origin = req.headers.get('origin')
		if (origin !== null && !SAFE_METHODS.has(req.method.toUpperCase())) {
			const forwardedHost = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
			const ownHosts = [url.host, forwardedHost].filter((host): host is string => !!host).map(withoutDefaultPort)
			const known = isOwnOrigin(origin, ownHosts) || (origin !== 'null' && allowedOrigins.has(origin.toLowerCase()))
			if (!known) return forbidden(`Origin ${origin} may not write here`)
		}
		return handler(req)
	}
}

/** A comma-separated list from a flag and an env variable, merged. */
function readList(flag: string | undefined, env: string | undefined): string[] {
	return [flag, env].flatMap(list => (list ?? '').split(',')).map(item => item.trim()).filter(Boolean)
}

/** `--allowed-origins a,b` and `CMS_ALLOWED_ORIGINS=a,b`, merged and normalized. */
export function readAllowedOrigins(flag: string | undefined, env: string | undefined): string[] {
	return readList(flag, env).map(normalizeOrigin)
}

/** `--allowed-hosts a,b` and `CMS_ALLOWED_HOSTS=a,b`, merged and normalized. */
export function readAllowedHosts(flag: string | undefined, env: string | undefined): string[] {
	return readList(flag, env).map(canonicalHostname)
}
