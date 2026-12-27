import { EXIT, SiteError } from './errors.ts'
import { parseJson } from './json.ts'

export interface HttpRequest {
	method: 'GET' | 'POST' | 'PUT'
	url: string
	headers?: Record<string, string>
	body?: string | Uint8Array<ArrayBuffer>
	timeoutMs?: number
	/** How many times to send it when no usable answer comes. */
	attempts?: number
	/** How long all of it may take: the attempts and the waits between them, also those the server asks for. */
	totalMs?: number
}

export interface HttpAnswer {
	status: number
	headers: Headers
	body: unknown
	/** How many times it was sent before this answer came. */
	attempts: number
}

const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_ATTEMPTS = 6
const MAX_DELAY_MS = 30_000

/** The first wait before a repeated request; each next one is twice as long. Tests shorten it. */
export function retryDelay(env: NodeJS.ProcessEnv = process.env): number {
	const value = Number(env.NUA_RETRY_DELAY_MS)
	return env.NUA_RETRY_DELAY_MS !== undefined && Number.isFinite(value) && value >= 0 ? value : 1000
}

/**
 * Sends a request and repeats it when the connection drops or the server has a passing trouble (429, 5xx). Everything the
 * commands send may be repeated. A redirect is never followed: the sign-in or a push link would go to whoever it names.
 * No message names the address, because a push link is a secret.
 */
export async function send(request: HttpRequest): Promise<HttpAnswer> {
	const attempts = request.attempts ?? DEFAULT_ATTEMPTS
	const host = new URL(request.url).host
	const endsAt = Date.now() + (request.totalMs ?? Infinity)
	for (let attempt = 1;; attempt++) {
		const answer = await once(request, Math.min(request.timeoutMs ?? DEFAULT_TIMEOUT_MS, Math.max(endsAt - Date.now(), 1)))
		const isPassing = answer === null || answer.status === 429 || answer.status >= 500
		if (!isPassing) {
			if (answer.status >= 300 && answer.status < 400) {
				throw new SiteError({
					code: 'redirected',
					exit: EXIT.failed,
					message: `${host} sends this request to another address, and nua does not follow it with your sign-in.`,
					next: 'Check the host: --host or NUA_HOST.',
				})
			}
			return { ...answer, attempts: attempt }
		}
		if (attempt >= attempts) throw unreachable(host, answer)
		const doubled = Math.min(retryDelay() * 2 ** (attempt - 1), MAX_DELAY_MS)
		const asked = answer === null ? 0 : Number(answer.headers.get('retry-after')) * 1000
		const wait = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 60_000) : doubled
		if (Date.now() + wait >= endsAt) throw unreachable(host, answer)
		await Bun.sleep(wait)
	}
}

async function once({ method, url, headers, body }: HttpRequest, timeoutMs: number): Promise<Omit<HttpAnswer, 'attempts'> | null> {
	try {
		const response = await fetch(url, { method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) })
		return { status: response.status, headers: response.headers, body: parseJson(await response.text()) }
	} catch {
		return null
	}
}

function unreachable(host: string, answer: Pick<HttpAnswer, 'status'> | null): SiteError {
	const what = answer === null
		? `${host} cannot be reached.`
		: answer.status === 429
		? `${host} takes no more requests right now.`
		: `${host} has trouble right now (${answer.status}).`
	return new SiteError({ code: 'unavailable', exit: EXIT.unavailable, message: what, next: 'Check the connection and run the same command again.' })
}
