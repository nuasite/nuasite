import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NO_STATE } from '../../src/site/link'
import { removedPaths } from '../../src/site/push'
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

	test('when a repeated create finds a site that was there, the first push deletes nothing in it', async () => {
		write({ 'src/pages/index.astro': 'mine' })
		nua.fill({ 'src/pages/theirs.astro': 'theirs' })
		nua.isAlreadyThere = true
		let failed = false
		nua.intercept = ({ body }, response) => {
			if (failed || !body.includes('create_project')) return false
			failed = true
			response.writeHead(503).end()
			return true
		}
		expect((await agent('create', 'Bakery')).answer.created).toBe(false)
		expect((await agent('push', '--dry-run')).answer.remove).toEqual([])
		expect((await agent('push', '--yes')).exit).toBe(0)
		expect(nua.paths).toEqual(['src/pages/index.astro', 'src/pages/theirs.astro'])
	})

	test('access to chosen projects only: says to sign in again for all of them, and who can', async () => {
		await login()
		nua.failure = 'needs_all_projects'
		const { exit, err } = await run(['create', 'Bakery'])
		expect(exit).toBe(1)
		expect(err).toContain(`nua login --host ${nua.origin}, and choose all projects`)
		expect(err).toContain('Only an owner or admin of the organization')
		expect(existsSync(join(folder, 'nua.json'))).toBe(false)

		// Signing in changes nothing while NUA_TOKEN is set.
		const { answer } = await agent('create', 'Bakery')
		expect(answer.error).toMatchObject({ code: 'refused', type: 'needs_all_projects' })
		expect(answer.error.next).toContain('NUA_TOKEN')
		expect(answer.error.next).not.toContain('nua login')
	})

	test.each([
		['too_many_new_projects', 1, 'tomorrow'],
		['empty_site_given_up', 6, 'again'],
		['empty_site_unsupported', 1, 'nua link'],
		['ai_budget_exhausted', 1, 'budget'],
	])('a new site refused with %s: says what to do', async (type, exit, next) => {
		nua.failure = type
		const refused = await agent('create', 'Bakery')
		expect(refused).toMatchObject({ exit, answer: { error: { type } } })
		expect(refused.answer.error.message).not.toContain('In the words of the server')
		expect(refused.answer.error.next).toContain(next)
	})

	test('any other refusal is shown in the words of the server', async () => {
		nua.failure = 'something_new'
		expect((await agent('create', 'Bakery')).answer.error).toMatchObject({ type: 'something_new', message: 'In the words of the server.' })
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

	test('--overwrite decides only what changed on both sides, and says what it replaced', async () => {
		write({ 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c' })
		await linked({})
		await agent('push', '--yes')
		nua.site.set('a.txt', Buffer.from('theirs'))
		nua.site.set('b.txt', Buffer.from('theirs'))
		nua.site.delete('c.txt')
		write({ 'a.txt': 'mine' })
		const { exit, answer } = await agent('push')
		expect(exit).toBe(4)
		expect(answer.error).toMatchObject({ files: ['a.txt'], keptFromSite: ['b.txt', 'c.txt'] })
		expect(answer.error.message).toContain('b.txt')

		expect((await agent('push', '--overwrite')).answer).toMatchObject({ overwritten: ['a.txt'], keptFromSite: ['b.txt', 'c.txt'] })
		expect(nua.text('a.txt')).toBe('mine')
		expect(nua.text('b.txt')).toBe('theirs')
		expect(nua.text('c.txt')).toBeUndefined()
	})

	test('a new page deleted in Nua Site after a publish does not come back by itself', async () => {
		write({ 'a.txt': 'a', 'new.txt': 'new' })
		await linked({ 'a.txt': 'a' })
		await agent('push', '--yes')
		nua.sessionId = 'session-2'
		nua.site.delete('new.txt')
		write({ 'a.txt': 'a 2' })
		const { exit, answer } = await agent('push')
		expect(exit).toBe(4)
		expect(answer.error).toMatchObject({ files: ['new.txt'], returned: ['new.txt'] })
		expect(nua.text('new.txt')).toBeUndefined()
		expect(nua.text('a.txt')).toBe('a')

		// Deleted here as well, there is nothing to decide.
		rmSync(join(folder, 'new.txt'))
		expect((await agent('push')).answer).toMatchObject({ ok: true, changed: 1 })
		expect(nua.paths).toEqual(['a.txt'])
	})

	test('when the draft was thrown away it asks, and --overwrite sends everything again', async () => {
		write({ 'a.txt': 'new', 'b.txt': 'b' })
		await linked({ 'a.txt': 'published' })
		await agent('push', '--yes', '--overwrite')
		nua.fill({ 'a.txt': 'published' })
		nua.sessionId = 'session-2'
		const { exit, answer } = await agent('push')
		expect(exit).toBe(4)
		expect(answer.error.returned).toEqual(['a.txt', 'b.txt'])
		expect((await agent('push', '--overwrite')).answer).toMatchObject({ changed: 2, keptFromSite: [], overwritten: ['a.txt', 'b.txt'] })
		expect(nua.text('a.txt')).toBe('new')
	})

	test('a later push names the new files before it sends them', async () => {
		write({ 'a.txt': 'a' })
		await linked({})
		await agent('push', '--yes')
		write({ 'a.txt': 'a 2', 'later.txt': 'x' })
		// The site takes nothing this time, so whatever is said was said before.
		nua.intercept = ({ path }, response) => {
			if (!path.startsWith('/site-push')) return false
			response.writeHead(422).end(JSON.stringify({ error: { type: 'something_new', message: 'No.' } }))
			return true
		}
		const refused = await run(['push', '--json'], { NUA_TOKEN: TOKEN })
		expect(refused.exit).toBe(1)
		expect(refused.err).toContain('  later.txt\n')
		expect(refused.err).not.toContain('a.txt')
		nua.intercept = null
		expect((await agent('push')).answer.newFiles).toEqual(['later.txt'])
	})

	test('a new file that sounds like a secret waits for --yes in a later push too', async () => {
		write({ 'a.txt': 'a' })
		await linked({})
		await agent('push', '--yes')
		write({ 'src/credentials.json': '{}' })
		const { exit, answer } = await agent('push')
		expect(exit).toBe(5)
		expect(answer.error.plan.maybeSecret).toEqual(['src/credentials.json'])
		expect(nua.paths).toEqual(['a.txt'])
		expect((await agent('push', '--yes')).exit).toBe(0)
		// Once agreed, it is not asked about again.
		write({ 'src/credentials.json': '{"a":1}' })
		expect((await agent('push')).exit).toBe(0)
	})

	test('a folder replaced by a file of the same name', async () => {
		write({ 'src/thing/x.txt': 'x' })
		await linked({})
		await agent('push', '--yes')
		rmSync(join(folder, 'src/thing'), { recursive: true })
		write({ 'src/thing': 'a file now' })
		expect((await agent('push', '--dry-run')).answer.remove).toEqual(['src/thing/x.txt'])
	})

	test('a name that changed only its letter case is deleted under the old one', async () => {
		write({ 'About.txt': 'x' })
		await linked({})
		await agent('push', '--yes')
		renameSync(join(folder, 'About.txt'), join(folder, 'about.txt'))
		expect((await agent('push', '--dry-run')).answer).toMatchObject({ remove: ['About.txt'], newFiles: ['about.txt'] })
	})

	test('a file left out under a name in another letter case is not deleted', () => {
		write({ 'src/about.txt': 'x' })
		const state = { ...NO_STATE, files: { 'src/About.txt': 'x', 'src/gone.txt': 'x' } }
		expect(removedPaths(folder, [], state)).toEqual(['src/gone.txt'])
	})

	test('files to be deleted are named before anything is sent', async () => {
		write({ 'a.txt': 'a', 'b.txt': 'b' })
		await linked({})
		await agent('push', '--yes')
		rmSync(join(folder, 'b.txt'))
		const { err, out } = await run(['push', '--json'], { NUA_TOKEN: TOKEN })
		expect(err).toContain('To be deleted from the draft, 1 file:\n  b.txt\n')
		expect(JSON.parse(out).removedFiles).toEqual(['b.txt'])
	})

	test('a file the site does not take is new only once', async () => {
		write({ 'a.txt': 'a', 'package.json': '{}' })
		await linked({})
		expect((await agent('push', '--yes')).answer).toMatchObject({ newFiles: ['a.txt', 'package.json'], refused: [{ path: 'package.json' }] })
		write({ 'package.json': '{"a":1}' })
		expect((await agent('push')).answer).toMatchObject({ newFiles: [], refused: [{ path: 'package.json' }] })
	})

	test('a nua.json left in the home folder does not make it a site', async () => {
		writeFileSync(join(workspace, 'nua.json'), JSON.stringify({ host: nua.origin, project: 'bakery' }))
		expect((await agent('push', '--yes')).answer.error.code).toBe('not_linked')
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

	test('a token the site says is for another project is told in the same way', async () => {
		write({ 'a.txt': 'a' })
		await linked({})
		nua.failure = 'other_project'
		const { exit, answer } = await agent('push', '--yes')
		expect(exit).toBe(1)
		expect(answer.error).toMatchObject({
			code: 'another_project',
			message: expect.stringContaining('"bakery"'),
			next: expect.stringContaining('nua link'),
		})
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

describe('in a git repository', () => {
	const git = (cwd: string, ...args: string[]) => {
		const { status, stderr } = spawnSync('git', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: workspace } })
		if (status !== 0) throw new Error(stderr)
	}
	const listed = async () => {
		const { exit, answer } = await agent('push', '--dry-run')
		return exit === 0 ? answer.files.map((file: { path: string }) => file.path) : answer.error.code
	}

	test('git says what is ignored: its settings, info/exclude, tracked files and names with accents', async () => {
		await linked({})
		git(folder, 'init')
		write({
			'.gitignore': '*.log\nléto-heslo.txt\nsmlouvy-žluté/\n',
			'.git/info/exclude': 'excluded.txt\n',
			'excluded.txt': '',
			'tracked.log': '',
			'other.log': '',
			// A Mac may have two characters on the disk for each accented letter. On Linux git takes such a name for another one.
			['léto-heslo.txt'.normalize(process.platform === 'darwin' ? 'NFD' : 'NFC')]: '',
			['smlouvy-žluté/a.txt'.normalize(process.platform === 'darwin' ? 'NFD' : 'NFC')]: '',
			'src/index.txt': '',
			'prod.env': '',
		})
		git(folder, 'add', '--force', 'tracked.log', 'prod.env')
		expect(await listed()).toEqual(['.gitignore', 'src/index.txt', 'tracked.log'])
	})

	test('a repository inside follows its own rules and those of the site', async () => {
		await linked({})
		git(folder, 'init')
		write({
			'.gitignore': '*.log\nlib/inner/private.txt\n',
			'lib/.gitignore': 'notes.md\n',
			'lib/inner/.gitignore': '*.tmp\n!debug.log\n',
			'lib/inner/a.tmp': '',
			'lib/inner/b.txt': '',
			'lib/inner/debug.log': '',
			'lib/inner/private.txt': '',
			'lib/inner/deep/notes.md': '',
			'lib/inner/deep/d.txt': '',
			'c.txt': '',
		})
		git(join(folder, 'lib/inner'), 'init')
		expect(await listed()).toEqual(['.gitignore', 'c.txt', 'lib/.gitignore', 'lib/inner/.gitignore', 'lib/inner/b.txt', 'lib/inner/deep/d.txt'])
	})

	test('where git ignores letter case, a tracked file renamed only in it goes under the new name', async () => {
		await linked({})
		git(folder, 'init')
		git(folder, 'config', 'core.ignoreCase', 'true')
		write({ 'src/About.txt': 'x', 'Docs/a.txt': 'x' })
		git(folder, 'add', 'src/About.txt', 'Docs/a.txt')
		expect((await agent('push', '--yes')).exit).toBe(0)
		renameSync(join(folder, 'src/About.txt'), join(folder, 'src/about.txt'))
		renameSync(join(folder, 'Docs'), join(folder, 'docs'))
		expect((await agent('push', '--dry-run')).answer).toMatchObject({
			newFiles: ['docs/a.txt', 'src/about.txt'],
			remove: ['Docs/a.txt', 'src/About.txt'],
			ignoredByGitignore: 0,
		})
	})

	test('a site in a folder the repository ignores sends nothing and says so', async () => {
		await linked({})
		git(workspace, 'init')
		writeFileSync(join(workspace, '.gitignore'), 'site/\n')
		write({ 'a.txt': '' })
		expect(await listed()).toBe('empty_folder')
	})

	test('a repository git refuses to read stops the push', async () => {
		await linked({})
		git(folder, 'init')
		write({ '.git/config': '[core\n', 'a.txt': '' })
		expect(await listed()).toBe('git_failed')
	})

	test('a program named in the settings of the repository does not run', async () => {
		await linked({})
		git(folder, 'init')
		git(folder, 'config', 'core.fsmonitor', `touch ${join(workspace, 'ran')};:`)
		write({ 'a.txt': '' })
		expect(await listed()).toEqual(['a.txt'])
		expect(existsSync(join(workspace, 'ran'))).toBe(false)
	})
})

test('a folder without a site says how to get one', async () => {
	const { exit, answer } = await agent('push')
	expect(exit).toBe(1)
	expect(answer.error.next).toContain('nua create')
})
