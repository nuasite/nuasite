import { EXIT, SiteError } from './errors.ts'
import { hostFlag } from './host.ts'
import { type HttpAnswer, send } from './http.ts'
import { type JsonObject, numberAt, objectAt, objectsAt, stringAt } from './json.ts'
import type { TokenSource } from './sign-in.ts'

const PROTOCOL_VERSION = '2025-06-18'
/** Creating a site and opening its draft may take a while. */
const CALL_TIMEOUT_MS = 180_000
const OPENING_ATTEMPTS = 60
const OPENING_DELAY_MS = 3000

export interface Project {
	id: string
	slug: string
	name: string
	/** Why the site cannot be worked on from here, or null when it can. */
	unsupported: string | null
}

export interface EditSession {
	id: string
	editorUrl: string | null
}

/**
 * Nua Site as the commands use it: the same endpoint and the same tools a coding agent calls. Every tool used here may be
 * called again after a lost answer.
 */
export class NuaApi {
	private requestId = 0

	constructor(private readonly tokens: TokenSource, private readonly wait: (ms: number) => Promise<void> = ms => Bun.sleep(ms)) {}

	get host(): string {
		return this.tokens.host
	}

	/** Refuses early when nobody is signed in, before anything else is asked or done. */
	async requireSignIn(): Promise<void> {
		await this.tokens.token()
	}

	async listProjects(): Promise<{ slug: string; name: string }[]> {
		const answer = await this.call('list_projects', {})
		return objectsAt(answer, 'projects').flatMap(project => {
			const slug = stringAt(project, 'slug')
			return slug === null ? [] : [{ slug, name: stringAt(project, 'name') ?? slug }]
		})
	}

	async createProject(name: string): Promise<{ slug: string; name: string; created: boolean }> {
		const data = await this.call('create_project', { name })
		const project = objectAt(data, 'project')
		// Repeated after a lost answer it says the site was already there. Whether that is the one just made nobody can tell, so
		// it counts as somebody's site: the first push then deletes nothing in it.
		return { slug: required(project, 'slug'), name: stringAt(project, 'name') ?? name, created: data.created === true }
	}

	/**
	 * The project named by its slug. A token made for one project answers with that project whatever is asked, so a different
	 * one in the answer is refused: a push would otherwise land in a site nobody named.
	 */
	async getProject(slug: string, expectedId: string | null = null): Promise<Project> {
		const answer = await this.call('get_project', { project: slug })
		const project = objectAt(answer, 'project')
		const found = { id: required(project, 'id'), slug: required(project, 'slug'), name: stringAt(project, 'name') ?? slug }
		if (found.slug !== slug || (expectedId !== null && found.id !== expectedId)) {
			throw new SiteError({
				code: 'another_project',
				exit: EXIT.failed,
				message: `This access is for the project "${found.slug}", not for the "${slug}" this folder belongs to. Nothing was sent.`,
				next: OTHER_ACCESS,
			})
		}
		return {
			...found,
			unsupported: answer.supported === false ? stringAt(answer, 'unsupportedReason') ?? 'This site cannot be edited from outside Nua Site.' : null,
		}
	}

	/** Opens the site's draft, or goes on with the one already open. */
	async openSession(project: string): Promise<EditSession> {
		for (let attempt = 0; attempt < OPENING_ATTEMPTS; attempt++) {
			const answer = await this.call('open_session', { project })
			if (answer.status === 'open') return { id: required(objectAt(answer, 'editSession'), 'id'), editorUrl: stringAt(answer, 'editorUrl') }
			await this.wait(OPENING_DELAY_MS)
		}
		throw new SiteError({
			code: 'draft_not_ready',
			exit: EXIT.unavailable,
			message: 'Nua Site is still preparing the draft.',
			next: 'Run the same command again in a minute.',
		})
	}

	async createPushLink(project: string): Promise<string> {
		const url = required(await this.call('create_push_link', { project }), 'pushUrl')
		if (!URL.canParse(url) || new URL(url).origin !== this.host) throw unexpected()
		return url
	}

	async listFiles(project: string): Promise<string[]> {
		return objectsAt(await this.call('list_files', { project }), 'files').flatMap(file => stringAt(file, 'path') ?? [])
	}

	/** The hash of a text file of the draft, null for one the tool does not read. */
	async fileHash(project: string, path: string): Promise<string | null> {
		try {
			return stringAt(await this.call('read_file', { project, path }), 'hash')
		} catch (error) {
			if (error instanceof SiteError && error.code === 'refused') return null
			throw error
		}
	}

	async preview(project: string, path: string): Promise<{ previewUrl: string; editorUrl: string | null }> {
		const answer = await this.call('get_preview', { project, path })
		return { previewUrl: required(answer, 'previewUrl'), editorUrl: stringAt(answer, 'editorUrl') }
	}

	async requestPublish(project: string, summary: string, path: string): Promise<{ url: string; expiresAt: string | null; previewUrl: string | null }> {
		const answer = await this.call('request_publish', { project, summary, path })
		return { url: required(answer, 'url'), expiresAt: stringAt(answer, 'expiresAt'), previewUrl: stringAt(answer, 'previewUrl') }
	}

	private async call(tool: string, args: JsonObject): Promise<JsonObject> {
		const answer = await this.authorized(
			JSON.stringify({ jsonrpc: '2.0', id: ++this.requestId, method: 'tools/call', params: { name: tool, arguments: args } }),
		)
		const failure = objectAt(answer.body, 'error')
		if (answer.status !== 200) {
			// `no_access` and `mcp_disabled` say in a sentence what is wrong; anything else is not Nua Site's own answer.
			const message = stringAt(failure, 'message')
			throw new SiteError({
				code: stringAt(failure, 'code') ?? 'not_nua_site',
				exit: EXIT.failed,
				message: message ?? `${this.host} does not answer as Nua Site (${answer.status}).`,
				next: message === null ? 'Check the host: --host or NUA_HOST.' : undefined,
			})
		}
		const refusal = stringAt(failure, 'message')
		if (refusal !== null) {
			const isUnknownTool = numberAt(failure, 'code') === -32602
			throw new SiteError({
				code: isUnknownTool ? 'not_offered' : 'refused',
				exit: EXIT.failed,
				message: isUnknownTool ? `${this.host} does not offer this yet (${tool}).` : refusal,
			})
		}
		const result = objectAt(answer.body, 'result')
		if (result.isError === true) {
			const text = objectsAt(result, 'content').flatMap(item => stringAt(item, 'text') ?? []).join('\n')
			const type = stringAt(objectAt(objectAt(result, 'structuredContent'), 'error'), 'type')
			throw new SiteError({
				code: 'refused',
				exit: type !== null && PASSING_TYPES.has(type) ? EXIT.unavailable : EXIT.failed,
				message: text === '' ? 'Nua Site refused the request.' : text,
				details: type === null ? {} : { type },
				...this.explained(type, stringAt(args, 'project')),
			})
		}
		return objectAt(result, 'structuredContent')
	}

	/** Our own words for the refusals after which the person has something to do. Any other is shown in the words of the host. */
	private explained(type: string | null, project: string | null): { code?: string; message?: string; next?: string } {
		switch (type) {
			case 'needs_all_projects':
				return {
					message: 'This access is only for chosen projects, so it cannot start a new site.',
					next: this.tokens.isFromEnvironment
						? 'Set NUA_TOKEN to a token for all projects of the organization.'
						: `Run: nua login${hostFlag(this.host)}, and choose all projects on the page. Only an owner or admin of the organization can `
							+ 'choose that; if you are not one, ask one of them to start the site.',
				}
			case 'too_many_new_projects':
				return { message: 'The organization has started as many new sites as it may in one day.', next: 'Run the same command again tomorrow.' }
			case 'empty_site_given_up':
				return { message: 'Starting the site was cut off before it was done.', next: 'Run the same command again.' }
			case 'empty_site_unsupported':
				return {
					message: 'This organization cannot start an empty site yet.',
					next: 'Start the site in Nua Site in the browser, then link this folder to it: nua link <project>',
				}
			case 'ai_budget_exhausted':
				return {
					message: 'The organization has used up its budget, so no new site was started.',
					next: 'Ask an owner or admin of the organization about the budget, then run the same command again.',
				}
			case 'other_project':
				return {
					code: 'another_project',
					message: `This access is for another project than "${project}". Nothing was read or changed.`,
					next: OTHER_ACCESS,
				}
			default:
				return {}
		}
	}

	private async authorized(body: string): Promise<HttpAnswer> {
		const token = await this.tokens.token()
		const answer = await this.post(token, body)
		return answer.status === 401 ? this.finalAnswer(await this.tokens.token(token), body) : answer
	}

	private async finalAnswer(token: string, body: string): Promise<HttpAnswer> {
		const answer = await this.post(token, body)
		// A fresh token refused as well: asking for another one again says what to do about it.
		if (answer.status === 401) {
			throw new SiteError({ code: 'not_signed_in', exit: EXIT.signIn, message: `${this.host} does not accept the sign-in.`, next: 'Run: nua login' })
		}
		return answer
	}

	private post(token: string, body: string): Promise<HttpAnswer> {
		return send({
			method: 'POST',
			url: `${this.host}/mcp`,
			headers: {
				authorization: `Bearer ${token}`,
				'content-type': 'application/json',
				accept: 'application/json, text/event-stream',
				'mcp-protocol-version': PROTOCOL_VERSION,
			},
			body,
			timeoutMs: CALL_TIMEOUT_MS,
		})
	}
}

/** Failures that pass by themselves, where the host names the type. */
const PASSING_TYPES = new Set([
	'session_busy',
	'session_not_ready',
	'session_unavailable',
	'internal_error',
	'preview_unavailable',
	'empty_site_given_up',
])

const OTHER_ACCESS = 'Use a token that reaches the right project, or link the folder again with: nua link <project>'

function required(value: JsonObject, key: string): string {
	const found = stringAt(value, key)
	if (found === null) throw unexpected()
	return found
}

function unexpected(): SiteError {
	return new SiteError({
		code: 'unexpected_answer',
		exit: EXIT.failed,
		message: 'Nua Site answered with something this version of nua does not understand.',
		next: 'Update it: bunx @nuasite/cli@latest',
	})
}
