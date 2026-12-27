import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { EXIT, SiteError } from './errors.ts'
import { parseJson } from './json.ts'

const POSIX = process.platform !== 'win32'
/** Longer than a renewal may take. */
const LOCK_WAIT_MS = 40_000

/** The user's own folder for the sign-in and what was pushed. Never inside a site, so it cannot be pushed or committed. */
export function configDirectory(env: NodeJS.ProcessEnv): string {
	// A relative one would be inside the site; its specification says to ignore it.
	if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) return join(env.XDG_CONFIG_HOME, 'nua')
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
	writeBeside(file, `${JSON.stringify(value, null, '\t')}\n`, temporary => renameSync(temporary, file))
}

/** Throws when `writePrivateJson` could not write the file. Leaves nothing behind. */
export function requireWritable(file: string): void {
	writeBeside(file, '', temporary => rmSync(temporary))
}

function writeBeside(file: string, text: string, finish: (temporary: string) => void): void {
	const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`
	try {
		makePrivateDirectory(dirname(file))
		writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' })
		finish(temporary)
	} catch {
		rmSync(temporary, { force: true })
		throw storeError(file)
	}
}

export function removePrivateFile(file: string): void {
	rmSync(file, { force: true })
}

/**
 * Runs `work` while no other `nua` on this computer runs work under the same lock. The lock is one the operating system holds
 * for the process (through SQLite, on an empty file that stays there), so it ends with its owner, however that dies: nobody has
 * to guess whether a lock is abandoned, and nobody can remove a lock of somebody else.
 */
export async function withLock<T>(file: string, work: () => Promise<T>): Promise<T> {
	const lock = openLock(`${file}.lock`)
	try {
		const giveUpAt = Date.now() + LOCK_WAIT_MS
		while (!tryLock(lock, file)) {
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
		return await work()
	} finally {
		lock.close()
	}
}

function openLock(file: string): Database {
	try {
		makePrivateDirectory(dirname(file))
		// Only when it is missing: closing a file this process has locked would release the lock.
		if (!existsSync(file)) createEmpty(file)
		return new Database(file)
	} catch {
		throw storeError(file)
	}
}

function createEmpty(file: string): void {
	try {
		writeFileSync(file, '', { mode: 0o600, flag: 'wx' })
	} catch (error) {
		if (!isErrorCode(error, 'EEXIST')) throw error
	}
}

function tryLock(lock: Database, file: string): boolean {
	try {
		lock.run('BEGIN EXCLUSIVE')
		return true
	} catch (error) {
		if (isErrorCode(error, 'SQLITE_BUSY')) return false
		throw storeError(`${file}.lock`)
	}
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
