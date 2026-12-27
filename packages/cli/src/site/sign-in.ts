import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT, SiteError } from './errors.ts'
import { DEFAULT_HOST, hostFlag } from './host.ts'
import { type HttpAnswer, send } from './http.ts'
import { isObject, numberAt, objectAt, stringAt, stringsAt } from './json.ts'
import { configDirectory, readPrivateJson, removePrivateFile, requireWritable, withLock, writePrivateJson } from './private-store.ts'

const SCOPE = 'mcp offline_access'
const CALLBACK_PATH = '/callback'
const SIGN_IN_TIMEOUT_MS = 5 * 60_000
/** An access token this close to its end is renewed first. */
const RENEW_BEFORE_MS = 60_000
/** Nua Site repeats a lost answer to a renewal for 30 seconds; after that the used token ends the whole sign-in. */
const RENEWAL = { attempts: 3, timeoutMs: 8000, totalMs: 25_000 }

/** The document at the host that describes this program to its sign-in. Its address is the client id. */
const clientIdOf = (host: string) => `${host}/oauth/nua-cli/client-metadata.json`
const resourceOf = (host: string) => `${host}/mcp`

interface AuthorizationServer {
	issuer: string
	authorizationEndpoint: string
	tokenEndpoint: string
	revocationEndpoint: string | null
	sendsIssuer: boolean
}

/** What is kept of one sign-in, under the host it was made for. */
interface StoredSignIn {
	accessToken: string
	refreshToken: string | null
	expiresAt: number
	tokenEndpoint: string
	revocationEndpoint: string | null
}

/** The sign-ins of this user, one per host, in a file only they can read. */
export class SignInStore {
	private readonly file: string

	constructor(env: NodeJS.ProcessEnv) {
		this.file = join(configDirectory(env), 'credentials.json')
	}

	read(host: string): StoredSignIn | null {
		const entry = objectAt(readPrivateJson(this.file), 'hosts')[host]
		const accessToken = stringAt(entry, 'accessToken')
		const tokenEndpoint = stringAt(entry, 'tokenEndpoint')
		if (accessToken === null || tokenEndpoint === null) return null
		const revocationEndpoint = stringAt(entry, 'revocationEndpoint')
		// The file could have been edited: what belongs to a host still goes nowhere else.
		if (!isAt(host, tokenEndpoint) || (revocationEndpoint !== null && !isAt(host, revocationEndpoint))) return null
		return { accessToken, refreshToken: stringAt(entry, 'refreshToken'), expiresAt: numberAt(entry, 'expiresAt'), tokenEndpoint, revocationEndpoint }
	}

	/** Only inside `locked`. */
	write(host: string, signIn: StoredSignIn): void {
		writePrivateJson(this.file, { version: 1, hosts: { ...objectAt(readPrivateJson(this.file), 'hosts'), [host]: signIn } })
	}

	/**
	 * Only inside `locked`. Forgets whatever is kept for the host, also what `read` does not accept. A damaged file goes whole:
	 * nothing in it can be used any more, and it may still hold tokens. False when there was nothing.
	 */
	remove(host: string): boolean {
		if (!existsSync(this.file)) return false
		const content = readPrivateJson(this.file)
		if (!isObject(content) || !isObject(content.hosts)) {
			removePrivateFile(this.file)
			return true
		}
		if (!Object.hasOwn(content.hosts, host)) return false
		const { [host]: _removed, ...hosts } = content.hosts
		writePrivateJson(this.file, { version: 1, hosts })
		return true
	}

	/** Throws when a sign-in could not be stored. */
	async requireUsable(): Promise<void> {
		await this.locked(async () => {
			readPrivateJson(this.file)
			requireWritable(this.file)
		})
	}

	locked<T>(work: () => Promise<T>): Promise<T> {
		return withLock(this.file, work)
	}
}

/** Gives the token for requests to one host, and never for any other. */
export interface TokenSource {
	host: string
	/** It comes from NUA_TOKEN, so signing in again would change nothing. */
	isFromEnvironment: boolean
	/** `rejected` is a token the host has just refused: another one is wanted. */
	token(rejected?: string): Promise<string>
}

export function tokenSource(host: string, env: NodeJS.ProcessEnv): TokenSource {
	const fixed = env.NUA_TOKEN?.trim()
	return fixed ? environmentToken(host, fixed) : storedToken(host, new SignInStore(env))
}

function environmentToken(host: string, token: string): TokenSource {
	return {
		host,
		isFromEnvironment: true,
		token: async rejected => {
			if (/[^!-~]/.test(token)) {
				throw new SiteError({ code: 'token_invalid', exit: EXIT.signIn, message: 'NUA_TOKEN holds something that is not a token.' })
			}
			if (rejected === undefined) return token
			throw new SiteError({
				code: 'token_refused',
				exit: EXIT.signIn,
				message: `${host} does not accept the token in NUA_TOKEN: it is mistyped, expired or revoked, or it is for another host.`,
				next: 'Create a new token in Nua Site and set NUA_TOKEN to it.',
			})
		},
	}
}

function storedToken(host: string, store: SignInStore): TokenSource {
	const isUsable = (signIn: StoredSignIn, rejected: string | undefined) =>
		signIn.accessToken !== rejected && signIn.expiresAt - RENEW_BEFORE_MS > Date.now()
	return {
		host,
		isFromEnvironment: false,
		token: async rejected => {
			const signIn = store.read(host)
			if (signIn === null) throw notSignedIn(host)
			if (isUsable(signIn, rejected)) return signIn.accessToken
			// One at a time: the refresh token changes with every use, and using an old one again ends the sign-in.
			return store.locked(async () => {
				const current = store.read(host)
				if (current === null) throw notSignedIn(host)
				if (isUsable(current, rejected)) return current.accessToken
				const renewed = current.refreshToken === null ? null : await renew(host, current, current.refreshToken)
				if (renewed === null) {
					store.remove(host)
					throw notSignedIn(host, 'The sign-in has ended.')
				}
				store.write(host, renewed)
				return renewed.accessToken
			})
		},
	}
}

/** Null when the host no longer accepts the sign-in. */
async function renew(host: string, signIn: StoredSignIn, refreshToken: string): Promise<StoredSignIn | null> {
	const answer = await postForm(signIn.tokenEndpoint, {
		grant_type: 'refresh_token',
		refresh_token: refreshToken,
		client_id: clientIdOf(host),
		resource: resourceOf(host),
	}, RENEWAL)
	const granted = grantedTokens(answer)
	if (granted !== null) return { ...signIn, ...granted, refreshToken: granted.refreshToken ?? refreshToken }
	if (stringAt(answer.body, 'error') === 'invalid_grant') return null
	throw signInFailed(host, answer)
}

export function notSignedIn(host: string, why = 'You are not signed in.'): SiteError {
	return new SiteError({
		code: 'not_signed_in',
		exit: EXIT.signIn,
		message: host === DEFAULT_HOST ? why : `${why} (${host})`,
		next: `Run: nua login${hostFlag(host)}. Without a person at the computer, set NUA_TOKEN to a token created in Nua Site.`,
	})
}

export interface SignInUi {
	/** Shows the person the address to open; opens it too when it can. */
	open(url: string): void
}

/** Signs a person in through their browser: authorization code with PKCE, returned to a port of this computer. */
export async function signIn(host: string, env: NodeJS.ProcessEnv, ui: SignInUi): Promise<void> {
	const store = new SignInStore(env)
	// Before the person goes through the browser for nothing.
	await store.requireUsable()
	const server = await discover(host)
	const verifier = randomBytes(32).toString('base64url')
	const state = randomBytes(32).toString('base64url')
	const callback = listenForCallback(state, server)
	try {
		const url = new URL(server.authorizationEndpoint)
		const parameters = {
			response_type: 'code',
			client_id: clientIdOf(host),
			redirect_uri: callback.redirectUri,
			scope: SCOPE,
			state,
			code_challenge: createHash('sha256').update(verifier).digest('base64url'),
			code_challenge_method: 'S256',
			resource: resourceOf(host),
		}
		for (const [name, value] of Object.entries(parameters)) url.searchParams.set(name, value)
		ui.open(url.toString())
		const code = await callback.code
		// Once: a code sent again counts as stolen.
		const answer = await postForm(server.tokenEndpoint, {
			grant_type: 'authorization_code',
			code,
			redirect_uri: callback.redirectUri,
			client_id: clientIdOf(host),
			code_verifier: verifier,
			resource: resourceOf(host),
		}, { attempts: 1 })
		const granted = grantedTokens(answer)
		if (granted === null) throw signInFailed(host, answer)
		const fresh = { ...granted, tokenEndpoint: server.tokenEndpoint, revocationEndpoint: server.revocationEndpoint }
		let previous: StoredSignIn | null
		try {
			previous = await store.locked(async () => {
				const old = store.read(host)
				store.write(host, fresh)
				return old
			})
		} catch (error) {
			// Nothing here will ever use it, so it must not stay valid there.
			await revoke(host, fresh)
			throw error
		}
		// So that repeated sign-ins do not pile up among the connected agents in Nua Site.
		if (previous !== null) await revoke(host, previous)
	} finally {
		callback.stop()
	}
}

/** Forgets the sign-in here and ends it at the host. */
export async function signOut(host: string, env: NodeJS.ProcessEnv): Promise<{ wasSignedIn: boolean; ended: boolean }> {
	const store = new SignInStore(env)
	const { signIn, wasSignedIn } = await store.locked(async () => ({ signIn: store.read(host), wasSignedIn: store.remove(host) }))
	return { wasSignedIn, ended: signIn !== null && await revoke(host, signIn) }
}

async function revoke(host: string, { refreshToken, accessToken, revocationEndpoint }: StoredSignIn): Promise<boolean> {
	if (revocationEndpoint === null) return false
	try {
		const answer = await postForm(revocationEndpoint, {
			token: refreshToken ?? accessToken,
			token_type_hint: refreshToken === null ? 'access_token' : 'refresh_token',
			client_id: clientIdOf(host),
		}, { attempts: 2, timeoutMs: 10_000 })
		return answer.status === 200
	} catch {
		return false
	}
}

async function discover(host: string): Promise<AuthorizationServer> {
	const resource = await send({ method: 'GET', url: `${host}/.well-known/oauth-protected-resource/mcp`, attempts: 3 })
	const issuer = stringsAt(resource.body, 'authorization_servers')[0]
	if (resource.status !== 200 || issuer === undefined || stringAt(resource.body, 'resource') !== resourceOf(host) || !isAt(host, issuer)) {
		throw notNuaSite(host)
	}
	const path = new URL(issuer).pathname.replace(/\/$/, '')
	const { status, body } = await send({ method: 'GET', url: `${host}/.well-known/oauth-authorization-server${path}`, attempts: 3 })
	const authorizationEndpoint = stringAt(body, 'authorization_endpoint')
	const tokenEndpoint = stringAt(body, 'token_endpoint')
	const revocationEndpoint = stringAt(body, 'revocation_endpoint')
	const endpoints = [authorizationEndpoint, tokenEndpoint, ...(revocationEndpoint === null ? [] : [revocationEndpoint])]
	if (
		status !== 200 || stringAt(body, 'issuer') !== issuer || authorizationEndpoint === null || tokenEndpoint === null
		|| !endpoints.every(endpoint => endpoint !== null && isAt(host, endpoint)) || !stringsAt(body, 'code_challenge_methods_supported').includes('S256')
	) throw notNuaSite(host)
	const sendsIssuer = isObject(body) && body.authorization_response_iss_parameter_supported === true
	return { issuer, authorizationEndpoint, tokenEndpoint, revocationEndpoint, sendsIssuer }
}

function isAt(host: string, url: string): boolean {
	return URL.canParse(url) && new URL(url).origin === host
}

/** A server on this computer that waits for the browser to come back with the code. */
function listenForCallback(
	state: string,
	{ issuer, sendsIssuer }: AuthorizationServer,
): { redirectUri: string; code: Promise<string>; stop(): void } {
	const { promise: code, resolve, reject } = Promise.withResolvers<string>()
	// The person may give up before anybody waits for it.
	code.catch(() => undefined)
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 0,
		fetch(request) {
			const url = new URL(request.url)
			if (request.method !== 'GET' || url.pathname !== CALLBACK_PATH) return page(404, 'There is nothing here.')
			// Not our request, whoever sent it: go on waiting for the right one.
			if (url.searchParams.get('state') !== state) return page(400, 'This address does not belong to the sign-in that is waiting in the terminal.')
			const from = url.searchParams.get('iss')
			if (from === null ? sendsIssuer : from !== issuer) return page(400, 'This answer did not come from the Nua Site you are signing in to.')
			const answered = url.searchParams.get('code')
			if (answered === null) {
				const isDenied = url.searchParams.get('error') === 'access_denied'
				reject(
					new SiteError({
						code: isDenied ? 'sign_in_refused' : 'sign_in_failed',
						exit: EXIT.signIn,
						message: isDenied ? 'The sign-in was refused in the browser.' : 'Nua Site did not finish the sign-in.',
						next: 'Run nua login again.',
					}),
				)
				return page(200, 'You were not signed in. You can close this page.')
			}
			resolve(answered)
			return page(200, 'Done here. Close this page and go back to the terminal.')
		},
	})
	const timer = setTimeout(() => {
		reject(
			new SiteError({
				code: 'sign_in_timeout',
				exit: EXIT.signIn,
				message: 'Nobody finished the sign-in in the browser within 5 minutes.',
				next: 'Run nua login again.',
			}),
		)
	}, SIGN_IN_TIMEOUT_MS)
	return {
		redirectUri: `http://127.0.0.1:${server.port}${CALLBACK_PATH}`,
		code,
		stop: () => {
			clearTimeout(timer)
			// Not at once: the browser is still reading its page.
			void server.stop()
			// A browser may keep a spare connection open; the command does not wait for that one.
			setTimeout(() => void server.stop(true), 1000).unref()
		},
	}
}

function page(status: number, text: string): Response {
	return new Response(
		`<!doctype html><html lang="en"><meta charset="utf-8"><title>Nua Site</title><body style="font:16px system-ui;margin:4rem auto;max-width:32rem"><p>${text}</p>`,
		{
			status,
			headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close' },
		},
	)
}

function postForm(
	url: string,
	fields: Record<string, string>,
	options: { attempts: number; timeoutMs?: number; totalMs?: number },
): Promise<HttpAnswer> {
	return send({
		method: 'POST',
		url,
		headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
		body: new URLSearchParams(fields).toString(),
		...options,
	})
}

function grantedTokens({ status, body }: HttpAnswer): Pick<StoredSignIn, 'accessToken' | 'refreshToken' | 'expiresAt'> | null {
	const accessToken = stringAt(body, 'access_token')
	if (status !== 200 || accessToken === null || stringAt(body, 'token_type')?.toLowerCase() !== 'bearer') return null
	return { accessToken, refreshToken: stringAt(body, 'refresh_token'), expiresAt: Date.now() + (numberAt(body, 'expires_in') || 3600) * 1000 }
}

function signInFailed(host: string, { status, body }: HttpAnswer): SiteError {
	const why = stringAt(body, 'error_description') ?? stringAt(body, 'error') ?? `status ${status}`
	return new SiteError({
		code: 'sign_in_failed',
		exit: EXIT.signIn,
		message: `${host} did not finish the sign-in: ${why}`,
		next: `Run: nua login${hostFlag(host)}`,
	})
}

function notNuaSite(host: string): SiteError {
	return new SiteError({
		code: 'not_nua_site',
		exit: EXIT.failed,
		message: `${host} does not answer as Nua Site.`,
		next: 'Check the host: --host or NUA_HOST.',
	})
}
