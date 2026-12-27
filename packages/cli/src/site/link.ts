import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { EXIT, SiteError, usageError } from './errors.ts'
import { DEFAULT_HOST, parseHost } from './host.ts'
import { isObject, objectAt, parseJson, stringAt, stringsAt } from './json.ts'
import { configDirectory, readPrivateJson, writePrivateJson } from './private-store.ts'

/** Says which project a folder belongs to. It holds nothing secret and may be committed. */
export const LINK_FILE = 'nua.json'

export interface SiteLink {
	/** The folder with the site: where `nua.json` lies. */
	root: string
	host: string
	project: string
	projectId: string | null
}

/** The link of the folder or of the nearest one above it. */
export function findLink(from: string): SiteLink | null {
	for (let directory = realpathSync(from);; directory = dirname(directory)) {
		const file = join(directory, LINK_FILE)
		// One left in the home folder by mistake must not make the whole home a site.
		if (existsSync(file) && !isHomeOrDisk(directory)) return readLink(directory, file)
		if (directory === dirname(directory)) return null
	}
}

function readLink(root: string, file: string): SiteLink {
	const content = parseJson(readFileSync(file, 'utf8'))
	const project = stringAt(content, 'project')
	if (project === null) {
		throw new SiteError({
			code: 'link_damaged',
			exit: EXIT.failed,
			message: `${file} does not say which project the folder belongs to.`,
			next: 'Run: nua link <project>',
		})
	}
	return { root, host: parseHost(stringAt(content, 'host') ?? DEFAULT_HOST), project, projectId: stringAt(content, 'projectId') }
}

export function requireLink(from: string): SiteLink {
	const link = findLink(from)
	if (link !== null) return link
	throw new SiteError({
		code: 'not_linked',
		exit: EXIT.failed,
		message: 'This folder does not belong to any site in Nua Site yet.',
		next: 'For a new site run: nua create "<name>". For one that is already there: nua link <project>.',
	})
}

export function writeLink({ root, host, project, projectId }: SiteLink): void {
	writeFileSync(join(root, LINK_FILE), `${JSON.stringify({ host, project, ...(projectId === null ? {} : { projectId }) }, null, '\t')}\n`)
}

/** The folder a site is to be started in or linked from; never the whole home folder or disk. */
export function siteFolder(cwd: string): string {
	const folder = realpathSync(cwd)
	if (isHomeOrDisk(folder)) throw usageError('This is not a folder of one site.', 'Go to the folder with the website first (cd …).')
	return folder
}

function isHomeOrDisk(folder: string): boolean {
	return folder === dirname(folder) || folder === homeFolder()
}

function homeFolder(): string {
	try {
		return realpathSync(homedir())
	} catch {
		// It is not there, or a sandbox does not let anybody look.
		return homedir()
	}
}

/** What this computer knows about the site from its last push, to tell its own changes from other people's. */
export interface PushState {
	/** The version of each file the site had after the last push from here, `sha256:…` by path. */
	files: Record<string, string>
	/**
	 * The version each pushed file replaced in that draft, null for a new one. When a later draft holds it again, the pushed
	 * changes were thrown away, not edited by somebody.
	 */
	replaced: Record<string, string | null>
	/** Files of the folder the site did not take. They are no news in the next push. */
	refused: string[]
	/** The files are those of the starter a new site begins with; nothing was pushed yet. */
	isStarter: boolean
	/** The draft they belong to. */
	sessionId: string | null
	/** A push that did not finish. The link is a secret. */
	openPush: string | null
}

export const NO_STATE: PushState = { files: {}, replaced: {}, refused: [], isStarter: false, sessionId: null, openPush: null }

/** Kept in the user's own folder, one file for each folder with a site: the push link must never get into the site. */
export class PushStateStore {
	private readonly file: string

	constructor(link: SiteLink, env: NodeJS.ProcessEnv) {
		const key = createHash('sha256').update(JSON.stringify([link.host, link.project, link.root])).digest('hex').slice(0, 32)
		this.file = join(configDirectory(env), 'pushes', `${key}.json`)
	}

	/** Null when nothing is known about the site here. */
	read(): PushState | null {
		const stored = readPrivateJson(this.file)
		if (!isObject(stored)) return null
		return {
			files: Object.fromEntries(Object.entries(objectAt(stored, 'files')).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
			replaced: Object.fromEntries(
				Object.entries(objectAt(stored, 'replaced')).filter((entry): entry is [string, string | null] =>
					entry[1] === null || typeof entry[1] === 'string'
				),
			),
			refused: stringsAt(stored, 'refused'),
			isStarter: stored.isStarter === true,
			sessionId: stringAt(stored, 'sessionId'),
			openPush: stringAt(stored, 'openPush'),
		}
	}

	write(state: PushState): void {
		writePrivateJson(this.file, state)
	}
}
