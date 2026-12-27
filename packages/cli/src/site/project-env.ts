import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { constants } from 'node:os'
import { dirname, join } from 'node:path'
import { usageError } from './errors.ts'

/** The settings of these commands, and what to do instead of having them in a file of the site. */
const OWN_SETTINGS = new Map([
	['NUA_HOST', 'Remove it from that file and give the host with --host.'],
	['NUA_TOKEN', 'Remove it from that file and set it in your shell or in the settings of the CI job.'],
	['XDG_CONFIG_HOME', 'Remove it from that file.'],
])

/** Set for everybody who is signed in to a computer. Bun never replaces what is already set, so these are not from a file. */
const ALWAYS_SET = new Set(['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'SYSTEMROOT'])

/** Every file Bun may have loaded before the command started. Which ones it did depends on NODE_ENV. */
const FILES = ['', '.development', '.production', '.test'].flatMap(mode => [`.env${mode}`, `.env${mode}.local`])

/** Tells the command started again where the person is. */
const FOLDER = 'NUA_STARTED_IN'

/**
 * Bun puts the .env files of the current folder into the environment, where nobody can tell them from what the person has set.
 * Among them may be a host, a proxy or an end to checking certificates, and a site does not decide where the sign-in goes. So
 * when a file may have set anything, the command runs once more without all of it, from its own folder, where Bun finds no such
 * file. Returns the exit code of that run, or null when this one may go on.
 */
export async function runWithoutProjectEnv(): Promise<number | null> {
	const ownFolder = dirname(Bun.main)
	const startedIn = process.env[FOLDER]
	if (startedIn !== undefined && realPath(process.cwd()) === realPath(ownFolder)) {
		process.chdir(startedIn)
		return null
	}
	const named = namedInFiles(process.cwd(), process.env)
	for (const [name, file] of named) {
		const next = OWN_SETTINGS.get(name)
		if (next !== undefined) throw usageError(`${name} is in ${file} of this folder, so it is not clear whether you or the site has set it.`, next)
	}
	if (named.size === 0) return null

	const env = { ...process.env }
	for (const name of named.keys()) delete env[name]
	env[FOLDER] = process.cwd()
	return run([Bun.main, ...process.argv.slice(2)], ownFolder, env)
}

/**
 * The variables whose names occur in an .env file of the folder, with that file. Anywhere in it, also in a comment: a file cannot
 * set a variable it does not name, and so nothing depends on reading the file exactly as Bun does.
 */
export function namedInFiles(folder: string, env: NodeJS.ProcessEnv, read = readText): Map<string, string> {
	const named = new Map<string, string>()
	for (const file of FILES) {
		const text = read(join(folder, file))
		if (text === '') continue
		for (const name of Object.keys(env)) {
			if (ALWAYS_SET.has(name.toUpperCase()) || named.has(name)) continue
			const escaped = name.replace(/[^\w]/g, '\\$&')
			if (new RegExp(`(?<!\\w)${escaped}(?!\\w)`, 'i').test(text)) named.set(name, file)
		}
	}
	return named
}

/** One folder can be written in more ways, through a link or in another letter case. */
function realPath(folder: string): string {
	try {
		return realpathSync.native(folder)
	} catch {
		return folder
	}
}

function readText(file: string): string {
	try {
		// Without the zeros a file in UTF-16 reads the same.
		return readFileSync(file, 'latin1').replaceAll('\0', '')
	} catch {
		// What cannot be read here, Bun could not read either.
		return ''
	}
}

function run(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, { cwd, env, stdio: 'inherit' })
		// Ctrl+C reaches both; this one waits for the other to end.
		const stay = () => undefined
		const pass = (signal: NodeJS.Signals) => void child.kill(signal)
		process.on('SIGINT', stay)
		process.on('SIGTERM', pass)
		process.on('SIGHUP', pass)
		child.on('error', reject)
		child.on('close', (code, signal) => {
			process.off('SIGINT', stay)
			process.off('SIGTERM', pass)
			process.off('SIGHUP', pass)
			resolve(code ?? 128 + (signal === null ? 0 : constants.signals[signal]))
		})
	})
}
