import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { configDirectory, withLock } from '../../src/site/private-store'
import { refuseProjectSettings } from '../../src/site/project-env'

let directory: string
const file = () => join(directory, 'credentials.json')
const log = () => join(directory, 'log')
const logged = () => (existsSync(log()) ? readFileSync(log(), 'utf8').trim().split('\n') : [])

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), 'nua-store-'))
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

function holder(ms: number) {
	return Bun.spawn([process.execPath, join(import.meta.dir, 'hold-lock.ts'), file(), log(), String(ms)], { stdout: 'ignore', stderr: 'inherit' })
}

async function untilLogged(count: number) {
	while (logged().length < count) await Bun.sleep(20)
}

describe('the lock', () => {
	test('processes that want it at once go one after another', async () => {
		const holders = [holder(150), holder(150), holder(150)]
		expect(await Promise.all(holders.map(({ exited }) => exited))).toEqual([0, 0, 0])
		expect(logged()).toEqual(['in', 'out', 'in', 'out', 'in', 'out'])
	}, 20_000)

	test('two that wait for one that died both get it, one after another and without a long wait', async () => {
		const dead = holder(60_000)
		await untilLogged(1)
		const waiting = [holder(150), holder(150)]
		await Bun.sleep(500)
		// Nobody came in while the owner lived.
		expect(logged()).toEqual(['in'])
		dead.kill('SIGKILL')
		await dead.exited
		const since = Date.now()
		expect(await Promise.all(waiting.map(({ exited }) => exited))).toEqual([0, 0])
		expect(Date.now() - since).toBeLessThan(5000)
		expect(logged()).toEqual(['in', 'in', 'out', 'in', 'out'])
	}, 20_000)

	test('holds within one process too, and ends with work that fails', async () => {
		const order: string[] = []
		const work = (name: string) => async () => {
			order.push(`${name} in`)
			await Bun.sleep(50)
			order.push(`${name} out`)
			if (name === 'a') throw new Error('failed')
		}
		const results = await Promise.allSettled([withLock(file(), work('a')), withLock(file(), work('b'))])
		expect(results.map(({ status }) => status)).toEqual(['rejected', 'fulfilled'])
		expect(order).toEqual(['a in', 'a out', 'b in', 'b out'])
	})
})

describe('settings of a site', () => {
	const refuse = (files: Record<string, string>, env: Record<string, string>) => () =>
		refuseProjectSettings('/site', env, path => files[path.replaceAll('\\', '/').replace('/site/', '')] ?? '')

	test.each([
		['.env', 'NUA_HOST=https://elsewhere.example'],
		['.env.local', 'A=1\r\n export NUA_HOST = "https://elsewhere.example"'],
		['.env.production', '\uFEFFNUA_HOST=https://elsewhere.example'],
	])('a host from %s is refused', (name, text) => {
		expect(refuse({ [name]: text }, { NUA_HOST: 'https://elsewhere.example' })).toThrow(`NUA_HOST is set in ${name}`)
	})

	test('so is the folder for the sign-in', () => {
		expect(refuse({ '.env': 'XDG_CONFIG_HOME=/site/public' }, { XDG_CONFIG_HOME: '/site/public' })).toThrow('XDG_CONFIG_HOME is set in .env')
	})

	test('what the person has set themselves is taken, whatever else the site has in its .env', () => {
		expect(refuse({ '.env': '# NUA_HOST=x\nMY_NUA_HOST=x\nA=NUA_HOST=x' }, { NUA_HOST: 'https://staging.example' })).not.toThrow()
	})

	test('a relative folder for the sign-in is ignored', () => {
		expect(configDirectory({ XDG_CONFIG_HOME: './public' })).toStartWith(homedir())
	})
})
