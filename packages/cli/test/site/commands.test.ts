import { describe, expect, test } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { FakeNuaSite, hashOf } from './fake-nua-site'
import { agent, CLI, folder, login, nua, run, TOKEN, useFakeNuaSite, workspace, write } from './harness'

const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0xFF, 0xFE])

useFakeNuaSite()

async function linked(files: Record<string, string>): Promise<void> {
	nua.fill(files)
	expect((await agent('link', 'bakery')).exit).toBe(0)
}

describe('the sign-in in use', () => {
	test('commands at the same time renew an ended token once', async () => {
		await login()
		nua.fill({ 'src/pages/index.astro': 'a' })
		expect((await run(['link', 'bakery'])).exit).toBe(0)
		nua.expireAccessTokens()
		const results = await Promise.all([run(['draft']), run(['draft']), run(['draft'])])
		expect(results.map(result => result.exit)).toEqual([0, 0, 0])
		expect(nua.renewals).toBe(1)
	})

	test('a sign-in the host has ended is forgotten, and the command says to sign in again', async () => {
		await login()
		nua.endSignIns()
		for (const args of [['link', 'bakery'], ['link', 'bakery']]) {
			const { exit, err } = await run(args)
			expect(exit).toBe(3)
			expect(err).toContain('nua login')
		}
	})

	test('a sign-in for one host is not used for another', async () => {
		await login()
		const other = await FakeNuaSite.start()
		try {
			writeFileSync(join(folder, 'nua.json'), JSON.stringify({ host: other.origin, project: 'bakery' }))
			expect((await run(['draft'], { NUA_HOST: undefined })).exit).toBe(3)
			expect(other.seen).toEqual([])
		} finally {
			other.stop()
		}
	})

	test('a token from the environment does not go to a host only nua.json names', async () => {
		writeFileSync(join(folder, 'nua.json'), JSON.stringify({ host: nua.origin, project: 'bakery' }))
		const { exit, err } = await run(['draft'], { NUA_HOST: undefined, NUA_TOKEN: TOKEN })
		expect(exit).toBe(2)
		expect(err).not.toContain(TOKEN)
		expect(nua.seen).toEqual([])
	})

	test('a redirect is not followed', async () => {
		const other = await FakeNuaSite.start()
		try {
			nua.intercept = (_request, response) => {
				response.writeHead(307, { location: `${other.origin}/mcp` }).end()
				return true
			}
			expect((await agent('link', 'bakery')).answer.error.code).toBe('redirected')
			expect(other.seen).toEqual([])
		} finally {
			other.stop()
		}
	})
})

describe('a new site from a folder', () => {
	const FILES = { 'package.json': '{"name":"mine"}', 'src/pages/index.astro': '<h1>Bread</h1>', 'public/logo.png': PNG, 'public/empty.txt': '' }

	test('create, push, draft and publish', async () => {
		write(FILES)
		const created = await agent('create', 'Bakery')
		expect(created).toMatchObject({ exit: 0, answer: { ok: true, created: true, project: { slug: 'bakery' } } })
		expect(JSON.parse(readFileSync(join(folder, 'nua.json'), 'utf8'))).toEqual({ host: nua.origin, project: 'bakery', projectId: nua.project.id })

		const pushed = await agent('push', '--yes')
		expect(pushed).toMatchObject({
			exit: 0,
			answer: {
				ok: true,
				commit: 'commit-1',
				changed: 3,
				removed: 1,
				refused: [{ path: 'package.json', reason: 'protected' }],
				previewUrl: 'https://preview.example/',
				published: false,
			},
		})
		// The starter's other page is gone, its settings and dependencies stay.
		expect(nua.paths).toEqual(['astro.config.mjs', 'package.json', 'public/empty.txt', 'public/logo.png', 'src/pages/index.astro', 'tsconfig.json'])
		expect(nua.site.get('public/logo.png')).toEqual(PNG)
		expect(nua.text('package.json')).toBe('{"name":"starter"}')
		expect(nua.text('src/pages/index.astro')).toBe('<h1>Bread</h1>')

		expect((await agent('draft', '--path', '/about')).answer.previewUrl).toBe('https://preview.example/about')
		const publish = await agent('publish', '-m', 'New bread')
		expect(publish.answer).toMatchObject({ publishUrl: `${nua.origin}/app/action/abc`, published: false })
		expect(nua.toolCalls('request_publish')[0]?.arguments).toEqual({ project: 'bakery', summary: 'New bread', path: '/' })
	})

	test('a starter page somebody changed before the first push is not overwritten', async () => {
		write(FILES)
		await agent('create', 'Bakery')
		nua.site.set('src/pages/index.astro', Buffer.from('edited in Nua Site'))
		const { exit, answer } = await agent('push', '--yes')
		expect(exit).toBe(4)
		expect(answer.error.files).toEqual(['src/pages/index.astro'])
		expect(nua.commits).toBe(0)
	})

	test('a lost answer to create does not lead to a second site or a second try by hand', async () => {
		let lost = false
		nua.intercept = ({ body }, response) => {
			if (lost || !body.includes('create_project')) return false
			lost = true
			response.destroy()
			return true
		}
		expect((await agent('create', 'Bakery')).answer.created).toBe(true)
	})

	test('a folder that belongs to a site does not start another one', async () => {
		await linked({})
		const { exit, answer } = await agent('create', 'Second')
		expect(exit).toBe(1)
		expect(answer.error.code).toBe('already_linked')
		expect(nua.toolCalls('create_project')).toEqual([])
	})
})

describe('push', () => {
	test('shows the first push and sends nothing until somebody agrees', async () => {
		write({ 'src/pages/index.astro': 'a' })
		await linked({})
		const { exit, answer } = await agent('push')
		expect(exit).toBe(5)
		expect(answer.error).toMatchObject({ code: 'confirmation_needed', plan: { files: [{ path: 'src/pages/index.astro', size: 1 }] } })
		expect(nua.seen.filter(request => request.path.startsWith('/site-push'))).toEqual([])

		const dry = await run(['push', '--dry-run'])
		expect(dry.exit).toBe(0)
		expect(dry.out).toContain('src/pages/index.astro')
	})

	test('sends only what is missing, deletes what was deleted and leaves the rest of the site alone', async () => {
		write({ 'src/pages/index.astro': 'home', 'src/pages/old.astro': 'old', 'public/photo.jpg': 'photo' })
		await linked({ 'public/photo.jpg': 'photo', 'src/from-nua.astro': 'theirs' })
		expect((await agent('push', '--yes')).answer).toMatchObject({ changed: 2, unchanged: 1 })
		expect(nua.sentFiles).toEqual(['home', 'old'])

		nua.seen.length = 0
		write({ 'src/pages/index.astro': 'home 2' })
		rmSync(join(folder, 'src/pages/old.astro'))
		expect((await agent('push')).answer).toMatchObject({ changed: 1, removed: 1 })
		expect(nua.sentFiles).toEqual(['home 2'])
		expect(nua.paths).toEqual(['public/photo.jpg', 'src/from-nua.astro', 'src/pages/index.astro'])
		expect((await agent('push')).answer).toMatchObject({ commit: null, changed: 0, removed: 0 })
	})

	test('goes over dropped connections', async () => {
		write({ 'a.txt': 'a', 'b.txt': 'b' })
		await linked({})
		const dropped = new Set<string>()
		nua.intercept = ({ path }, response) => {
			if (!path.startsWith('/site-push') || dropped.has(path)) return false
			dropped.add(path)
			response.destroy()
			return true
		}
		expect(await agent('push', '--yes')).toMatchObject({ exit: 0, answer: { changed: 2 } })
		expect(dropped.size).toBe(4)
	})

	test('cut off for good, the next push sends the rest', async () => {
		write({ 'a.txt': 'a', 'b.txt': 'b' })
		await linked({})
		const hashOfB = hashOf('b').slice('sha256:'.length)
		nua.intercept = ({ path }, response) => {
			if (!path.endsWith(hashOfB)) return false
			response.destroy()
			return true
		}
		const { exit, answer } = await agent('push', '--yes')
		expect(exit).toBe(6)
		// The push link is a secret.
		expect(JSON.stringify(answer)).not.toContain('site-push')
		expect(nua.paths).toEqual([])

		nua.intercept = null
		nua.seen.length = 0
		expect((await agent('push', '--yes')).answer).toMatchObject({ changed: 2 })
		expect(nua.sentFiles).toEqual(['b'])
	})

	test.each([true, false])('when only the last answer is lost, it still tells what changed (link spent: %p)', async isSpent => {
		write({ 'a.txt': 'a' })
		await linked({})
		let lost = false
		nua.intercept = ({ path }, response) => {
			if (lost || !path.endsWith('/finish')) return false
			lost = true
			// The push lands and nobody hears of it.
			nua.site.set('a.txt', Buffer.from('a'))
			nua.commits++
			if (isSpent) nua.spendPushLinks()
			response.destroy()
			return true
		}
		expect(await agent('push', '--yes')).toMatchObject({ exit: 0, answer: { changed: 1 } })
	})

	test('waits while somebody works in the draft', async () => {
		write({ 'a.txt': 'a' })
		await linked({})
		let left = 3
		nua.intercept = ({ path }, response) => {
			if (!path.endsWith('/finish') || left-- <= 0) return false
			response.writeHead(409).end(JSON.stringify({ error: { type: 'busy', message: 'Busy.' } }))
			return true
		}
		expect((await agent('push', '--yes')).exit).toBe(0)
	})

	test('stops at a file somebody else has in another version, until told to overwrite', async () => {
		write({ 'a.txt': 'mine', 'b.txt': 'b' })
		await linked({ 'a.txt': 'theirs' })
		const { exit, answer } = await agent('push', '--yes')
		expect(exit).toBe(4)
		expect(answer.error).toMatchObject({ code: 'conflict', files: ['a.txt'] })
		expect(nua.text('a.txt')).toBe('theirs')
		expect(nua.text('b.txt')).toBeUndefined()

		expect((await agent('push', '--yes', '--overwrite')).exit).toBe(0)
		expect(nua.text('a.txt')).toBe('mine')
	})

	test('keeps what was changed in Nua Site and not here, also after a publish', async () => {
		write({ 'a.txt': 'a', 'b.txt': 'b' })
		await linked({})
		await agent('push', '--yes')
		nua.site.set('a.txt', Buffer.from('edited in Nua Site'))
		nua.sessionId = 'session-2'
		write({ 'b.txt': 'b 2' })
		expect((await agent('push')).answer).toMatchObject({ changed: 1, keptFromSite: ['a.txt'] })
		expect(nua.text('a.txt')).toBe('edited in Nua Site')
		expect(nua.text('b.txt')).toBe('b 2')

		// Changed on both sides, somebody has to decide.
		write({ 'a.txt': 'a 2' })
		expect((await agent('push')).exit).toBe(4)
		expect(nua.text('a.txt')).toBe('edited in Nua Site')
	})

	test('sends everything again when the draft was thrown away', async () => {
		write({ 'a.txt': 'new', 'b.txt': 'b' })
		await linked({ 'a.txt': 'published' })
		await agent('push', '--yes', '--overwrite')
		nua.fill({ 'a.txt': 'published' })
		nua.sessionId = 'session-2'
		expect((await agent('push')).answer).toMatchObject({ changed: 2, keptFromSite: [] })
		expect(nua.text('a.txt')).toBe('new')
	})

	test('says plainly which file the site refuses and sends nothing', async () => {
		write({ 'a.txt': 'a' })
		await linked({})
		nua.intercept = ({ method, path }, response) => {
			if (method !== 'PUT' || path.includes('/files/')) return false
			response.writeHead(422).end(
				JSON.stringify({ error: { type: 'refused', message: 'No.', problems: [{ path: 'a.txt', reason: 'duplicate' }], total: 1 } }),
			)
			return true
		}
		const { exit, err } = await run(['push', '--yes'], { NUA_TOKEN: TOKEN })
		expect(exit).toBe(1)
		expect(err).toContain('a.txt: another file has the same name in a different letter case')
		expect(nua.sentFiles).toEqual([])
	})

	test('a refusal this version does not know is shown in the words of the server', async () => {
		write({ 'a.txt': 'a' })
		await linked({})
		nua.intercept = ({ method, path }, response) => {
			if (method !== 'PUT' || path.includes('/files/')) return false
			response.writeHead(422).end(JSON.stringify({ error: { type: 'something_new', message: 'Too many folders.' } }))
			return true
		}
		expect(await agent('push', '--yes')).toMatchObject({ exit: 1, answer: { error: { code: 'something_new', message: 'Too many folders.' } } })
	})

	test('does not write into another project the token happens to reach', async () => {
		write({ 'a.txt': 'a' })
		await linked({})
		nua.project.id = '22222222-2222-4222-8222-222222222222'
		expect((await agent('push', '--yes')).answer.error.code).toBe('another_project')
		expect(nua.toolCalls('create_push_link')).toEqual([])
	})

	test('works from a folder inside the site', async () => {
		write({ 'src/pages/index.astro': 'a' })
		await linked({})
		const child = Bun.spawn([process.execPath, CLI, 'push', '--dry-run', '--json'], {
			cwd: join(folder, 'src/pages'),
			env: { PATH: process.env.PATH, HOME: workspace },
			stdout: 'pipe',
		})
		expect(JSON.parse(await new Response(child.stdout).text()).files).toEqual([{ path: 'src/pages/index.astro', size: 1 }])
	})
})

test('a folder without a site says how to get one', async () => {
	const { exit, answer } = await agent('push')
	expect(exit).toBe(1)
	expect(answer.error.next).toContain('nua create')
})
