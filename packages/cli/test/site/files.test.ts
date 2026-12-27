import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type FolderReader, listFolder } from '../../src/site/files'
import { isIgnored, parseIgnoreFile } from '../../src/site/gitignore'

function ignores(file: string, path: string, isDirectory = false): boolean {
	return isIgnored([{ rules: parseIgnoreFile(file, false), pathFor: sitePath => sitePath }], path, isDirectory)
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
		['file[', 'file[', false, true],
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

	test('the last rule that matches decides', () => {
		expect(ignores('*.log\n!keep.log', 'keep.log')).toBe(false)
		expect(ignores('!keep.log\n*.log', 'keep.log')).toBe(true)
	})
})

const ROOT = join('/', 'site')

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
		const { paths, leftOut } = listFolder(
			ROOT,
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
			[],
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
		const { paths, ignored } = listFolder(
			ROOT,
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
			[],
		)
		expect(paths).toEqual(['.gitignore', 'docs/.gitignore', 'docs/b.txt', 'docs/deep/only-here.md'])
		expect(ignored).toBe(3)
	})

	test('rules from above the site apply too, and the ones in the site are stronger', () => {
		const above = [{ rules: parseIgnoreFile('web/private/\n*.bak', false), pathFor: (path: string) => `web/${path}` }]
		const { paths } = listFolder(ROOT, folder({ '.gitignore': '!keep.bak', 'private/a.md': '', 'x.bak': '', 'keep.bak': '' }), above)
		expect(paths).toEqual(['.gitignore', 'keep.bak'])
	})
})
