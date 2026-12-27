import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { EXIT, SiteError, usageError } from './errors.ts'
import { type FolderListing, hashFiles, listFolder, type LocalFile, soundsSecret } from './files.ts'
import { chosenHost, DEFAULT_HOST, hostFlag } from './host.ts'
import { findLink, LINK_FILE, NO_STATE, PushStateStore, requireLink, siteFolder, type SiteLink, writeLink } from './link.ts'
import { NuaApi } from './nua-api.ts'
import { runWithoutProjectEnv } from './project-env.ts'
import { pushFiles, type PushResult, removedPaths } from './push.ts'
import { signIn, signOut, tokenSource } from './sign-in.ts'

export type SiteCommand = 'login' | 'logout' | 'create' | 'link' | 'push' | 'draft' | 'publish'

const OPTIONS = {
	host: { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
	'no-browser': { type: 'boolean' },
	yes: { type: 'boolean', short: 'y' },
	'dry-run': { type: 'boolean' },
	overwrite: { type: 'boolean' },
	message: { type: 'string', short: 'm' },
	path: { type: 'string' },
} satisfies ParseArgsOptionsConfig

/** Besides --host, --json and --help, which every command takes. */
const OWN_OPTIONS: Record<SiteCommand, string[]> = {
	login: ['no-browser'],
	logout: [],
	create: [],
	link: [],
	push: ['yes', 'dry-run', 'overwrite', 'message'],
	draft: ['path'],
	publish: ['message', 'path'],
}

const HELP: Record<SiteCommand, string> = {
	login: `Usage: nua login [--no-browser] [--host <address>] [--json]

Signs you in to Nua Site through your browser. --no-browser only prints the address to open.
Without a person at the computer (CI), set NUA_TOKEN instead.`,
	logout: `Usage: nua logout [--host <address>] [--json]

Ends the sign-in and forgets it on this computer.`,
	create: `Usage: nua create "<name>" [--host <address>] [--json]

Starts a new site in Nua Site and links this folder to it. Nothing is public until a person publishes it.`,
	link: `Usage: nua link <project> [--host <address>] [--json]

Links this folder to a site that is already in Nua Site. Without <project> it lists the ones you can use.`,
	push: `Usage: nua push [--dry-run] [--yes] [--overwrite] [-m <message>] [--json]

Puts the files of the linked folder into the draft of the site. It never publishes.
  --dry-run    only show what would be sent
  --yes, -y    do not ask before the first push, nor about new files that may hold secrets
  --overwrite  where both this folder and Nua Site have changed a file, take the one from here
  -m           what changed, for the history of the site`,
	draft: `Usage: nua draft [--path /about] [--json]

Prints the address where a person signed in to Nua Site sees the draft.`,
	publish: `Usage: nua publish [-m <what changed>] [--path /about] [--json]

Prints a link where a person checks the draft and publishes it. The command itself publishes nothing.`,
}

interface Flags {
	host?: string
	json?: boolean
	help?: boolean
	'no-browser'?: boolean
	yes?: boolean
	'dry-run'?: boolean
	overwrite?: boolean
	message?: string
	path?: string
}

interface Outcome {
	/** The whole answer for --json. */
	data: Record<string, unknown>
	/** The same for a person. */
	text: string
}

interface Context {
	flags: Flags
	argument: string | undefined
	cwd: string
	env: NodeJS.ProcessEnv
	/** Whether somebody is there to answer a question. */
	canAsk: boolean
	/** News for a person while the command runs. Never on standard output, which carries the result. */
	say(text: string): void
}

/** Runs one of the commands that work with Nua Site and prints its result. Returns the exit code. */
export async function runSiteCommand(command: SiteCommand, args: string[]): Promise<number> {
	const isJson = args.includes('--json')
	try {
		const { flags, argument } = parse(command, args)
		if (flags.help) {
			console.log(HELP[command])
			return EXIT.ok
		}
		const exitCode = await runWithoutProjectEnv()
		if (exitCode !== null) return exitCode
		const { data, text } = await RUN[command]({
			flags,
			argument,
			cwd: process.cwd(),
			env: process.env,
			canAsk: !isJson && process.stdin.isTTY === true && process.stdout.isTTY === true,
			say: line => {
				if (!isJson) console.error(printable(line))
			},
		})
		console.log(isJson ? JSON.stringify({ ok: true, ...data }, null, '\t') : printable(text))
		return EXIT.ok
	} catch (error) {
		if (!(error instanceof SiteError)) throw error
		const { code, message, next, details } = error
		if (isJson) console.log(JSON.stringify({ ok: false, error: { code, message, ...(next === undefined ? {} : { next }), ...details } }, null, '\t'))
		else console.error(printable(next === undefined ? message : `${message}\n${next}`))
		return error.exit
	}
}

/** Names of files and sentences of a server may hold characters that steer a terminal. */
function printable(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]/gu, character => (character === '\n' ? character : '\uFFFD'))
}

function parse(command: SiteCommand, args: string[]): { flags: Flags; argument: string | undefined } {
	// Said without repeating what was typed: it may hold the token.
	if (args.some(arg => /^--?token\b/.test(arg))) {
		throw usageError(
			'A token is never given as an argument: other programs on the computer can read those.',
			'Set it in the environment variable NUA_TOKEN.',
		)
	}
	let parsed: { values: Flags; positionals: string[] }
	try {
		parsed = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true })
	} catch (error) {
		if (!(error instanceof TypeError)) throw error
		throw usageError(error.message.split('. ')[0] ?? error.message, HELP[command])
	}
	const foreign = Object.keys(parsed.values).find(name => !['host', 'json', 'help', ...OWN_OPTIONS[command]].includes(name))
	if (foreign !== undefined) throw usageError(`nua ${command} has no option --${foreign}.`, HELP[command])
	const [argument, ...others] = parsed.positionals
	const takesArgument = command === 'create' || command === 'link'
	if (others.length > 0 || (argument !== undefined && !takesArgument)) {
		throw usageError(command === 'create' ? 'Put the name in quotation marks.' : `nua ${command} takes no more arguments.`, HELP[command])
	}
	return { flags: parsed.values, argument }
}

const RUN: Record<SiteCommand, (context: Context) => Promise<Outcome>> = {
	login: async ({ flags, env, say }) => {
		if (env.NUA_TOKEN) throw usageError('NUA_TOKEN is set, and the commands use it instead of a sign-in.', 'Unset it to sign in through the browser.')
		if (env.CI) throw usageError('There is nobody to sign in here (CI is set).', 'Create a token in Nua Site and set it as NUA_TOKEN.')
		const host = chosenHost(flags.host, env) ?? DEFAULT_HOST
		await signIn(host, env, {
			open: url => {
				if (!flags['no-browser']) openBrowser(url)
				// Also with --json: without it an agent could not hand the address to a person.
				console.error(printable(`To sign in, open this address in a browser on this computer:\n\n${url}\n\nWaiting for you to finish there…`))
				say('(Ctrl+C gives up.)')
			},
		})
		return {
			data: { host },
			text: `You are signed in to ${host}.\nNext: nua create "<name>" for a new site, or nua link <project> for one that is already there.`,
		}
	},

	logout: async ({ flags, env }) => {
		const host = chosenHost(flags.host, env) ?? DEFAULT_HOST
		const { wasSignedIn, ended } = await signOut(host, env)
		const text = !wasSignedIn
			? `You were not signed in to ${host}.`
			: ended
			? `You are signed out of ${host}.`
			: `This computer has forgotten the sign-in, but ${host} did not confirm its end. You can end it there among the connected agents.`
		return { data: { host, wasSignedIn, endedAtHost: ended }, text: env.NUA_TOKEN ? `${text}\nNUA_TOKEN is still set, and the commands use it.` : text }
	},

	create: async ({ flags, argument, cwd, env, say }) => {
		const name = argument?.trim() ?? ''
		if (name === '') throw usageError('The new site needs a name.', HELP.create)
		const root = siteFolder(cwd)
		const existing = findLink(root)
		if (existing !== null) {
			throw new SiteError({
				code: 'already_linked',
				exit: EXIT.failed,
				message: `This folder already belongs to the site "${existing.project}" (${join(existing.root, LINK_FILE)}).`,
				next: `Run nua push to send the folder there. For a new site delete that file first.`,
			})
		}
		const host = chosenHost(flags.host, env) ?? DEFAULT_HOST
		const api = new NuaApi(tokenSource(host, env))
		await api.requireSignIn()
		say('Starting the site…')
		const { slug, name: finalName, created } = await api.createProject(name)
		// At once, so that a trouble after this does not lead to a second site.
		const link: SiteLink = { root, host, project: slug, projectId: null }
		writeLink(link)
		link.projectId = (await api.getProject(slug)).id
		writeLink(link)
		const store = new PushStateStore(link, env)
		store.write(NO_STATE)
		if (created) {
			say('Preparing its draft…')
			await rememberStarter(api, link, store)
		}
		return {
			data: { host, project: { slug, name: finalName, id: link.projectId }, created, folder: root },
			text: `${
				created ? 'Started' : 'A site of this name was started a moment ago, so this folder now belongs to it:'
			} "${finalName}" (${slug}). It is not public.\nNext: nua push`,
		}
	},

	link: async ({ flags, argument, cwd, env }) => {
		const root = siteFolder(cwd)
		const host = chosenHost(flags.host, env) ?? DEFAULT_HOST
		const api = new NuaApi(tokenSource(host, env))
		if (argument === undefined) {
			const projects = await api.listProjects()
			throw new SiteError({
				code: 'project_missing',
				exit: EXIT.usage,
				message: projects.length === 0
					? 'You have no sites in Nua Site yet.'
					: `Which site? You can use:\n${projects.map(({ slug, name }) => `  ${slug}  (${name})`).join('\n')}`,
				next: projects.length === 0 ? 'Start one: nua create "<name>"' : 'Run: nua link <project>',
				details: { projects },
			})
		}
		const project = await api.getProject(argument)
		requireSupported(project.unsupported)
		const link: SiteLink = { root, host, project: project.slug, projectId: project.id }
		writeLink(link)
		return {
			data: { host, project: { slug: project.slug, name: project.name, id: project.id }, folder: root },
			text: `This folder now belongs to "${project.name}" (${project.slug}).\nNext: nua push`,
		}
	},

	push: async context => {
		const { flags, cwd, env, canAsk, say } = context
		const message = flags.message?.trim()
		if (message !== undefined && (message === '' || message.length > 200)) throw usageError('The message has 1 to 200 characters.')
		const link = requireLink(cwd)
		const store = new PushStateStore(link, env)
		const listing = listFolder(link.root)
		if (listing.paths.length === 0) {
			throw new SiteError({
				code: 'empty_folder',
				exit: EXIT.failed,
				message: `There is nothing to send in ${link.root}.`,
				next: 'Check that it is the folder of the site and what .gitignore says, also in the folders above it. In a folder git ignores as a whole,'
					+ ' run git init: then only its own .gitignore counts.',
			})
		}
		const files = await hashFiles(link.root, listing.paths)
		const state = store.read()
		const isFirst = state === null || state.isStarter || Object.keys(state.files).length === 0
		const removed = removedPaths(link.root, files, state ?? NO_STATE)
		const newFiles = files.map(file => file.path).filter(path => state === null || !(Object.hasOwn(state.files, path) || state.refused.includes(path)))
		const maybeSecret = newFiles.filter(soundsSecret)
		const plan = {
			files: files.map(({ path, size }) => ({ path, size })),
			bytes: totalSize(files),
			newFiles,
			maybeSecret,
			remove: removed,
			leftOut: listing.leftOut,
			ignoredByGitignore: listing.ignored,
		}
		if (flags['dry-run']) {
			return {
				data: { dryRun: true, host: link.host, project: link.project, ...plan },
				text: [
					planText(link, files, removed, listing, Infinity),
					...(isFirst ? [] : newFilesLines(newFiles)),
					...maybeSecretLines(maybeSecret),
					'Nothing was sent (--dry-run).',
				].join('\n'),
			}
		}

		const api = linkedApi(context, link)
		await api.requireSignIn()
		const text = [
			...(isFirst ? [planText(link, files, removed, listing, 40)] : [...newFilesLines(newFiles), ...removedLines(removed)]),
			...maybeSecretLines(maybeSecret),
		].join('\n')
		const isQuestion = (isFirst || maybeSecret.length > 0) && !flags.yes
		if (isQuestion && !canAsk) {
			const why = isFirst ? 'This is the first push of this folder to the site.' : 'Some new files may hold secrets.'
			throw new SiteError({
				code: 'confirmation_needed',
				exit: EXIT.confirm,
				message: `${why} Check what would be sent; nothing was sent yet.\n\n${text}`,
				next: 'When it is right, run: nua push --yes',
				details: { plan },
			})
		}
		// Before anything goes, and also with --json: afterwards it is too late to notice a file that should have stayed here.
		if (text !== '') console.error(printable(text))
		if (isQuestion) {
			const answer = prompt('Send them to the draft? [y/N]')
			if (!/^y(es)?$/i.test(answer?.trim() ?? '')) throw new SiteError({ code: 'cancelled', exit: EXIT.confirm, message: 'Nothing was sent.' })
		}

		const project = await api.getProject(link.project, link.projectId)
		requireSupported(project.unsupported)
		let shownAt = 0
		const result = await pushFiles(api, link, files, store, {
			overwrite: flags.overwrite === true,
			message,
			onProgress: ({ files, ofFiles, bytes, ofBytes }) => {
				if (files < ofFiles && Date.now() - shownAt < 2000) return
				shownAt = Date.now()
				say(`Sent ${files} of ${ofFiles} files (${sizeText(bytes)} of ${sizeText(ofBytes)})`)
			},
			onWaiting: () => say('Somebody is working in the draft right now. Waiting for them to finish…'),
		})
		// The push has landed; an address that cannot be had right now does not make it a failure.
		const previewUrl = await api.preview(link.project, '/').then(preview => preview.previewUrl, () => null)
		return {
			data: {
				host: link.host,
				project: link.project,
				...result,
				newFiles,
				removedFiles: removed,
				maybeSecret,
				leftOut: listing.leftOut,
				previewUrl,
				published: false,
			},
			text: resultText(result, listing, previewUrl),
		}
	},

	draft: async context => {
		const link = requireLink(context.cwd)
		const api = linkedApi(context, link)
		const path = pagePath(context.flags.path)
		requireSupported((await api.getProject(link.project, link.projectId)).unsupported)
		await api.openSession(link.project)
		const { previewUrl, editorUrl } = await api.preview(link.project, path)
		return {
			data: { host: link.host, project: link.project, previewUrl, editorUrl },
			text: `${previewUrl}\nThis is the draft. Whoever opens it has to be signed in to Nua Site.`,
		}
	},

	publish: async context => {
		const { flags } = context
		const summary = flags.message?.trim() ?? 'Changes sent from a folder on a computer.'
		if (summary === '' || summary.length > 600) throw usageError('What changed is said in 1 to 600 characters.')
		const link = requireLink(context.cwd)
		const api = linkedApi(context, link)
		const path = pagePath(flags.path)
		requireSupported((await api.getProject(link.project, link.projectId)).unsupported)
		await api.openSession(link.project)
		const { url, expiresAt, previewUrl } = await api.requestPublish(link.project, summary, path)
		return {
			data: { host: link.host, project: link.project, publishUrl: url, expiresAt, previewUrl, published: false },
			text: `${url}\nNothing is published yet. A person signed in to Nua Site opens this link, checks the change and publishes it.${
				expiresAt === null ? '' : `\nThe link works until ${expiresAt}.`
			}`,
		}
	},
}

/**
 * The versions a new site starts with, so that the first push may replace them and still notices when somebody has changed
 * one meanwhile. Without them the push works too, only it asks for --overwrite.
 */
async function rememberStarter(api: NuaApi, link: SiteLink, store: PushStateStore): Promise<void> {
	try {
		const { id: sessionId } = await api.openSession(link.project)
		const files: Record<string, string> = {}
		for (const path of await api.listFiles(link.project)) {
			const hash = await api.fileHash(link.project, path)
			if (hash !== null) files[path] = hash
		}
		store.write({ ...NO_STATE, files, isStarter: true, sessionId })
	} catch (error) {
		if (!(error instanceof SiteError)) throw error
	}
}

/**
 * The host comes from `nua.json`, a file somebody else may have written. A sign-in made for that host is the only one ever
 * sent there. A token from the environment says nothing about its host, so the person has to name the host as well.
 */
function linkedApi({ flags, env }: Context, link: SiteLink): NuaApi {
	const chosen = chosenHost(flags.host, env)
	if (chosen !== null && chosen !== link.host) {
		throw usageError(
			`This folder belongs to a site at ${link.host}, not at ${chosen}.`,
			`Leave out --host and NUA_HOST, or link the folder again: nua link <project>${hostFlag(chosen)}`,
		)
	}
	if (env.NUA_TOKEN && link.host !== (chosen ?? DEFAULT_HOST)) {
		throw usageError(
			`This folder belongs to a site at ${link.host}, and NUA_TOKEN is sent only to a host you name.`,
			`If the token is for that host, set NUA_HOST=${link.host}`,
		)
	}
	return new NuaApi(tokenSource(link.host, env))
}

function requireSupported(unsupported: string | null): void {
	if (unsupported !== null) throw new SiteError({ code: 'unsupported_site', exit: EXIT.failed, message: unsupported })
}

function pagePath(path: string | undefined): string {
	if (path === undefined) return '/'
	if (!path.startsWith('/')) throw usageError('--path is the address of a page inside the site and starts with /, for example /about.')
	return path
}

function planText(
	{ root, host, project }: SiteLink,
	files: readonly LocalFile[],
	removed: readonly string[],
	{ leftOut, ignored }: FolderListing,
	atMost: number,
): string {
	const lines = [`${countText(files.length, 'file')}, ${sizeText(totalSize(files))}, from ${root} to the draft of "${project}" at ${host}:`]
	for (const { path, size } of files.slice(0, atMost)) lines.push(`  ${path}  ${sizeText(size)}`)
	if (files.length > atMost) lines.push(`  and ${files.length - atMost} more (nua push --dry-run lists them all)`)
	lines.push(...removedLines(removed))
	lines.push(...leftOutLines(leftOut))
	if (ignored > 0) lines.push(`Left out by .gitignore: ${countText(ignored, 'file or folder', 'files or folders')}`)
	if (!existsSync(join(root, 'src', 'pages'))) {
		lines.push('Note: there is no src/pages here. Nua Site builds Astro sites, whose pages are in that folder.')
	}
	return lines.join('\n')
}

function removedLines(paths: readonly string[]): string[] {
	return paths.length === 0 ? [] : [`To be deleted from the draft, ${countText(paths.length, 'file')}:`, ...paths.map(path => `  ${path}`)]
}

function newFilesLines(paths: readonly string[]): string[] {
	return paths.length === 0 ? [] : [`New since the last push from this folder, ${countText(paths.length, 'file')}:`, ...paths.map(path => `  ${path}`)]
}

function maybeSecretLines(paths: readonly string[]): string[] {
	if (paths.length === 0) return []
	return ['Look at these, their names sound like secrets. What is one belongs into .gitignore:', ...paths.map(path => `  ${path}`)]
}

function leftOutLines(leftOut: FolderListing['leftOut']): string[] {
	const named = (reason: FolderListing['leftOut'][number]['reason']) => leftOut.filter(item => item.reason === reason).map(item => item.path)
	const line = (
		label: string,
		paths: string[],
	) => (paths.length === 0 ? [] : [`${label}: ${paths.slice(0, 10).join(', ')}${paths.length > 10 ? ` and ${paths.length - 10} more` : ''}`])
	return [
		...line('Never sent, may hold secrets', named('secret')),
		...line('Never sent, links to other files', named('symbolic-link')),
		...line('Never sent, installed or built', named('dependencies-or-build')),
		...line('Never sent, not files', named('not-a-file')),
	]
}

function resultText(result: PushResult, { leftOut }: FolderListing, previewUrl: string | null): string {
	const { changed, removed, unchanged, refused, keptFromSite, overwritten, neverPublished, editorUrl } = result
	const lines = [
		changed + removed === 0
			? 'The draft already has all of it.'
			: `The draft is up to date: ${countText(changed, 'file')} changed, ${removed} deleted, ${unchanged} the same.`,
	]
	if (refused.length > 0) {
		lines.push(
			`Not taken by Nua Site: ${refused.map(file => file.path).join(', ')}`,
			'  Dependencies and automation are set up in Nua Site, not pushed. If the site needs another package, add it there.',
		)
	}
	if (overwritten.length > 0) lines.push(`Your version replaced another one in Nua Site: ${overwritten.join(', ')}`)
	if (keptFromSite.length > 0) lines.push(`Changed or deleted in Nua Site and not here, so left as they are there: ${keptFromSite.join(', ')}`)
	if (neverPublished.length > 0) {
		lines.push(`In the draft, but the .gitignore of the site keeps them from being published: ${neverPublished.join(', ')}`)
	}
	lines.push(...leftOutLines(leftOut.filter(item => item.reason !== 'dependencies-or-build')))
	const address = previewUrl ?? editorUrl
	if (address !== null) lines.push(`Look at it: ${address}`)
	lines.push('Nothing is published yet. For a link that publishes it: nua publish')
	return lines.join('\n')
}

function totalSize(files: readonly { size: number }[]): number {
	return files.reduce((sum, file) => sum + file.size, 0)
}

function countText(count: number, one: string, many = `${one}s`): string {
	return `${count} ${count === 1 ? one : many}`
}

function sizeText(bytes: number): string {
	if (bytes < 1000) return `${bytes} B`
	return bytes < 1_000_000 ? `${(bytes / 1000).toFixed(1)} kB` : `${(bytes / 1_000_000).toFixed(1)} MB`
}

/** A browser that does not open is no failure: the address is printed as well. */
function openBrowser(url: string): void {
	const [program, ...args] = process.platform === 'darwin'
		? ['open', url]
		: process.platform === 'win32'
		? ['rundll32', 'url.dll,FileProtocolHandler', url]
		: ['xdg-open', url]
	const child = spawn(program!, args, { stdio: 'ignore', detached: true })
	child.on('error', () => undefined)
	child.unref()
}
