import { parse } from '@astrojs/compiler'
import { describe, expect, test } from 'bun:test'
import { createProjectContext, type ProjectContext, runInProjectContext } from '../../src/project/context.ts'
import { nodeCompileAstro } from '../../src/project/default-node.ts'
import { InFlight, runInRequestScope } from '../../src/project/request-scope.ts'
import { getCachedParsedFile } from '../../src/source-finder/ast-parser.ts'
import { clearSourceFinderCache, getDirtyFiles, getTextSearchIndex, isSearchIndexInitialized, markFileDirty } from '../../src/source-finder/cache.ts'
import { aliasedImportCandidates } from '../../src/source-finder/import-aliases.ts'
import { initializeSearchIndex, reindexDirtyFiles } from '../../src/source-finder/search-index.ts'
import { acquireFileLock, FileLockTimeoutError } from '../../src/utils.ts'
import { createMemoryFileSystem, type MemoryFileSystem } from '../utils/memory-fs'

const ROOT = '/project'
const CARD = '<article>\n<h2>Card title</h2>\n</article>\n'
const PAGE = "---\nimport Card from '../components/Card.astro'\n---\n<html><body>\n<h1>Hello world</h1>\n<Card />\n</body></html>\n"

function project(): { fs: MemoryFileSystem; context: ProjectContext } {
	const fs = createMemoryFileSystem({
		'src/pages/index.astro': PAGE,
		'src/components/Card.astro': CARD,
		'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
	})
	return { fs, context: createProjectContext({ root: ROOT, fs, parseAstro: parse, compileAstro: nodeCompileAstro }) }
}

/** Runs `work` as one request of a host, in the project's context. */
function inRequest<T>(context: ProjectContext, work: () => Promise<T>): Promise<T> {
	return runInRequestScope(() => runInProjectContext(context, work))
}

/**
 * Holds the next read of a path that includes `match`, as a read of a request the runtime cut off.
 * `hit` resolves once it started; `release` lets it finish, for a request that was only slow.
 */
function holdNextRead(fs: MemoryFileSystem, match: string): { hit: Promise<void>; release: () => void } {
	const readFile = fs.readFile
	let armed = true
	let hit!: () => void
	let release!: () => void
	const started = new Promise<void>(resolve => {
		hit = resolve
	})
	const released = new Promise<void>(resolve => {
		release = resolve
	})
	fs.readFile = path => {
		if (!armed || !path.includes(match)) return readFile(path)
		armed = false
		hit()
		// Read now, answered late: a slow read returns the content as it was when it was made.
		const content = readFile(path)
		return released.then(() => content)
	}
	return { hit: started, release }
}

function settlesWithinASecond(work: Promise<unknown>): Promise<boolean> {
	return Promise.race([
		work.then(() => true, () => true),
		new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000)),
	])
}

/** The text index entries of the `<h2>` of `file` with `text`, as the build and the reindex record them. */
function textEntries(context: ProjectContext, file: string, text: string): number {
	return runInProjectContext(
		context,
		() => getTextSearchIndex().filter(entry => entry.file === file && entry.tag === 'h2' && entry.normalizedText === text).length,
	)
}

describe('InFlight', () => {
	test('callers of one request share one run; a caller of another request starts its own', async () => {
		const inFlight = new InFlight<string, number>()
		let runs = 0
		const start = () => new Promise<number>(resolve => setTimeout(() => resolve(++runs), 5))

		const [first, second] = await runInRequestScope(() => Promise.all([inFlight.join('key', start), inFlight.join('key', start)]))
		const other = await runInRequestScope(() => inFlight.join('key', start))

		expect([first, second, other]).toEqual([1, 1, 2])
	})

	test('a caller of another request does not wait for a run that never settles', async () => {
		const inFlight = new InFlight<string, string>()
		void runInRequestScope(() => inFlight.join('key', () => new Promise<string>(() => {})))

		expect(await runInRequestScope(() => inFlight.join('key', async () => 'own run'))).toBe('own run')
	})

	test('outside any request every caller shares one run, until it settles', async () => {
		const inFlight = new InFlight<string, number>()
		let runs = 0
		const start = () => new Promise<number>(resolve => setTimeout(() => resolve(++runs), 5))

		expect(await Promise.all([inFlight.join('key', start), inFlight.join('key', start)])).toEqual([1, 1])
		expect(await inFlight.join('key', start)).toBe(2)
	})
})

describe('search index after a request the runtime cut off', () => {
	test('a build another request left halfway does not hold this one, and indexes nothing twice when it ends late', async () => {
		const { fs, context } = project()
		const held = holdNextRead(fs, 'src/components/Card.astro')
		const late = inRequest(context, initializeSearchIndex)
		await held.hit

		expect(await settlesWithinASecond(inRequest(context, initializeSearchIndex))).toBe(true)
		expect(textEntries(context, 'src/components/Card.astro', 'card title')).toBe(1)

		held.release()
		await late
		expect(textEntries(context, 'src/components/Card.astro', 'card title')).toBe(1)
	})

	test('a file a reindex left halfway never indexed stays dirty, and the next reindex indexes it', async () => {
		const { fs, context } = project()
		await runInProjectContext(context, initializeSearchIndex)
		const card = `${ROOT}/src/components/Card.astro`
		await fs.writeFile('src/components/Card.astro', CARD.replace('Card title', 'New title'))
		runInProjectContext(context, () => markFileDirty(card))
		const held = holdNextRead(fs, 'src/components/Card.astro')
		void inRequest(context, reindexDirtyFiles)
		await held.hit

		expect(runInProjectContext(context, () => getDirtyFiles().has(card))).toBe(true)
		expect(await settlesWithinASecond(inRequest(context, reindexDirtyFiles))).toBe(true)
		expect(textEntries(context, 'src/components/Card.astro', 'new title')).toBe(1)
		expect(textEntries(context, 'src/components/Card.astro', 'card title')).toBe(0)
		expect(runInProjectContext(context, () => getDirtyFiles().has(card))).toBe(false)
	})

	test('a reindex that read a file before a newer change does not index it over the reindex that read the change', async () => {
		const { fs, context } = project()
		await runInProjectContext(context, initializeSearchIndex)
		const card = `${ROOT}/src/components/Card.astro`
		await fs.writeFile('src/components/Card.astro', CARD.replace('Card title', 'Second title'))
		runInProjectContext(context, () => markFileDirty(card))
		const held = holdNextRead(fs, 'src/components/Card.astro')
		const slow = inRequest(context, reindexDirtyFiles)
		await held.hit

		await fs.writeFile('src/components/Card.astro', CARD.replace('Card title', 'Third title'))
		runInProjectContext(context, () => markFileDirty(card))
		await inRequest(context, reindexDirtyFiles)
		held.release()
		await slow

		expect(textEntries(context, 'src/components/Card.astro', 'third title')).toBe(1)
		expect(textEntries(context, 'src/components/Card.astro', 'second title')).toBe(0)
		expect(runInProjectContext(context, () => getDirtyFiles().has(card))).toBe(false)
		// Nor does its late parse replace the newer one in the parse cache.
		expect((await runInProjectContext(context, () => getCachedParsedFile(card)))?.content).toContain('Third title')
	})

	test('a reindex does not join a parse of the older content that a lookup started before the change', async () => {
		const { fs, context } = project()
		await runInProjectContext(context, initializeSearchIndex)
		const card = `${ROOT}/src/components/Card.astro`
		// Its parse is dropped, so the lookup reads the file.
		runInProjectContext(context, () => markFileDirty(card))
		const held = holdNextRead(fs, 'src/components/Card.astro')
		const lookup = runInProjectContext(context, () => getCachedParsedFile(card))
		await held.hit

		await fs.writeFile('src/components/Card.astro', CARD.replace('Card title', 'New title'))
		runInProjectContext(context, () => markFileDirty(card))
		const reindex = runInProjectContext(context, reindexDirtyFiles)
		held.release()
		await Promise.all([lookup, reindex])

		expect(textEntries(context, 'src/components/Card.astro', 'new title')).toBe(1)
		expect(textEntries(context, 'src/components/Card.astro', 'card title')).toBe(0)
		expect(runInProjectContext(context, () => getDirtyFiles().has(card))).toBe(false)
	})

	test('a parse that read a file before a full clear is neither joined nor kept after it', async () => {
		const { fs, context } = project()
		const card = `${ROOT}/src/components/Card.astro`
		const held = holdNextRead(fs, 'src/components/Card.astro')
		// Outside a request, where lookups share a parse in flight: a later request cannot join one at all.
		const stale = runInProjectContext(context, () => getCachedParsedFile(card))
		await held.hit

		// Changed outside the editor, so no file is marked dirty: only the full clear tells the cache.
		await fs.writeFile('src/components/Card.astro', CARD.replace('Card title', 'New title'))
		runInProjectContext(context, clearSourceFinderCache)
		const fresh = runInProjectContext(context, () => getCachedParsedFile(card))
		held.release()

		expect((await fresh)?.content).toContain('New title')
		expect((await stale)?.content).toContain('Card title')
		expect((await runInProjectContext(context, () => getCachedParsedFile(card)))?.content).toContain('New title')
	})

	test('an index build that read a file before a full clear keeps nothing, and the next use builds from the current file', async () => {
		const { fs, context } = project()
		const held = holdNextRead(fs, 'src/components/Card.astro')
		const stale = inRequest(context, initializeSearchIndex)
		await held.hit

		await fs.writeFile('src/components/Card.astro', CARD.replace('Card title', 'New title'))
		runInProjectContext(context, clearSourceFinderCache)
		held.release()
		await stale

		expect(runInProjectContext(context, isSearchIndexInitialized)).toBe(false)
		expect(textEntries(context, 'src/components/Card.astro', 'card title')).toBe(0)
		await inRequest(context, initializeSearchIndex)
		expect(textEntries(context, 'src/components/Card.astro', 'new title')).toBe(1)
		expect(textEntries(context, 'src/components/Card.astro', 'card title')).toBe(0)
	})

	test('a file that changed while a build read is indexed again by the next reindex', async () => {
		const { fs, context } = project()
		const card = `${ROOT}/src/components/Card.astro`
		// The build has read the card, and waits for the page.
		const held = holdNextRead(fs, 'src/pages/index.astro')
		const build = inRequest(context, initializeSearchIndex)
		await held.hit

		await fs.writeFile('src/components/Card.astro', CARD.replace('Card title', 'New title'))
		runInProjectContext(context, () => markFileDirty(card))
		await inRequest(context, reindexDirtyFiles)
		held.release()
		await build

		// The build indexed the card as it read it, before the change.
		expect(runInProjectContext(context, () => getDirtyFiles().has(card))).toBe(true)
		await inRequest(context, reindexDirtyFiles)
		expect(textEntries(context, 'src/components/Card.astro', 'new title')).toBe(1)
		expect(textEntries(context, 'src/components/Card.astro', 'card title')).toBe(0)
	})
})

describe('import aliases after a request the runtime cut off', () => {
	test('a read another request left halfway does not hold this one, and a settled read is kept', async () => {
		const { fs, context } = project()
		const cut = holdNextRead(fs, 'tsconfig.json')
		void inRequest(context, () => aliasedImportCandidates('@/components/Card.astro'))
		await cut.hit

		const next = inRequest(context, () => aliasedImportCandidates('@/components/Card.astro'))
		expect(await settlesWithinASecond(next)).toBe(true)
		expect(await next).toEqual([`${ROOT}/src/components/Card.astro`])

		const reads: string[] = []
		const readFile = fs.readFile
		fs.readFile = path => {
			reads.push(path)
			return readFile(path)
		}
		await inRequest(context, () => aliasedImportCandidates('@/components/Card.astro'))
		expect(reads).toEqual([])
	})
})

describe('file lock', () => {
	const FILE = `${ROOT}/src/pages/index.astro`

	test('a lock a cut-off write holds past the bound is released: the waiting write fails, saying so, and the next write gets it', async () => {
		const { context } = project()
		// Never released, as by a write the runtime cut off.
		await runInProjectContext(context, () => acquireFileLock(FILE))

		const waited = runInProjectContext(context, () => acquireFileLock(FILE, 20))
		await expect(waited).rejects.toBeInstanceOf(FileLockTimeoutError)
		await expect(waited).rejects.toThrow(`Another write to ${FILE} has held it for over 0.02 s; nothing was changed. That lock was released: try again`)

		const next = runInProjectContext(context, () => acquireFileLock(FILE, 20))
		expect(await settlesWithinASecond(next)).toBe(true)
		;(await next)()
	})

	test('every write waiting for an abandoned lock fails, and the next write gets the lock', async () => {
		const { context } = project()
		await runInProjectContext(context, () => acquireFileLock(FILE))

		const waiting = [1, 2, 3].map(() => runInProjectContext(context, () => acquireFileLock(FILE, 20)))
		const outcomes = await Promise.allSettled(waiting)
		expect(outcomes.map(outcome => outcome.status === 'rejected' && outcome.reason instanceof FileLockTimeoutError)).toEqual([true, true, true])

		const next = runInProjectContext(context, () => acquireFileLock(FILE, 20))
		expect(await settlesWithinASecond(next)).toBe(true)
		;(await next)()
	})

	test('a live write keeps its lock within the bound: a write waiting for it gets it only once it is released', async () => {
		const { context } = project()
		const release = await runInProjectContext(context, () => acquireFileLock(FILE))
		let released = false
		setTimeout(() => {
			released = true
			release()
		}, 30)

		const next = await runInProjectContext(context, () => acquireFileLock(FILE, 1000))
		expect(released).toBe(true)
		next()
	})

	test('a write whose lock was released as abandoned does not release the lock a newer write took', async () => {
		const { context } = project()
		const late = await runInProjectContext(context, () => acquireFileLock(FILE))
		await expect(runInProjectContext(context, () => acquireFileLock(FILE, 20))).rejects.toBeInstanceOf(FileLockTimeoutError)
		const newer = await runInProjectContext(context, () => acquireFileLock(FILE))

		late()
		let newerReleased = false
		setTimeout(() => {
			newerReleased = true
			newer()
		}, 30)
		const next = await runInProjectContext(context, () => acquireFileLock(FILE, 1000))
		expect(newerReleased).toBe(true)
		next()
	})
})
