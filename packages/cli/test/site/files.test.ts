import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type FolderReader, listFolder, soundsSecret } from '../../src/site/files'
import { isIgnored, parseIgnoreFile } from '../../src/site/gitignore'
import { ownRules } from '../../src/site/ignore-rules'

function ignores(file: string, path: string, isDirectory = false, ignoreCase = false): boolean {
	return isIgnored([{ rules: parseIgnoreFile(file), base: '' }], path, isDirectory, ignoreCase)
}

describe('.gitignore rules', () => {
	test.each([
		// [file, path, is a folder, left out]
		['notes.txt', 'notes.txt', false, true],
		['notes.txt', 'a/b/notes.txt', false, true],
		['my-file.txt', 'my-file.txt', false, true],
		['notes.txt', 'notesXtxt', false, false],
		['/notes.txt', 'a/notes.txt', false, false],
		['a/notes.txt', 'b/a/notes.txt', false, false],
		['*.log', 'a/b.log', false, true],
		['a/*.log', 'a/b/c.log', false, false],
		['a/**/c.log', 'a/c.log', false, true],
		['a/**/c.log', 'a/x/y/c.log', false, true],
		['**/private', 'a/private', true, true],
		['a/**', 'a/b/c', false, true],
		['a/**', 'a', true, false],
		['drafts/', 'drafts', true, true],
		['drafts/', 'drafts', false, false],
		['drafts/', 'a/drafts', true, true],
		['file?.md', 'file1.md', false, true],
		['file?.md', 'file/.md', false, false],
		['file[0-9].md', 'file7.md', false, true],
		['file[!0-9].md', 'file7.md', false, false],
		['file[!0-9].md', 'fileA.md', false, true],
		['file[a\\-z].md', 'filem.md', false, false],
		['# comment', '# comment', false, false],
		['\\#file', '#file', false, true],
		['\\!file', '!file', false, true],
		['trailing   ', 'trailing', false, true],
		['windows.txt\r', 'windows.txt', false, true],
		['(a|b)+.txt', 'a.txt', false, false],
		['(a|b)+.txt', '(a|b)+.txt', false, true],
		['fotky léto.jpg', 'fotky léto.jpg', false, true],
	])('%j and %j', (file, path, isDirectory, expected) => {
		expect(ignores(file, path, isDirectory)).toBe(expected)
	})

	/** Each pattern with names it could be read wrong for. The real git has the last word, asked about names that need not exist. */
	const PATTERNS = [
		...[
			'secret[[:punct:]]*.txt',
			'a[[:blank:]]b',
			'[[:graph:]]x',
			'[[:print:]]x',
			'[[:cntrl:]]x',
			'[[:alnum:][:space:]]x',
			'[[:upper:]]x',
			'[[:wrong:]]x',
		],
		...[
			'o[z-ab]x',
			'w[[:space:]-z].txt',
			'[z-a]x',
			'[a-c-e]x',
			'[]a]x',
			'[!]a]x',
			'[^a]x',
			'[a\\]b]x',
			'[\\\\]x',
			'[a-]x',
			'[--0]x',
			'[A-C]x',
			'[abc',
			'x[',
			'[[:x]',
		],
		...[
			'***/deep.txt',
			'foo/***/bar.txt',
			'foo**/bar.txt',
			'foo/**bar.txt',
			'**/foo/bar.txt',
			'foo/**',
			'/**/bar.txt',
			'foo/*/bar.txt',
			'*/bar.txt',
			'foo/*',
		],
		...[
			'*.log',
			'*a*b*',
			'**.txt',
			'a?b',
			'a??b',
			'\\*x',
			'\\x',
			'x\\',
			'\\\\x',
			'foo/b?r.txt',
			'foo[/]bar.txt',
			'foo?bar.txt',
			'ú*.log',
			'[ú]x',
			'É.txt',
			'*.LOG',
			'{a,b}',
		],
	]
	const NAMES = [
		...[
			'secret-1.txt',
			'secret1.txt',
			'a b',
			'a\tb',
			'a-b',
			'aéb',
			'acb',
			'-x',
			' x',
			'Ax',
			'ax',
			'bx',
			'cx',
			'dx',
			'ex',
			'ox',
			'obx',
			'ozx',
			']x',
			'\\x',
			'*x',
			'.x',
			'x',
		],
		...[
			'wz.txt',
			'w-.txt',
			'w .txt',
			'deep.txt',
			'q/deep.txt',
			'q/r/deep.txt',
			'foo/bar.txt',
			'foo/q/bar.txt',
			'foo/q/r/bar.txt',
			'foox/y/bar.txt',
			'foobar.txt',
		],
		...[
			'foo/xbar.txt',
			'bar.txt',
			'q/foo/bar.txt',
			'FOO/BAR.TXT',
			'y.log',
			'Y.LOG',
			'účty.log',
			'ÚČTY.log',
			'úx',
			'é.txt',
			'É.txt',
			'[abc',
			'x[',
			'{a,b}',
			'xaxbx',
		],
	]

	test.each([true, false])('read in the same way as by git (core.ignoreCase %p)', ignoreCase => {
		const directory = mkdtempSync(join(tmpdir(), 'nua-rules-'))
		const rules = join(directory, 'rules')
		const tree = join(directory, 'tree')
		const repository = join(directory, 'repository')
		mkdirSync(tree)
		try {
			spawnSync('git', ['init', '--bare', repository])
			const differences: string[] = []
			for (const pattern of PATTERNS) {
				writeFileSync(rules, `${pattern}\n`)
				const place = [`--git-dir=${repository}`, `--work-tree=${tree}`, '-c', 'core.bare=false']
				const settings = ['-c', `core.excludesFile=${rules}`, '-c', `core.ignoreCase=${ignoreCase}`]
				const { status, stdout, stderr } = spawnSync('git', [...place, ...settings, 'check-ignore', '--no-index', '-z', '--stdin'], {
					cwd: tree,
					input: NAMES.map(name => `${name}\0`).join(''),
					encoding: 'utf8',
				})
				if (status !== 0 && status !== 1) throw new Error(stderr)
				const byGit = new Set(stdout.split('\0'))
				for (const name of NAMES) {
					// Git answers for the folders above a name as well.
					const parts = name.split('/')
					const ours = parts.some((_part, index) => ignores(pattern, parts.slice(0, index + 1).join('/'), index < parts.length - 1, ignoreCase))
					if (ours !== byGit.has(name)) differences.push(`${pattern} and ${name}: git ${byGit.has(name)}, here ${ours}`)
				}
			}
			expect(differences).toEqual([])
		} finally {
			rmSync(directory, { recursive: true, force: true })
		}
	}, 30_000)

	test('accents are the same in either form', () => {
		expect(ignores('léto.txt'.normalize('NFC'), 'léto.txt'.normalize('NFD'))).toBe(true)
		expect(ignores('žluté/'.normalize('NFD'), 'žluté'.normalize('NFC'), true)).toBe(true)
	})

	test('the last rule that matches decides', () => {
		expect(ignores('*.log\n!keep.log', 'keep.log')).toBe(false)
		expect(ignores('!keep.log\n*.log', 'keep.log')).toBe(true)
	})
})

const ROOT = join('/', 'site')

const list = (disk: FolderReader, root = ROOT) => listFolder(root, disk, ownRules(root, disk, ROOT))

/** A folder in memory: `null` is a symbolic link. */
function folder(files: Record<string, string | null>): FolderReader {
	const inside = (path: string) => path.slice(ROOT.length + 1).replaceAll('\\', '/')
	return {
		entries: directory => {
			const prefix = directory === ROOT ? '' : `${inside(directory)}/`
			const kinds = new Map<string, 'file' | 'directory' | 'link'>()
			for (const [path, content] of Object.entries(files)) {
				if (!path.startsWith(prefix)) continue
				const [name = '', ...rest] = path.slice(prefix.length).split('/')
				kinds.set(name, rest.length > 0 ? 'directory' : content === null ? 'link' : 'file')
			}
			return [...kinds].map(([name, kind]) => ({ name, kind }))
		},
		text: path => files[inside(path)] ?? null,
	}
}

describe('the files of a folder', () => {
	test('secrets, git, dependencies, build output and links never go, whatever .gitignore says', () => {
		const { paths, leftOut } = list(
			folder({
				'.gitignore': '!.env\n!node_modules\n!*.pem',
				'.env': 'A=1',
				'.ENV.production': 'A=1',
				'src/.env.local': 'A=1',
				'server.pem': 'key',
				'.npmrc': 'token',
				'.git/config': '',
				'node_modules/x/index.js': '',
				'packages/a/node_modules/x.js': '',
				'Dist/index.html': '',
				'.astro/types.d.ts': '',
				'secret-link': null,
				'.DS_Store': '',
				'nua.json': '{}',
				'src/pages/index.astro': '',
				'public/logo.png': '',
			}),
		)
		expect(paths).toEqual(['.gitignore', 'public/logo.png', 'src/pages/index.astro'])
		expect(leftOut.filter(item => item.reason === 'secret').map(item => item.path)).toEqual([
			'.ENV.production',
			'.env',
			'.npmrc',
			'server.pem',
			'src/.env.local',
		])
		expect(leftOut.filter(item => item.reason === 'symbolic-link').map(item => item.path)).toEqual(['secret-link'])
		expect(leftOut.filter(item => item.reason === 'dependencies-or-build').map(item => item.path))
			.toEqual(['.astro', '.git', 'Dist', 'node_modules', 'packages/a/node_modules'])
	})

	test('a .gitignore deeper down counts for its folder and can bring a file back, but not out of a folder left out', () => {
		const { paths, ignored } = list(
			folder({
				'.gitignore': '*.txt\nhidden/\n',
				'a.txt': '',
				'docs/.gitignore': '!b.txt\n/only-here.md\n',
				'docs/b.txt': '',
				'docs/only-here.md': '',
				'docs/deep/only-here.md': '',
				'hidden/.gitignore': '!c.txt',
				'hidden/c.txt': '',
			}),
		)
		expect(paths).toEqual(['.gitignore', 'docs/.gitignore', 'docs/b.txt', 'docs/deep/only-here.md'])
		expect(ignored).toBe(3)
	})

	test('rules from above the site apply too, and the ones in the site are stronger', () => {
		const disk = folder({
			'.gitignore': 'web/private/\n*.bak',
			'.git/info/exclude': 'by-hand.md',
			'web/.gitignore': '!keep.bak',
			'web/private/a.md': '',
			'web/by-hand.md': '',
			'web/x.bak': '',
			'web/keep.bak': '',
		})
		expect(list(disk, join(ROOT, 'web')).paths).toEqual(['.gitignore', 'keep.bak'])
	})

	test('in a git worktree info/exclude is where the repository is', () => {
		const disk = folder({
			'web/.git': 'gitdir: ../main/worktrees/web\n',
			'main/worktrees/web/commondir': '../..\n',
			'main/info/exclude': 'by-hand.md',
			'web/by-hand.md': '',
			'web/a.md': '',
		})
		const root = join(ROOT, 'web')
		expect(listFolder(root, disk, ownRules(root, disk, root)).paths).toEqual(['a.md'])
	})

	test('a site inside a folder that is left out has nothing to send', () => {
		const disk = folder({ '.gitignore': 'private/', 'private/web/a.md': '' })
		expect(list(disk, join(ROOT, 'private', 'web')).paths).toEqual([])
	})

	test('without git a file goes only when it may go with and without regard to letter case', () => {
		expect(list(folder({ '.gitignore': '*.log\n!KEEP.log\nDRAFT.txt', 'keep.log': '', 'draft.txt': '', 'b.txt': '' })).paths).toEqual([
			'.gitignore',
			'b.txt',
		])
	})

	test.each([
		...['prod.env', 'production.env', '.git-credentials', '.pypirc', '.yarnrc.yml', '.htpasswd', 'id_rsa.bak', 'id_ed25519_work', 'key.ppk'],
		...['release.jks', 'my.keystore', 'terraform.tfstate', 'terraform.tfstate.backup'],
	])('%s is never sent', name => {
		expect(list(folder({ [name]: '', 'src/env.d.ts': '' })).paths).toEqual(['src/env.d.ts'])
	})

	test('data that sounds like a secret is pointed out, pages and code are not', () => {
		expect(['credentials.json', 'config/secrets.yml', 'service-account.json', 'auth.json', 'my-credentials.csv'].filter(path => !soundsSecret(path)))
			.toEqual([])
		expect(['src/pages/secret-garden.astro', 'src/auth.ts', 'authors.json', 'posts/passwords.md'].filter(soundsSecret)).toEqual([])
	})
})
