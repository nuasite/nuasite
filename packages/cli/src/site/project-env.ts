import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { usageError } from './errors.ts'

/** They decide where the sign-in goes and where it is kept. */
const PERSONAL = ['NUA_HOST', 'XDG_CONFIG_HOME']

/** Every file Bun may have loaded before the command started. Which ones it did depends on NODE_ENV. */
const FILES = ['', '.development', '.production', '.test'].flatMap(mode => [`.env${mode}`, `.env${mode}.local`])

/**
 * Bun puts the .env of the current folder into the environment, where it looks like something the person has set. A site does
 * not get to say where the sign-in goes, so a setting that is in such a file is refused, not guessed about.
 */
export function refuseProjectSettings(folder: string, env: NodeJS.ProcessEnv, read = readText): void {
	const names = PERSONAL.filter(name => env[name])
	if (names.length === 0) return
	for (const file of FILES) {
		const text = read(join(folder, file))
		const name = names.find(name => new RegExp(`^\\s*(?:export\\s+)?${name}\\s*[=:]`, 'm').test(text))
		if (name !== undefined) {
			throw usageError(
				`${name} is set in ${file} of this folder, and a site may not decide where your sign-in goes.`,
				name === 'NUA_HOST' ? 'Remove it from that file and give the host with --host.' : 'Remove it from that file.',
			)
		}
	}
}

function readText(file: string): string {
	try {
		return readFileSync(file, 'utf8')
	} catch {
		// What cannot be read here, Bun could not read either.
		return ''
	}
}
