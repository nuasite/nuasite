import { spawn } from 'node:child_process'
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util'
import { EXIT, SiteError, usageError } from './errors.ts'
import { chosenHost, DEFAULT_HOST } from './host.ts'
import { runWithoutProjectEnv } from './project-env.ts'
import { signIn, signOut } from './sign-in.ts'

export type SiteCommand = 'login' | 'logout'

const OPTIONS = {
	host: { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
	'no-browser': { type: 'boolean' },
} satisfies ParseArgsOptionsConfig

/** Besides --host, --json and --help, which every command takes. */
const OWN_OPTIONS: Record<SiteCommand, string[]> = {
	login: ['no-browser'],
	logout: [],
}

const HELP: Record<SiteCommand, string> = {
	login: `Usage: nua login [--no-browser] [--host <address>] [--json]

Signs you in to Nua Site through your browser. --no-browser only prints the address to open.
Without a person at the computer (CI), set NUA_TOKEN instead.`,
	logout: `Usage: nua logout [--host <address>] [--json]

Ends the sign-in and forgets it on this computer.`,
}

interface Flags {
	host?: string
	json?: boolean
	help?: boolean
	'no-browser'?: boolean
}

interface Outcome {
	/** The whole answer for --json. */
	data: Record<string, unknown>
	/** The same for a person. */
	text: string
}

interface Context {
	flags: Flags
	env: NodeJS.ProcessEnv
	/** News for a person while the command runs. Never on standard output, which carries the result. */
	say(text: string): void
}

/** Runs one of the commands that work with Nua Site and prints its result. Returns the exit code. */
export async function runSiteCommand(command: SiteCommand, args: string[]): Promise<number> {
	const isJson = args.includes('--json')
	try {
		const flags = parse(command, args)
		if (flags.help) {
			console.log(HELP[command])
			return EXIT.ok
		}
		const exitCode = await runWithoutProjectEnv()
		if (exitCode !== null) return exitCode
		const { data, text } = await RUN[command]({
			flags,
			env: process.env,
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

/** Sentences of a server may hold characters that steer a terminal. */
function printable(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}]/gu, character => (character === '\n' ? character : '\uFFFD'))
}

function parse(command: SiteCommand, args: string[]): Flags {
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
	if (parsed.positionals.length > 0) throw usageError(`nua ${command} takes no more arguments.`, HELP[command])
	return parsed.values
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
		return { data: { host }, text: `You are signed in to ${host}.` }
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
