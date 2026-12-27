import { afterEach, beforeEach, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { FakeNuaSite } from './fake-nua-site'

export const CLI = join(import.meta.dir, '..', '..', 'src', 'index.ts')
export const TOKEN = 'nmo_organization'

/** Of the running test: a fake Nua Site, a home folder of its own and an empty folder for the site in it. */
export let nua: FakeNuaSite
export let workspace: string
export let folder: string

export function useFakeNuaSite(): void {
	beforeEach(async () => {
		nua = await FakeNuaSite.start()
		workspace = realpathSync(mkdtempSync(join(tmpdir(), 'nua-cli-')))
		folder = join(workspace, 'site')
		mkdirSync(folder)
	})

	afterEach(() => {
		nua.stop()
		rmSync(workspace, { recursive: true, force: true })
	})
}

export function write(files: Record<string, string | Uint8Array>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(folder, path)), { recursive: true })
		writeFileSync(join(folder, path), content)
	}
}

function start(args: string[], env: Record<string, string | undefined> = {}) {
	return Bun.spawn([process.execPath, CLI, ...args], {
		cwd: folder,
		env: {
			PATH: process.env.PATH,
			HOME: workspace,
			XDG_CONFIG_HOME: join(workspace, 'config'),
			NUA_RETRY_DELAY_MS: '1',
			NUA_HOST: nua.origin,
			...env,
		},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	})
}

/** The real command, as a program of its own. */
export async function run(args: string[], env?: Record<string, string | undefined>) {
	const child = start(args, env)
	const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
	return { out, err, exit }
}

/** With a token from the environment and --json, as an agent or CI runs it. */
export async function agent(...args: string[]) {
	const { out, err, exit } = await run([...args, '--json'], { NUA_TOKEN: TOKEN })
	expect(out + err).not.toContain(TOKEN)
	return { exit, answer: JSON.parse(out) }
}

export function visit(url: string): Promise<number> {
	return new Promise((resolve, reject) => {
		get(url, response => {
			response.resume()
			resolve(response.statusCode ?? 0)
		}).on('error', reject)
	})
}

export const credentials = () => join(workspace, 'config', 'nua', 'credentials.json')

/** Starts the sign-in and gives the address it prints for the browser. */
export async function startLogin() {
	const child = start(['login', '--no-browser'])
	let err = ''
	const reader = child.stderr.getReader()
	const decoder = new TextDecoder()
	while (!err.includes('Waiting for you')) {
		const { value, done } = await reader.read()
		if (done) throw new Error(`nua login ended: ${err}`)
		err += decoder.decode(value)
	}
	return { child, url: /http\S+authorize\S+/.exec(err)?.[0] ?? '' }
}

export async function login(): Promise<string> {
	const { child, url } = await startLogin()
	expect(await visit(nua.approve(url))).toBe(200)
	const out = await new Response(child.stdout).text()
	expect(await child.exited).toBe(0)
	return out
}
