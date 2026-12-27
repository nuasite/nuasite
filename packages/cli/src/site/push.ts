import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT, SiteError } from './errors.ts'
import { inParallel, type LocalFile, readHashed } from './files.ts'
import { type HttpAnswer, retryDelay, send } from './http.ts'
import { foldCase } from './ignore-rules.ts'
import { type JsonObject, numberAt, objectAt, objectsAt, stringAt, stringsAt } from './json.ts'
import { NO_STATE, type PushState, type PushStateStore, type SiteLink } from './link.ts'
import type { NuaApi } from './nua-api.ts'
import { isErrorCode } from './private-store.ts'

export interface PushOptions {
	/** The folder wins where both it and Nua Site have changed. What changed only in Nua Site stays there all the same. */
	overwrite: boolean
	message: string | undefined
	onProgress(progress: { files: number; ofFiles: number; bytes: number; ofBytes: number }): void
	onWaiting(): void
}

export interface PushResult {
	/** Null when the draft already held all of it. */
	commit: string | null
	changed: number
	removed: number
	unchanged: number
	/** Files of the folder the site does not take, with the server's reason. The rest went in. */
	refused: { path: string; reason: string }[]
	/** Changed or deleted in Nua Site and not in the folder since the last push, so they stay as they are there. */
	keptFromSite: string[]
	/** Another version in Nua Site had to give way to the folder, because of `overwrite`. */
	overwritten: string[]
	/** In the draft, but the site's own .gitignore keeps them from being published. */
	neverPublished: string[]
	editorUrl: string | null
}

interface Counts {
	changed: number
	removed: number
	unchanged: number
}

/** A path the push is about: a file to have there, or null for one to delete, and the version either replaces. */
interface Entry {
	file: LocalFile | null
	base: string | null
}

const SENT_AT_ONCE = 4
/** The slowest connection a file is waited for, in bytes a second. */
const SLOWEST_BYTES_PER_SECOND = 16 * 1024
const FINISH_TIMEOUT_MS = 5 * 60_000
/** A refusal names 100 files at most, so a large site settled with --overwrite takes many rounds. */
const MAX_ROUNDS = 100
const MAX_FINISHES = 5
const MAX_NEW_LINKS = 3
/** While somebody works in the draft or another push lands: about five minutes. */
const MAX_WAITS = 60

const REASONS: Record<string, string> = {
	'not-writable': 'a name or a place the site does not take',
	'too-large': 'the file is too large',
	duplicate: 'another file has the same name in a different letter case',
	'symbolic-link': 'the site has a link to another place there',
	'not-a-file': 'a folder and a file have the same name',
	inconsistent: 'the file changed while it was being read',
	protected: 'dependencies and automation are set up in Nua Site, not pushed',
}

/** Whether what the site lacks compared with last time should go from it. */
export function removedPaths(root: string, files: readonly LocalFile[], state: PushState): string[] {
	const present = new Set(files.map(file => file.path))
	const presentInAnyCase = new Set(files.map(file => foldCase(file.path)))
	const isOnDisk = diskLookup(root, name => name)
	const isOnDiskInAnyCase = diskLookup(root, foldCase)
	const gone = Object.keys(state.files).filter(path =>
		!present.has(path) && !isOnDisk(path)
		// Renamed only in letter case, the old name goes when the new one comes. Left out under the new one, the file stays.
		&& (presentInAnyCase.has(foldCase(path)) || !isOnDiskInAnyCase(path))
	)
	if (!state.isStarter) return gone
	// The folder replaces the pages of the starter, once it has pages of its own. The starter's settings stay.
	if (!files.some(file => file.path.startsWith('src/pages/'))) return []
	const hasConfig = files.some(file => isAstroConfig(file.path))
	return gone.filter(path => path.startsWith('src/') || path.startsWith('public/') || (hasConfig && isAstroConfig(path)))
}

function isAstroConfig(path: string): boolean {
	return /^astro\.config\.\w+$/.test(path)
}

/**
 * A file that is there but left out (now in .gitignore, say) was not deleted, so it stays in the site. Names are compared with
 * what the folders list: asked for `About.astro`, a Mac would answer with `about.astro`.
 */
function diskLookup(root: string, form: (name: string) => string): (path: string) => boolean {
	const folders = new Map<string, Set<string> | null>()
	/** Null for a folder that is there and cannot be read. */
	const namesIn = (folder: string) => {
		const known = folders.get(folder)
		if (known !== undefined) return known
		let names: Set<string> | null
		try {
			names = new Set(readdirSync(join(root, folder)).map(form))
		} catch (error) {
			names = isErrorCode(error, 'ENOENT') || isErrorCode(error, 'ENOTDIR') ? new Set() : null
		}
		folders.set(folder, names)
		return names
	}
	return path =>
		path.split('/').every((name, index, names) => {
			const listed = namesIn(names.slice(0, index).join('/'))
			// Nobody knows, so nothing is deleted.
			return listed === null || listed.has(form(name))
		})
}

/**
 * Puts the files into the site's draft as one commit: the list first, then the files the site does not have, then one
 * request that lands them all. Nothing is in the draft before that. Cut off at any point, the next push goes on.
 */
export async function pushFiles(
	api: NuaApi,
	link: SiteLink,
	files: readonly LocalFile[],
	store: PushStateStore,
	options: PushOptions,
): Promise<PushResult> {
	const push = new Push(api, link, files, store, options)
	return push.run()
}

class Push {
	private readonly state: PushState
	private readonly entries = new Map<string, Entry>()
	private readonly byHash: Map<string, LocalFile>
	private readonly refused: PushResult['refused'] = []
	private readonly kept: string[] = []
	private readonly overwritten = new Set<string>()
	private sessionId = ''
	private url = ''
	private newLinks = 0

	constructor(
		private readonly api: NuaApi,
		private readonly link: SiteLink,
		private readonly files: readonly LocalFile[],
		private readonly store: PushStateStore,
		private readonly options: PushOptions,
	) {
		this.state = store.read() ?? NO_STATE
		this.byHash = new Map(files.map(file => [file.hash, file]))
		for (const file of files) this.entries.set(file.path, { file, base: this.state.files[file.path] ?? null })
		for (const path of removedPaths(link.root, files, this.state)) this.entries.set(path, { file: null, base: this.state.files[path] ?? null })
	}

	async run(): Promise<PushResult> {
		this.sessionId = (await this.api.openSession(this.link.project)).id
		if (this.state.openPush !== null && URL.canParse(this.state.openPush) && new URL(this.state.openPush).origin === this.link.host) {
			this.url = this.state.openPush
		} else await this.newLink()

		/** What the first request to finish was to do: its answer may get lost, and a repeated one finds nothing left to do. */
		let planned: Counts | null = null
		for (let round = 0; round < MAX_FINISHES; round++) {
			const opened = await this.sendList()
			await this.sendFiles(stringsAt(opened, 'missing'))
			const isLaterRound = planned !== null
			planned ??= countsOf(opened)
			const answer = await this.finish()
			if (answer === null) continue
			const isRepeated = isLaterRound || answer.attempts > 1
			const finished = objectAt(answer, 'body')
			const counts = countsOf(finished)
			this.remember()
			return {
				commit: stringAt(finished, 'commit'),
				...(isRepeated && counts.changed + counts.removed === 0 ? planned : counts),
				refused: this.refused,
				keptFromSite: this.kept.toSorted(),
				overwritten: [...this.overwritten].toSorted(),
				neverPublished: stringsAt(finished, 'ignored'),
				editorUrl: stringAt(finished, 'editorUrl'),
			}
		}
		throw stillBusy()
	}

	/** Sends the list until the site takes it, settling what can be settled without asking. */
	private async sendList(): Promise<JsonObject> {
		let waits = 0
		for (let round = 0; round < MAX_ROUNDS; round++) {
			const answer = await send({
				method: 'PUT',
				url: this.url,
				headers: JSON_HEADERS,
				body: JSON.stringify(this.manifest()),
				timeoutMs: FINISH_TIMEOUT_MS,
			})
			if (answer.status === 200) return objectAt(answer, 'body')
			const error = objectAt(answer.body, 'error')
			switch (stringAt(error, 'type')) {
				case 'invalid_link':
				case 'session_closed':
					await this.newLink()
					break
				case 'refused':
					this.settleRefused(error)
					break
				case 'conflict':
					this.settleConflict(error)
					break
				case 'busy':
				case 'push_running':
					await this.waitForOthers(++waits)
					break
				default:
					throw this.failure(answer)
			}
		}
		throw stillBusy()
	}

	private manifest() {
		const files: object[] = []
		const remove: object[] = []
		for (const [path, { file, base }] of this.entries) {
			if (file !== null) files.push({ path, size: file.size, hash: file.hash, baseHash: base })
			else if (base !== null) remove.push({ path, baseHash: base })
		}
		return { files, remove }
	}

	/** Files about dependencies and automation are left out and reported; anything else needs a person to put it right. */
	private settleRefused(error: JsonObject): void {
		const problems = objectsAt(error, 'problems').flatMap(problem => {
			const path = stringAt(problem, 'path')
			return path === null ? [] : [{ path, reason: stringAt(problem, 'reason') ?? 'refused' }]
		})
		const wrong = problems.filter(({ path, reason }) => reason !== 'protected' || !this.entries.has(path))
		if (problems.length === 0 || wrong.length > 0) {
			const total = Math.max(numberAt(error, 'total'), wrong.length)
			throw new SiteError({
				code: 'files_refused',
				exit: EXIT.failed,
				message: wrong.length === 0
					? stringAt(error, 'message') ?? 'Nua Site refused the push.'
					: `Nua Site does not take these files, so nothing was sent:\n${
						namedLines(wrong.map(({ path, reason }) => `${path}: ${REASONS[reason] ?? reason}`), total)
					}`,
				next: 'Rename or fix them, or put them into .gitignore. Then run nua push again.',
				details: { files: wrong, total },
			})
		}
		for (const problem of problems) {
			this.entries.delete(problem.path)
			this.refused.push(problem)
		}
	}

	/** The site holds another version than the one this folder knows about. */
	private settleConflict(error: JsonObject): void {
		const isSameDraft = this.sessionId === this.state.sessionId
		const undecided: string[] = []
		const returned: string[] = []
		let settled = 0
		for (const conflict of objectsAt(error, 'files')) {
			const path = stringAt(conflict, 'path')
			const current = stringAt(conflict, 'hash')
			const entry = path === null ? undefined : this.entries.get(path)
			if (path === null || entry === undefined || entry.base === current) continue
			const known = this.state.files[path]
			const isUntouchedHere = entry.file !== null && known !== undefined && entry.file.hash === known
			// In a new draft, what the last push replaced is back. The old draft may have been thrown away, or somebody deleted the
			// new file or restored the old one on purpose. From here that looks the same, so a person decides.
			const isBackAsBefore = isUntouchedHere && !isSameDraft && path in this.state.replaced && this.state.replaced[path] === current
			if (isUntouchedHere && !isBackAsBefore) {
				this.entries.delete(path)
				this.kept.push(path)
				settled++
			} else if (this.options.overwrite) {
				entry.base = current
				this.overwritten.add(path)
				settled++
			} else (isBackAsBefore ? returned : undecided).push(path)
		}
		const files = [...undecided, ...returned]
		if (files.length === 0 && settled > 0) return
		const total = Math.max(numberAt(error, 'total') - settled, files.length)
		const parts = [
			...(undecided.length === 0 ? [] : [`The site has other versions of these files than this folder expects:\n${namedLines(undecided)}`]),
			...(returned.length === 0 ? [] : [
				`The last push changed these files, and the site has them again as they were before it (or without them):\n${namedLines(returned)}`,
			]),
			...(total > files.length ? [`And ${total - files.length} more.`] : []),
			...(this.kept.length === 0 ? [] : [`Changed only in Nua Site, so they would stay as they are there:\n${namedLines(this.kept)}`]),
		]
		throw new SiteError({
			code: 'conflict',
			exit: EXIT.conflict,
			message: files.length === 0
				? stringAt(error, 'message') ?? 'The site holds other versions of some files.'
				: `Nothing was sent.\n${parts.join('\n')}`,
			next: 'Look at them in Nua Site. What should stay as it is there, change or delete in this folder in the same way.'
				+ ' To put your versions of the files in conflict there instead (also when the draft was thrown away), run: nua push --overwrite',
			details: { files, returned, total, keptFromSite: this.kept },
		})
	}

	private async sendFiles(missing: readonly string[]): Promise<void> {
		const files = missing.map(hash => {
			const file = this.byHash.get(hash)
			if (file === undefined) {
				throw new SiteError({
					code: 'unexpected_answer',
					exit: EXIT.failed,
					message: 'Nua Site asked for a file this folder does not have.',
					next: 'Run nua push again.',
				})
			}
			return file
		})
		const total = { ofFiles: files.length, ofBytes: files.reduce((sum, file) => sum + file.size, 0) }
		const sent = { files: 0, bytes: 0 }
		await inParallel(files, SENT_AT_ONCE, async file => {
			const answer = await send({
				method: 'PUT',
				url: `${this.url}/files/${file.hash.slice('sha256:'.length)}`,
				headers: { 'content-type': 'application/octet-stream', 'content-length': String(file.size) },
				body: await readHashed(this.link.root, file),
				timeoutMs: 60_000 + file.size / SLOWEST_BYTES_PER_SECOND * 1000,
			})
			if (answer.status !== 200) {
				// The link or its list ended meanwhile: the list sent again says what to do.
				if (LINK_ENDED.has(stringAt(objectAt(answer.body, 'error'), 'type') ?? '')) return
				throw this.failure(answer, file.path)
			}
			sent.files++
			sent.bytes += file.size
			this.options.onProgress({ ...sent, ...total })
		})
	}

	/** Null when the list has to be sent again. */
	private async finish(): Promise<HttpAnswer | null> {
		for (let waits = 1;; waits++) {
			const { message } = this.options
			const answer = await send({
				method: 'POST',
				url: `${this.url}/finish`,
				headers: JSON_HEADERS,
				body: JSON.stringify(message === undefined ? {} : { message }),
				timeoutMs: FINISH_TIMEOUT_MS,
			})
			if (answer.status === 200) return answer
			const type = stringAt(objectAt(answer.body, 'error'), 'type') ?? ''
			if (type === 'busy' || type === 'push_running') await this.waitForOthers(waits)
			else if (LINK_ENDED.has(type) || type === 'incomplete' || type === 'conflict' || type === 'refused') return null
			else throw this.failure(answer)
		}
	}

	private async waitForOthers(waits: number): Promise<void> {
		if (waits > MAX_WAITS) throw stillBusy()
		if (waits === 1) this.options.onWaiting()
		await Bun.sleep(retryDelay() * 5)
	}

	private async newLink(): Promise<void> {
		if (++this.newLinks > MAX_NEW_LINKS) throw stillBusy()
		if (this.newLinks > 1 || this.state.openPush !== null) this.sessionId = (await this.api.openSession(this.link.project)).id
		this.url = await this.api.createPushLink(this.link.project)
		this.store.write({ ...this.state, openPush: this.url })
	}

	private remember(): void {
		const isSameDraft = this.sessionId === this.state.sessionId && !this.state.isStarter
		const files: PushState['files'] = {}
		const replaced: PushState['replaced'] = isSameDraft ? { ...this.state.replaced } : {}
		for (const [path, { file, base }] of this.entries) {
			if (file === null) continue
			files[path] = file.hash
			if (!(path in replaced) && base !== file.hash) replaced[path] = base
		}
		for (const path of this.kept) files[path] = this.state.files[path]!
		this.store.write({ files, replaced, refused: this.refused.map(({ path }) => path), isStarter: false, sessionId: this.sessionId, openPush: null })
	}

	private failure({ status, body }: HttpAnswer, path?: string): SiteError {
		const error = objectAt(body, 'error')
		const type = stringAt(error, 'type')
		const message = stringAt(error, 'message') ?? `Nua Site answered ${status}.`
		const largest = type === 'over_limit' ? this.files.toSorted((a, b) => b.size - a.size).slice(0, 5).map(({ path, size }) => ({ path, size })) : []
		return new SiteError({
			code: type ?? 'push_failed',
			exit: EXIT.failed,
			message: path === undefined ? message : `${path}: ${message}`,
			next: largest.length > 0
				? `Make the site smaller, or put what does not belong to it into .gitignore. The largest files: ${largest.map(file => file.path).join(', ')}`
				: 'Nothing was written to the site. Run nua push again.',
			details: largest.length > 0 ? { largest } : {},
		})
	}
}

const JSON_HEADERS = { 'content-type': 'application/json' }
const LINK_ENDED = new Set(['invalid_link', 'session_closed', 'no_manifest', 'unknown_file'])

function countsOf(answer: JsonObject): Counts {
	return { changed: numberAt(answer, 'changed'), removed: numberAt(answer, 'removed'), unchanged: numberAt(answer, 'unchanged') }
}

const NAMED_AT_MOST = 20

function namedLines(lines: readonly string[], total = lines.length): string {
	const shown = lines.slice(0, NAMED_AT_MOST).map(line => `  ${line}`)
	return [...shown, ...(total > shown.length ? [`  and ${total - shown.length} more`] : [])].join('\n')
}

function stillBusy(): SiteError {
	return new SiteError({
		code: 'busy',
		exit: EXIT.unavailable,
		message: 'Somebody is working in the draft of this site right now, so the push could not land.',
		next: 'Run nua push again in a few minutes. What was already sent is not sent again.',
	})
}
