import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { EXIT, SiteError } from './errors.ts'
import { parseJson } from './json.ts'

const POSIX = process.platform !== 'win32'
/** Longer than anything done under a lock takes, so a lock this old was left by a process that died. */
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 70_000

/** The user's own folder for the sign-in and what was pushed. Never inside a site, so it cannot be pushed or committed. */
export function configDirectory(env: NodeJS.ProcessEnv): string {
	if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, 'nua')
	if (!POSIX && env.APPDATA) return join(env.APPDATA, 'nua')
	return join(homedir(), '.config', 'nua')
}

/** The parsed file, or null when there is none or it is damaged. Tightens a file other users could read. */
export function readPrivateJson(file: string): unknown {
	let text: string
	try {
		if (POSIX && (statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600)
		text = readFileSync(file, 'utf8')
	} catch (error) {
		if (isErrorCode(error, 'ENOENT')) return null
		throw storeError(file)
	}
	return parseJson(text)
}

/** Written beside the target under 0600 and renamed, so nobody ever sees it half written or readable by others. */
export function writePrivateJson(file: string, value: unknown): void {
	const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`
	try {
		makePrivateDirectory(dirname(file))
		writeFileSync(temporary, `${JSON.stringify(value, null, '\t')}\n`, { mode: 0o600, flag: 'wx' })
		renameSync(temporary, file)
	} catch {
		rmSync(temporary, { force: true })
		throw storeError(file)
	}
}

export function removePrivateFile(file: string): void {
	rmSync(file, { force: true })
}

/** Runs `work` while no other `nua` on this computer runs work under the same lock. */
export async function withLock<T>(file: string, work: () => Promise<T>): Promise<T> {
	const lock = `${file}.lock`
	const giveUpAt = Date.now() + LOCK_WAIT_MS
	try {
		makePrivateDirectory(dirname(file))
	} catch {
		throw storeError(file)
	}
	while (!tryLock(lock)) {
		if (Date.now() > giveUpAt) {
			throw new SiteError({
				code: 'locked',
				exit: EXIT.unavailable,
				message: 'Another nua command is still working with the sign-in.',
				next: 'Try again in a moment.',
			})
		}
		await Bun.sleep(100)
	}
	try {
		return await work()
	} finally {
		rmSync(lock, { force: true })
	}
}

function tryLock(lock: string): boolean {
	try {
		closeSync(openSync(lock, 'wx', 0o600))
		return true
	} catch (error) {
		if (!isErrorCode(error, 'EEXIST')) throw storeError(lock)
	}
	try {
		if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true })
	} catch {
		// Its owner has just removed it.
	}
	return false
}

function makePrivateDirectory(directory: string): void {
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	if (POSIX && (statSync(directory).mode & 0o077) !== 0) chmodSync(directory, 0o700)
}

export function isErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && 'code' in error && error.code === code
}

function storeError(file: string): SiteError {
	return new SiteError({
		code: 'store_unusable',
		exit: EXIT.failed,
		message: `Cannot read or write ${file}.`,
		next: 'Check that the folder belongs to you, or set XDG_CONFIG_HOME to one that does.',
	})
}
