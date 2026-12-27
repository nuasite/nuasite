import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { type AddressInfo, connect } from 'node:net'
import { dirname, join } from 'node:path'
import { tokenSource } from '../../src/site/sign-in'
import { FakeNuaSite } from './fake-nua-site'
import { CLI, credentials, folder, login, nua, run, startLogin, TOKEN, useFakeNuaSite, visit, workspace, write } from './harness'

useFakeNuaSite()

const stored = () => JSON.parse(readFileSync(credentials(), 'utf8')).hosts[nua.origin]

describe('signing in', () => {
	test('goes through the browser and keeps the sign-in where only the user can read it', async () => {
		const out = await login()
		const { accessToken, refreshToken } = stored()
		expect(accessToken).toStartWith('nmc_')
		expect(out).not.toContain(accessToken)
		expect(out).not.toContain(refreshToken)
		expect(statSync(credentials()).mode & 0o777).toBe(0o600)
		expect(statSync(dirname(credentials())).mode & 0o777).toBe(0o700)
		// Nothing is left of the file it was written through.
		expect(readdirSync(dirname(credentials())).toSorted()).toEqual(['credentials.json', 'credentials.json.lock'])
		expect(statSync(`${credentials()}.lock`)).toMatchObject({ size: 0 })
		expect(statSync(`${credentials()}.lock`).mode & 0o777).toBe(0o600)
	})

	test('an answer that is not for this sign-in is refused and the right one still works', async () => {
		const { child, url } = await startLogin()
		const answer = new URL(nua.approve(url))
		const foreign = new URL(answer)
		foreign.searchParams.set('state', 'other')
		expect(await visit(foreign.toString())).toBe(400)
		const elsewhere = new URL(answer)
		elsewhere.searchParams.set('iss', 'https://other.example')
		expect(await visit(elsewhere.toString())).toBe(400)
		expect(await visit(answer.toString())).toBe(200)
		expect(await child.exited).toBe(0)
	})

	test('refused in the browser, it says so and stores nothing', async () => {
		const { child, url } = await startLogin()
		const answer = new URL(nua.approve(url))
		answer.searchParams.delete('code')
		answer.searchParams.set('error', 'access_denied')
		await visit(answer.toString())
		expect(await child.exited).toBe(3)
		expect(existsSync(credentials())).toBe(false)
	})

	test('signing in again ends the sign-in before', async () => {
		await login()
		const { refreshToken } = stored()
		chmodSync(credentials(), 0o644)
		await login()
		expect(nua.revoked).toEqual([refreshToken])
		expect(stored().refreshToken).not.toBe(refreshToken)
		expect(statSync(credentials()).mode & 0o777).toBe(0o600)
	})

	test('signing out ends it at the host and forgets it here', async () => {
		await login()
		const { refreshToken } = stored()
		expect((await run(['logout'])).exit).toBe(0)
		expect(nua.revoked).toEqual([refreshToken])
		expect(readFileSync(credentials(), 'utf8')).not.toContain('nm')
	})

	test('signing out forgets it here also when the host cannot be reached', async () => {
		await login()
		nua.intercept = (_request, response) => {
			response.destroy()
			return true
		}
		const { exit, out } = await run(['logout', '--json'])
		expect(exit).toBe(0)
		expect(JSON.parse(out)).toMatchObject({ ok: true, wasSignedIn: true, endedAtHost: false })
		expect(stored()).toBeUndefined()
	})

	test('signing out removes also an entry that points elsewhere, and sends its token nowhere', async () => {
		await login()
		const content = JSON.parse(readFileSync(credentials(), 'utf8'))
		content.hosts[nua.origin].tokenEndpoint = 'https://elsewhere.example/token'
		writeFileSync(credentials(), JSON.stringify(content))
		const { exit, out } = await run(['logout', '--json'])
		expect(exit).toBe(0)
		expect(JSON.parse(out)).toMatchObject({ wasSignedIn: true, endedAtHost: false })
		expect(readFileSync(credentials(), 'utf8')).not.toContain('nm')
		expect(nua.revoked).toEqual([])
	})

	test.each(['{"hosts": {"https://', '["nmr_token"]', '{"hosts": "nmr_token"}'])('signing out removes a damaged file: %s', async damaged => {
		await login()
		writeFileSync(credentials(), damaged)
		expect(JSON.parse((await run(['logout', '--json'])).out)).toMatchObject({ wasSignedIn: true, endedAtHost: false })
		expect(existsSync(credentials())).toBe(false)
		expect(JSON.parse((await run(['logout', '--json'])).out)).toMatchObject({ wasSignedIn: false })
	})

	test('a sign-in that cannot be stored is ended at the host', async () => {
		const { child, url } = await startLogin()
		// In the way of the file, so that it cannot be written once the browser is done.
		mkdirSync(credentials())
		await visit(nua.approve(url))
		expect(await child.exited).toBe(1)
		expect(nua.revoked).toHaveLength(1)
		expect(nua.revoked[0]).toStartWith('nmr_')
	})

	test('when nothing can be stored it says so before the browser opens', async () => {
		mkdirSync(credentials(), { recursive: true })
		const { exit, out } = await run(['login', '--no-browser', '--json'])
		expect(exit).toBe(1)
		expect(JSON.parse(out).error.code).toBe('store_unusable')
		expect(nua.seen).toEqual([])
	})

	test('it does not wait for a spare connection the browser keeps open', async () => {
		const { child, url } = await startLogin()
		const spare = connect(Number(new URL(new URL(url).searchParams.get('redirect_uri') ?? '').port), '127.0.0.1')
		spare.on('error', () => undefined)
		await once(spare, 'connect')
		await visit(nua.approve(url))
		const since = Date.now()
		expect(await child.exited).toBe(0)
		expect(Date.now() - since).toBeLessThan(4000)
		spare.destroy()
	}, 20_000)

	test('without a person at the computer it asks for a token instead', async () => {
		const { exit, err } = await run(['login'], { CI: 'true' })
		expect(exit).toBe(2)
		expect(err).toContain('NUA_TOKEN')
	})

	test('a host that sends the sign-in somewhere else is refused', async () => {
		const other = await FakeNuaSite.start()
		try {
			nua.intercept = ({ path }, response) => {
				if (!path.startsWith('/.well-known/oauth-authorization-server')) return false
				response.end(
					JSON.stringify({
						issuer: `${nua.origin}/api/auth`,
						authorization_endpoint: `${nua.origin}/api/auth/oauth2/authorize`,
						token_endpoint: `${other.origin}/api/auth/oauth2/token`,
						code_challenge_methods_supported: ['S256'],
					}),
				)
				return true
			}
			const { exit, out } = await run(['login', '--no-browser', '--json'])
			expect(exit).toBe(1)
			expect(JSON.parse(out).error.code).toBe('not_nua_site')
			expect(other.seen).toEqual([])
		} finally {
			other.stop()
		}
	})
})

describe('renewing the sign-in', () => {
	test.each([429, 503])('a host that asks for a long wait (%d) ends it at once, and the sign-in stays for the next command', async status => {
		await login()
		const content = JSON.parse(readFileSync(credentials(), 'utf8'))
		content.hosts[nua.origin].expiresAt = 0
		writeFileSync(credentials(), JSON.stringify(content))
		const env = { XDG_CONFIG_HOME: join(workspace, 'config') }
		nua.intercept = (_request, response) => {
			response.writeHead(status, { 'retry-after': '60' }).end()
			return true
		}
		const since = Date.now()
		await expect(tokenSource(nua.origin, env).token()).rejects.toMatchObject({ code: 'unavailable' })
		expect(Date.now() - since).toBeLessThan(3000)
		nua.intercept = null
		expect(await tokenSource(nua.origin, env).token()).toStartWith('nmc_')
		expect(nua.renewals).toBe(1)
	})
})

describe('what is typed', () => {
	test.each(['http://example.com', 'https://user:pw@example.com', 'https://example.com/path', 'ftp://127.0.0.1', ''])(
		'the host %j is refused',
		async host => {
			const { exit, err } = await run(['logout', '--host', host])
			expect(exit).toBe(2)
			expect(err).not.toContain('pw')
		},
	)

	test('a host the site sets in its own env file is refused, and nothing is stored where that file says', async () => {
		write({ '.env.development': `NUA_HOST=${nua.origin}\nXDG_CONFIG_HOME=${join(folder, 'public')}\n` })
		const { exit, err } = await run(['logout'], { NUA_HOST: undefined, XDG_CONFIG_HOME: undefined })
		expect(exit).toBe(2)
		expect(err).toContain('.env.development')
		expect(existsSync(join(folder, 'public'))).toBe(false)
		expect(nua.seen).toEqual([])
	})

	test('nor can that file turn off the check of certificates', async () => {
		const [key, cert] = [join(workspace, 'tls-key'), join(workspace, 'tls-cert')]
		const made = spawnSync('openssl', [
			'req',
			'-x509',
			'-newkey',
			'rsa:2048',
			'-nodes',
			'-days',
			'1',
			'-subj',
			'/CN=127.0.0.1',
			'-keyout',
			key,
			'-out',
			cert,
		])
		expect(made.status).toBe(0)
		let requests = 0
		const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_request, response) => {
			requests++
			response.end('{}')
		})
		server.listen(0, '127.0.0.1')
		await once(server, 'listening')
		try {
			const args = ['login', '--no-browser', '--host', `https://127.0.0.1:${(server.address() as AddressInfo).port}`]
			// Set by the person, it counts.
			expect((await run(args, { NODE_TLS_REJECT_UNAUTHORIZED: '0' })).exit).toBe(1)
			expect(requests).toBe(1)
			write({ '.env.development': 'NODE_TLS_REJECT_UNAUTHORIZED=0\n' })
			expect((await run(args)).exit).toBe(6)
			expect(requests).toBe(1)
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})

	test('with an env file that names other things the command works in the same folder', async () => {
		await login()
		write({ '.env.development': 'CI=true\nDATABASE_URL=x\n' })
		const { exit, out } = await run(['logout', '--json'])
		expect(exit).toBe(0)
		expect(JSON.parse(out)).toMatchObject({ ok: true, wasSignedIn: true, endedAtHost: true })
	})

	test('an env file one folder up is not loaded, so it changes nothing', async () => {
		write({ 'package.json': '{}', '.env.development': `NUA_HOST=${nua.origin}\n`, 'sub/package.json': '{}' })
		const child = Bun.spawn([process.execPath, CLI, 'logout', '--json'], {
			cwd: join(folder, 'sub'),
			env: { PATH: process.env.PATH, HOME: workspace },
			stdout: 'pipe',
		})
		expect(JSON.parse(await new Response(child.stdout).text())).toMatchObject({ host: 'https://app.nuasite.com', wasSignedIn: false })
	})

	test('a command started again works in the folder the person is in and ends with the same exit code', async () => {
		const child = Bun.spawn([process.execPath, CLI, 'login', '--json'], {
			cwd: dirname(CLI),
			env: { PATH: process.env.PATH, HOME: workspace, NUA_STARTED_IN: folder, CI: 'true' },
			stdout: 'pipe',
		})
		expect(JSON.parse(await new Response(child.stdout).text()).error.code).toBe('usage')
		expect(await child.exited).toBe(2)
	})

	test('a token given as an argument is refused and not repeated', async () => {
		for (const args of [['--token', TOKEN], [`--token=${TOKEN}`]]) {
			const { exit, out, err } = await run(['login', ...args])
			expect(exit).toBe(2)
			expect(out + err).not.toContain(TOKEN)
			expect(err).toContain('NUA_TOKEN')
		}
	})

	test('a command nua does not know is still an error', async () => {
		expect(await run(['deploy'])).toMatchObject({ exit: 1, err: 'Unknown command: deploy\n' })
	})

	test('an option of another command is refused', async () => {
		const { exit, err } = await run(['logout', '--no-browser'])
		expect(exit).toBe(2)
		expect(err).toContain('--no-browser')
	})
})
