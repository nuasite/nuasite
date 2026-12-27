import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

type Json = Record<string, unknown>

export interface SeenRequest {
	method: string
	path: string
	headers: IncomingMessage['headers']
	body: Buffer
}

interface Push {
	sessionId: string
	manifest: { files: { path: string; size: number; hash: string; baseHash: string | null }[]; remove: { path: string; baseHash: string }[] } | null
	stored: Map<string, Buffer>
	isSpent: boolean
}

export const hashOf = (bytes: string | Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`

const STARTER = {
	'package.json': '{"name":"starter"}',
	'tsconfig.json': '{}',
	'astro.config.mjs': 'export default {}',
	'src/pages/index.astro': '<h1>Placeholder</h1>',
	'src/pages/404.astro': '<h1>Not here</h1>',
}

const PROTECTED = new Set(['package.json', 'bun.lock'])

/**
 * Nua Site as the commands see it, on this computer only: the browser sign-in, the tools at /mcp and the three requests of a
 * push. It keeps to the contract strictly and refuses what the real one refuses.
 */
export class FakeNuaSite {
	readonly seen: SeenRequest[] = []
	readonly site = new Map<string, Buffer>()
	readonly project = { id: '11111111-1111-4111-8111-111111111111', slug: 'bakery', name: 'Bakery' }
	sessionId = 'session-1'
	commits = 0
	/** The site somebody asks to create was there before. */
	isAlreadyThere = false
	/** The type of the failure every tool answers with. */
	failure: string | null = null
	revoked: string[] = []
	renewals = 0
	/** Requests to answer in another way first. True when it did. */
	intercept: ((request: SeenRequest, response: ServerResponse) => boolean) | null = null
	private readonly codes = new Map<string, URLSearchParams>()
	private readonly accessTokens = new Set<string>(['nmo_organization'])
	private readonly refreshTokens = new Set<string>()
	private readonly pushes = new Map<string, Push>()
	private readonly server: Server

	private constructor() {
		this.server = createServer((request, response) => {
			const chunks: Buffer[] = []
			request.on('data', chunk => chunks.push(chunk))
			request.on('error', () => undefined)
			request.on('end', () => {
				const seen = { method: request.method ?? '', path: request.url ?? '', headers: request.headers, body: Buffer.concat(chunks) }
				this.seen.push(seen)
				if (this.intercept?.(seen, response) !== true) this.answer(seen, response)
			})
		})
	}

	static async start(): Promise<FakeNuaSite> {
		const fake = new FakeNuaSite()
		await new Promise<void>(resolve => fake.server.listen(0, '127.0.0.1', resolve))
		return fake
	}

	stop(): void {
		this.server.closeAllConnections()
		this.server.close()
	}

	get origin(): string {
		return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
	}

	get paths(): string[] {
		return [...this.site.keys()].toSorted()
	}

	text(path: string): string | undefined {
		return this.site.get(path)?.toString('utf8')
	}

	fill(files: Record<string, string>): void {
		this.site.clear()
		for (const [path, text] of Object.entries(files)) this.site.set(path, Buffer.from(text))
	}

	/** What was sent as a file, by content. */
	get sentFiles(): string[] {
		return this.seen.filter(({ path }) => path.includes('/files/')).map(({ body }) => body.toString('latin1')).toSorted()
	}

	toolCalls(tool: string): Json[] {
		return this.seen.filter(({ path }) => path === '/mcp').map(({ body }) => JSON.parse(body.toString()).params).filter(({ name }) => name === tool)
	}

	/** As after a push that landed. */
	spendPushLinks(): void {
		for (const push of this.pushes.values()) push.isSpent = true
	}

	expireAccessTokens(): void {
		this.accessTokens.clear()
	}

	endSignIns(): void {
		this.accessTokens.clear()
		this.refreshTokens.clear()
	}

	/** What the browser does once the person approves: the address it is sent back to. */
	approve(authorizeUrl: string): string {
		const url = new URL(authorizeUrl)
		const query = url.searchParams
		const redirect = new URL(query.get('redirect_uri') ?? '')
		if (
			url.origin !== this.origin || url.pathname !== '/api/auth/oauth2/authorize'
			|| query.get('client_id') !== `${this.origin}/oauth/nua-cli/client-metadata.json`
			|| query.get('response_type') !== 'code' || query.get('code_challenge_method') !== 'S256' || query.get('resource') !== `${this.origin}/mcp`
			|| redirect.hostname !== '127.0.0.1' || redirect.pathname !== '/callback'
		) throw new Error(`Not a valid request to sign in: ${authorizeUrl}`)
		const code = randomBytes(8).toString('hex')
		this.codes.set(code, query)
		redirect.search = new URLSearchParams({ code, state: query.get('state') ?? '', iss: `${this.origin}/api/auth` }).toString()
		return redirect.toString()
	}

	private answer(request: SeenRequest, response: ServerResponse): void {
		const send = (status: number, body: Json, headers: Record<string, string> = {}) => {
			response.writeHead(status, { 'content-type': 'application/json', ...headers })
			response.end(JSON.stringify(body))
		}
		const { method, path, headers } = request
		if (path === '/.well-known/oauth-protected-resource/mcp') {
			return send(200, { resource: `${this.origin}/mcp`, authorization_servers: [`${this.origin}/api/auth`] })
		}
		if (path === '/.well-known/oauth-authorization-server/api/auth') {
			return send(200, {
				issuer: `${this.origin}/api/auth`,
				authorization_endpoint: `${this.origin}/api/auth/oauth2/authorize`,
				token_endpoint: `${this.origin}/api/auth/oauth2/token`,
				revocation_endpoint: `${this.origin}/api/auth/oauth2/revoke`,
				code_challenge_methods_supported: ['S256'],
				authorization_response_iss_parameter_supported: true,
			})
		}
		if (method === 'POST' && path === '/api/auth/oauth2/token') return send(...this.grant(new URLSearchParams(request.body.toString())))
		if (method === 'POST' && path === '/api/auth/oauth2/revoke') {
			const token = new URLSearchParams(request.body.toString()).get('token') ?? ''
			this.revoked.push(token)
			this.refreshTokens.delete(token)
			return send(200, {})
		}
		if (method === 'POST' && path === '/mcp') {
			const token = /^Bearer (\S+)$/.exec(headers.authorization ?? '')?.[1] ?? ''
			if (!this.accessTokens.has(token)) return send(401, { error: { code: 'invalid_token', message: 'This token is not valid.' } })
			const { id, params } = JSON.parse(request.body.toString())
			return send(200, { jsonrpc: '2.0', id, result: this.tool(params.name, params.arguments) })
		}
		const push = /^\/site-push\/[^/]+\/([^/]+)(\/finish|\/files\/([0-9a-f]{64}))?$/.exec(path)
		if (push !== null) {
			if ('origin' in headers || 'cookie' in headers || 'sec-fetch-site' in headers) {
				return send(403, { error: { type: 'not_for_browsers', message: 'No.' } })
			}
			if ('authorization' in headers) throw new Error('The sign-in was sent with a push link.')
			return send(...this.push(method, push[1] ?? '', push[2], push[3], request))
		}
		send(404, {})
	}

	private grant(form: URLSearchParams): [number, Json] {
		if (form.get('grant_type') === 'authorization_code') {
			const code = form.get('code') ?? ''
			const asked = this.codes.get(code)
			this.codes.delete(code)
			const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
			if (asked === undefined || asked.get('code_challenge') !== challenge || asked.get('redirect_uri') !== form.get('redirect_uri')) {
				return [400, { error: 'invalid_grant' }]
			}
		} else {
			// Used twice, it ends the sign-in, as at the real one.
			if (!this.refreshTokens.delete(form.get('refresh_token') ?? '')) return [400, { error: 'invalid_grant' }]
			this.renewals++
		}
		const access = `nmc_${randomBytes(8).toString('hex')}`
		const refresh = `nmr_${randomBytes(8).toString('hex')}`
		this.accessTokens.add(access)
		this.refreshTokens.add(refresh)
		return [200, { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 3600 }]
	}

	private tool(name: string, args: Json): Json {
		const success = (structuredContent: Json) => ({ content: [{ type: 'text', text: '…' }], structuredContent })
		const failure = (text: string) => ({ content: [{ type: 'text', text }], isError: true })
		const editorUrl = `${this.origin}/app/edit`
		if (this.failure !== null) return { ...failure('In the words of the server.'), structuredContent: { error: { type: this.failure } } }
		if (name === 'list_projects') return success({ projects: [this.project] })
		if (name === 'create_project') {
			const created = !this.isAlreadyThere
			if (created) this.fill(STARTER)
			return success({ project: { slug: this.project.slug, name: args.name }, created })
		}
		if (name === 'get_project') return success({ project: this.project, supported: true })
		if (args.project !== this.project.slug) return failure(`This token reaches no project "${args.project}".`)
		switch (name) {
			case 'open_session':
				return success({ status: 'open', editSession: { id: this.sessionId }, editorUrl })
			case 'list_files':
				return success({ files: [...this.site].map(([path, bytes]) => ({ path, size: bytes.length })) })
			case 'read_file': {
				const bytes = this.site.get(String(args.path))
				return bytes === undefined ? failure('No file.') : success({ path: args.path, hash: hashOf(bytes) })
			}
			case 'create_push_link': {
				const secret = randomBytes(16).toString('hex')
				this.pushes.set(secret, { sessionId: this.sessionId, manifest: null, stored: new Map(), isSpent: false })
				return success({ pushUrl: `${this.origin}/site-push/${this.project.id}/${secret}` })
			}
			case 'get_preview':
				return success({ previewUrl: `https://preview.example${args.path}`, editorUrl })
			case 'request_publish':
				return success({ url: `${this.origin}/app/action/abc`, expiresAt: '2030-01-01T00:00:00.000Z', previewUrl: null })
			default:
				return failure(`Unknown tool ${name}.`)
		}
	}

	private push(method: string, secret: string, rest: string | undefined, fileHash: string | undefined, request: SeenRequest): [number, Json] {
		const failed = (
			status: number,
			type: string,
			details: Json = {},
		): [number, Json] => [status, { error: { type, message: `Refused: ${type}.`, ...details } }]
		const push = this.pushes.get(secret)
		if (push === undefined || push.isSpent) return failed(404, 'invalid_link')
		if (push.sessionId !== this.sessionId) return failed(409, 'session_closed')

		if (fileHash !== undefined) {
			const listed = push.manifest?.files.find(file => file.hash === `sha256:${fileHash}`)
			if (listed === undefined) return failed(404, 'unknown_file')
			if (Number(request.headers['content-length'] ?? Number.NaN) !== listed.size) return failed(400, 'size_mismatch')
			if (hashOf(request.body) !== listed.hash) return failed(422, 'hash_mismatch')
			push.stored.set(listed.hash, request.body)
			return [200, {}]
		}
		if (method === 'PUT') push.manifest = JSON.parse(request.body.toString())
		const { manifest } = push
		if (manifest === null) return failed(409, 'no_manifest')

		const current = (path: string) => {
			const bytes = this.site.get(path)
			return bytes === undefined ? null : hashOf(bytes)
		}
		const problems = manifest.files.filter(({ path }) => /(^|\/)(\.env|\.git|node_modules|dist)/i.test(path)).map(({ path }) => ({
			path,
			reason: 'not-writable',
		}))
		if (problems.length > 0) return failed(422, 'refused', { problems, total: problems.length })
		const writes = manifest.files.filter(file => current(file.path) !== file.hash)
		const removes = manifest.remove.filter(file => current(file.path) !== null)
		const guarded = [...writes, ...removes].filter(({ path }) => PROTECTED.has(path)).map(({ path }) => ({ path, reason: 'protected' }))
		if (guarded.length > 0) return failed(422, 'refused', { problems: guarded, total: guarded.length })
		const conflicts = [...writes, ...removes].filter(file => current(file.path) !== file.baseHash).map(({ path }) => ({ path, hash: current(path) }))
		if (conflicts.length > 0) return failed(409, 'conflict', { files: conflicts, total: conflicts.length })
		const missing = [...new Set(writes.map(file => file.hash))].filter(hash => !push.stored.has(hash))
		const counts = { changed: writes.length, removed: removes.length, unchanged: manifest.files.length - writes.length }
		if (rest === undefined) return [200, { missing, ...counts }]

		if (missing.length > 0) return failed(409, 'incomplete', { missing })
		for (const { path, hash } of writes) this.site.set(path, push.stored.get(hash)!)
		for (const { path } of removes) this.site.delete(path)
		push.isSpent = true
		const isChanged = writes.length + removes.length > 0
		if (isChanged) this.commits++
		return [200, { commit: isChanged ? `commit-${this.commits}` : null, ...counts, ignored: [], editorUrl: `${this.origin}/app/edit` }]
	}
}
