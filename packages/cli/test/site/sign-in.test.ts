import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { FakeNuaSite } from './fake-nua-site'
import { credentials, login, nua, run, startLogin, TOKEN, useFakeNuaSite, visit } from './harness'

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
		expect(readdirSync(dirname(credentials()))).toEqual(['credentials.json'])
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

describe('what is typed', () => {
	test.each(['http://example.com', 'https://user:pw@example.com', 'https://example.com/path', 'ftp://127.0.0.1', ''])(
		'the host %j is refused',
		async host => {
			const { exit, err } = await run(['logout', '--host', host])
			expect(exit).toBe(2)
			expect(err).not.toContain('pw')
		},
	)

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
