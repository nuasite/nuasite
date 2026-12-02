import type { FrontmatterCache, ParseCache } from '@nuasite/cms-core'
import path from 'node:path'
import type { ImportAliases } from '../source-finder/import-aliases.ts'
import type { CachedParsedFile, ImageIndexEntry, SearchIndexEntry, SourceLocation } from '../source-finder/types.ts'
import { InFlight } from './request-scope.ts'

/**
 * A collection's route info: a usable static URL prefix (e.g. '/blog/'), or
 * `true` when the collection is confirmed routed by some page but no static
 * prefix can be fabricated because an ancestor path segment is itself dynamic
 * (e.g. `[topic]/[slug].astro`) — callers must resolve those entries' pathnames
 * from their own declared URL instead of `${prefix}${slug}`.
 */
export type CollectionRouteInfo = string | true

/** A write's hold on one file: settles when the write releases it. */
export interface FileLock {
	released: Promise<void>
	/** `performance.now()` when the write took it: monotonic, so a clock change does not age the lock. */
	since: number
}

/** How many full clears a dropped parse stays reusable without being read; a deleted or renamed file's parse is let go after them. */
const RETAINED_CLEARS = 4

/**
 * Everything the visual editor caches about one project's sources. One instance per project
 * context, so two projects served by one process never see each other's files.
 */
export class ProjectState {
	/** Parsed Astro (and tsx/jsx) files, by absolute path. */
	readonly parsedFiles = new Map<string, CachedParsedFile>()
	/** Parses `clear` dropped, by absolute path, with the clear that dropped them. */
	private readonly earlierParses = new Map<string, { parsed: CachedParsedFile; clearedAt: number }>()
	/** Parses in flight, so concurrent lookups of one file share one parse. */
	readonly parsing = new InFlight<string, CachedParsedFile | null>()
	/** Directory listings. */
	readonly directories = new Map<string, string[]>()
	/** Markdown and data file contents. */
	readonly markdownFiles = new Map<string, { content: string; lines: string[] }>()
	/** Search indexes; cleared in place so holders of the arrays never see stale entries. */
	readonly textSearchIndex: SearchIndexEntry[] = []
	readonly imageSearchIndex: ImageIndexEntry[] = []
	searchIndexInitialized = false
	readonly searchIndexBuild = new InFlight<'index', void>()
	readonly reindex = new InFlight<'index', void>()
	/** Reverse index normalizedText → locations in collection data files. */
	collectionTextIndex: Map<string, SourceLocation[]> | null = null
	/** Counts the drops of {@link collectionTextIndex}; a build started before one is not kept. */
	collectionTextIndexDrops = 0
	readonly collectionTextIndexBuild = new InFlight<'index', void>()
	/** Per collection directory: declared page URL → file. */
	readonly declaredUrlIndex = new Map<string, Map<string, string>>()
	/** translationKey → entries, rebuilt lazily after the text index changes. */
	translationKeyIndex: Map<string, SearchIndexEntry[]> | null = null
	/** Files changed since they were last indexed, each with the {@link marks} count of its latest change. */
	readonly dirtyFiles = new Map<string, number>()
	/** Files changed since the last full clear, each with the {@link marks} count of its latest change. */
	readonly changedFiles = new Map<string, number>()
	/** Counts file changes; an index build compares it to tell which files changed while it read. */
	marks = 0
	/** Counts full clears; an index build started before one is not kept. */
	clears = 0

	/**
	 * Which version of the file a read made now sees: it changes with each change of the file and each
	 * full clear. What was read under an older version is not cached, as a newer read may have been.
	 */
	fileVersion(absPath: string): string {
		return `${this.clears}:${this.changedFiles.get(absPath) ?? 0}`
	}
	/** Import aliases from the project's tsconfig, read on first use. */
	importAliases: ImportAliases | null = null
	readonly importAliasesRead = new InFlight<'aliases', ImportAliases>()
	/** Bumped by a tsconfig change and a full clear: a read of the aliases started before it is not kept. */
	importAliasesGeneration = 0
	/** Collections rendered by dynamic page routes. */
	collectionRoutes: Map<string, CollectionRouteInfo> | null = null
	/** Content-config parse cache for standalone collection scans. */
	readonly contentConfigParses: ParseCache = new Map()
	/** Parsed entry frontmatter for standalone collection scans; a rescan parses only changed entries. */
	readonly frontmatterParses: FrontmatterCache = new Map()
	/** Per-file write locks, by absolute path. A hold is bounded: see `acquireFileLock`. */
	readonly fileLocks = new Map<string, FileLock>()

	/**
	 * Note a changed file: its parse is dropped now and its index entries are refreshed on the
	 * next page. Its collection directory's URL index goes too, since the change may move a
	 * declared URL. That index is keyed by collection directory, which is the file's directory
	 * for `<dir>/<slug>.md` and its parent for `<dir>/<slug>/index.md`, so both are evicted.
	 */
	markFileDirty(absPath: string): void {
		this.marks++
		this.dirtyFiles.set(absPath, this.marks)
		this.changedFiles.set(absPath, this.marks)
		this.parsedFiles.delete(absPath)
		this.earlierParses.delete(absPath)
		this.markdownFiles.delete(absPath)
		if (/^tsconfig.*\.json$/.test(path.basename(absPath))) {
			this.importAliases = null
			this.importAliasesGeneration++
		}
		const fileDir = path.dirname(absPath)
		this.declaredUrlIndex.delete(fileDir)
		this.declaredUrlIndex.delete(path.dirname(fileDir))
	}

	/**
	 * The parse `clear` dropped for `absPath`, when it was made from `content`: a parse depends on its
	 * file's content only. Taken out when it was made from other content. A match stays, so a parse of
	 * the same file another request runs beside this one reuses it too.
	 */
	takeEarlierParse(absPath: string, content: string): CachedParsedFile | undefined {
		const earlier = this.earlierParses.get(absPath)
		if (earlier?.parsed.content === content) return earlier.parsed
		this.earlierParses.delete(absPath)
		return undefined
	}

	/** A file that could not be read has no parse to reuse. */
	forgetEarlierParse(absPath: string): void {
		this.earlierParses.delete(absPath)
	}

	/** Forget every cached file and index, as at the start of a build; a parse stays for reuse while its file is unchanged. */
	clear(): void {
		this.clears++
		for (const [filePath, parsed] of this.parsedFiles) this.earlierParses.set(filePath, { parsed, clearedAt: this.clears })
		for (const [filePath, earlier] of this.earlierParses) {
			if (this.clears - earlier.clearedAt >= RETAINED_CLEARS) this.earlierParses.delete(filePath)
		}
		this.parsedFiles.clear()
		this.directories.clear()
		this.markdownFiles.clear()
		this.dirtyFiles.clear()
		this.changedFiles.clear()
		this.textSearchIndex.length = 0
		this.imageSearchIndex.length = 0
		this.searchIndexInitialized = false
		this.collectionTextIndex = null
		this.translationKeyIndex = null
		this.declaredUrlIndex.clear()
		this.importAliases = null
		this.importAliasesGeneration++
	}
}
