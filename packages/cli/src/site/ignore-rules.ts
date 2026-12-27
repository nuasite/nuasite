import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { EXIT, SiteError } from './errors.ts'
import type { FolderReader } from './files.ts'
import { type IgnoreLayer, isIgnored, parseIgnoreFile } from './gitignore.ts'

/** Says which paths of the site .gitignore keeps out. Paths are relative to the site. */
export interface IgnoreRules {
	leavesOut(path: string, isDirectory: boolean): boolean
	/** The rules for what lies right in the folder, asked with the names there before anything in it is. */
	inside(directory: string, names: readonly string[]): IgnoreRules
}

/** Git decides where it can. Our own reading of the rules is only for a folder outside a repository or a computer without git. */
export function ignoreRules(root: string, disk: FolderReader): IgnoreRules {
	return gitRules(root, '') ?? ownRules(root, disk)
}

/** Null where git does not run or the folder is in no repository. */
function gitRules(root: string, prefix: string): IgnoreRules | null {
	const taken = askGit(join(root, prefix))
	if (taken === null) return null
	// What git does not name is left out, so a name read in another way is at worst missing, never sent.
	const paths = new Set<string>()
	const folders = new Set<string>()
	for (const name of taken) {
		// Another repository inside this one is named as a folder, without its files.
		const path = prefix + name.replace(/\/$/, '')
		paths.add(path)
		for (let folder = path; folder !== '.' && !folders.has(folder); folder = dirname(folder)) folders.add(folder)
	}
	const rules: IgnoreRules = {
		leavesOut: (path, isDirectory) => {
			const named = isDirectory ? folders : paths
			// On a Mac git composes the names it reads.
			return !named.has(path) && !named.has(path.normalize('NFC'))
		},
		inside: (directory, names) => (directory !== '' && names.includes('.git') ? gitRules(root, `${directory}/`) ?? rules : rules),
	}
	return rules
}

/** The files git has or would take, relative to the folder. */
function askGit(directory: string): string[] | null {
	// The folder may be a stranger's, and this setting of its repository names a program to run.
	const args = ['-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached', '--others', '--exclude-standard']
	const { status, stdout, stderr } = runGit(args, directory)
	// Git only warns about rules it cannot read and goes on without them.
	if (status === 0 && !/unable to access/i.test(stderr)) return stdout.split('\0').filter(name => name !== '')
	if (/not a git repository/i.test(stderr) || runGit(['--version'], directory).status !== 0) return null
	throw new SiteError({
		code: 'git_failed',
		exit: EXIT.failed,
		message: `Git cannot say which files of ${directory} are ignored, so nothing was sent.${stderr === '' ? '' : `\n${stderr.trim()}`}`,
		next: 'Run git status in that folder and put right what it says.',
	})
}

function runGit(args: string[], cwd: string) {
	const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
	// Set inside a git hook, they would answer for another folder.
	for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[name]
	const { status, stdout, stderr } = spawnSync('git', args, { cwd, env, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 })
	return { status, stdout: stdout ?? '', stderr: stderr ?? '' }
}

/** The rules read by ourselves. `top` is the folder of the repository, whose rules count for the site too. */
export function ownRules(root: string, disk: FolderReader, top: string = repositoryOf(root) ?? root): IgnoreRules {
	const between = relative(top, root).split(sep).filter(name => name !== '')
	const folders = between.map((_name, index) => between.slice(0, index + 1).join('/'))
	const layers: IgnoreLayer[] = []
	const add = (file: string, base: string) => {
		const text = disk.text(file)
		if (text !== null) layers.push({ base, rules: parseIgnoreFile(text) })
	}
	add(userIgnoreFile(root), '')
	add(excludeFile(top, disk), '')
	for (const [index, folder] of folders.entries()) {
		const above = index === 0 ? '' : `${folders[index - 1]}/`
		add(join(top, above, '.gitignore'), above)
		// Left out itself, a folder takes the whole site with it.
		if (isLeftOut(layers, folder, true)) return EVERYTHING
	}
	return withLayers(root, disk, between.map(name => `${name}/`).join(''), layers)
}

const EVERYTHING: IgnoreRules = { leavesOut: () => true, inside: () => EVERYTHING }

function withLayers(root: string, disk: FolderReader, above: string, layers: readonly IgnoreLayer[]): IgnoreRules {
	return {
		leavesOut: (path, isDirectory) => isLeftOut(layers, above + path, isDirectory),
		inside: (directory, names) => {
			const text = names.includes('.gitignore') ? disk.text(join(root, directory, '.gitignore')) : null
			if (text === null) return withLayers(root, disk, above, layers)
			return withLayers(root, disk, above, [...layers, { base: above + (directory === '' ? '' : `${directory}/`), rules: parseIgnoreFile(text) }])
		},
	}
}

/** Whether letter case matters is a setting of the repository. Without git nobody knows it, so either reading keeps a file out. */
function isLeftOut(layers: readonly IgnoreLayer[], path: string, isDirectory: boolean): boolean {
	return isIgnored(layers, path, isDirectory, false) || isIgnored(layers, path, isDirectory, true)
}

function repositoryOf(root: string): string | null {
	for (let directory = root;; directory = dirname(directory)) {
		if (existsSync(join(directory, '.git'))) return directory
		if (directory === dirname(directory)) return null
	}
}

/** In a worktree and in a submodule `.git` is a file that says where the repository is. */
function excludeFile(top: string, disk: FolderReader): string {
	const entry = join(top, '.git')
	const isFolder = statSync(entry, { throwIfNoEntry: false })?.isDirectory() === true
	const named = isFolder ? undefined : /^gitdir: (.+)/.exec(disk.text(entry) ?? '')?.[1]
	const own = named === undefined ? entry : resolve(top, named.trim())
	const common = disk.text(join(own, 'commondir'))
	return join(common === null ? own : resolve(own, common.trim()), 'info', 'exclude')
}

function userIgnoreFile(root: string): string {
	const { status, stdout } = runGit(['config', '--path', 'core.excludesFile'], root)
	const file = status === 0 ? stdout.trim() : ''
	return file === '' ? join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'ignore') : file
}
