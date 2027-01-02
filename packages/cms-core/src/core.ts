import type {
	AddRedirectRequest,
	CollectionDefinition,
	CollectionScanReport,
	ComponentDefinition,
	CreatePageRequest,
	DeletePageRequest,
	DeleteRedirectRequest,
	DuplicatePageRequest,
	GetRedirectsResponse,
	LayoutInfo,
	MediaStorageAdapter,
	MutationResult,
	PageOperationResponse,
	RedirectOperationResponse,
	UpdateRedirectRequest,
} from '@nuasite/cms-types'
import { collectionScanReport, type FrontmatterCache, scanCollections } from './collection-scanner.ts'
import { scanComponentDefinitions } from './component-registry.ts'
import { type ParseCache } from './content-config-ast.ts'
import { changesetDigest, type CmsCommit, createStagedFileSystem, recordVersions } from './fs/staged.ts'
import type { CmsFileSystem } from './fs/types.ts'
import { BoundedLock } from './handlers/bounded-lock.ts'
import {
	addArrayItem as addArrayItemOp,
	type AddArrayItemInput,
	createEntry as createEntryOp,
	type CreateEntryInput,
	deleteEntry as deleteEntryOp,
	type EntryAsset,
	type EntryOpsDeps,
	getEntry as getEntryOp,
	getEntryAsset as getEntryAssetOp,
	type GetEntryResult,
	getProjectAsset as getProjectAssetOp,
	removeArrayItem as removeArrayItemOp,
	type RemoveArrayItemInput,
	renameEntry as renameEntryOp,
	updateEntry as updateEntryOp,
	type UpdateEntryInput,
} from './handlers/entry-ops.ts'
import {
	createPage as createPageOp,
	deletePage as deletePageOp,
	duplicatePage as duplicatePageOp,
	getLayouts as getLayoutsOp,
} from './handlers/page-ops.ts'
import {
	addRedirect as addRedirectOp,
	deleteRedirect as deleteRedirectOp,
	listRedirects as listRedirectsOp,
	updateRedirect as updateRedirectOp,
} from './handlers/redirect-ops.ts'

export interface CmsCoreOptions {
	/** Content collections directory, relative to the filesystem root. Defaults to `src/content`. */
	contentDir?: string
	/** Pluggable media storage adapter (local / s3 / contember). */
	media?: MediaStorageAdapter
	/** Directories to scan for Astro components (used for MDX import resolution). Defaults to `['src/components']`. */
	componentDirs?: string[]
	/**
	 * Runs each mutation over a staged view of the filesystem and hands its changes to this
	 * function instead of writing them directly. See {@link CmsCommit}: it rejects with
	 * `CmsCommitConflictError` when a file the mutation read has changed meanwhile, and the
	 * mutation then rejects with it. Without it, mutations write as they go.
	 */
	commit?: CmsCommit
}

/**
 * The framework-agnostic CMS brain over a `CmsFileSystem` port.
 *
 * Exposes the read/scan surface plus the structural mutations (entry / array /
 * page / redirect CRUD) and a pluggable media adapter. All I/O flows through the
 * injected `CmsFileSystem`; nothing here knows about Astro, Vite, HTTP or the
 * render-time page manifest.
 */
export interface CmsCore {
	// READ / SCAN
	/**
	 * Scan all content collections, returning their inferred definitions keyed by name.
	 *
	 * The scan carries a report (see {@link CmsCore.collectionScanReport}) only when asked for
	 * `{ report: true }`. Building one costs a listing per declared collection, so it is paid
	 * only where it is read. A wrapper around this method has to pass `options` on: one that
	 * drops them leaves its caller without a report, which reads as "not reported".
	 */
	scanCollections(options?: { report?: boolean }): Promise<Record<string, CollectionDefinition>>
	/**
	 * What the scan that returned `collections` could not vouch for: pass the record
	 * `scanCollections()` resolved to. `undefined` when it has no report: read that as "not
	 * reported", never as "nothing unresolved". Optional, so a core built before the report
	 * existed is still a `CmsCore`.
	 */
	collectionScanReport?(collections: Record<string, CollectionDefinition>): CollectionScanReport | undefined
	/** Resolve the Astro component definitions used for MDX import injection. */
	scanComponents(): Promise<Record<string, ComponentDefinition>>
	/** Read a single entry's frontmatter + body, or `null` when it does not exist. */
	getEntry(collection: string, slug: string): Promise<GetEntryResult | null>
	/** Read an asset referenced by an entry (`image`/`file` value), resolving its path relative to the entry source. `null` when missing. */
	getEntryAsset(collection: string, slug: string, assetPath: string): Promise<EntryAsset | null>
	/** Read a project asset by its runtime path (`/assets/x`, `/uploads/x`) with no owning entry — for previewing while creating. `null` when missing. */
	getProjectAsset(assetPath: string): Promise<EntryAsset | null>

	// ENTRY MUTATIONS
	createEntry(input: CreateEntryInput): Promise<MutationResult>
	updateEntry(input: UpdateEntryInput): Promise<MutationResult>
	deleteEntry(collection: string, slug: string): Promise<MutationResult>
	renameEntry(collection: string, from: string, to: string): Promise<MutationResult>

	// ENTRY-FRONTMATTER ARRAY FIELDS
	addArrayItem(input: AddArrayItemInput): Promise<MutationResult>
	removeArrayItem(input: RemoveArrayItemInput): Promise<MutationResult>

	// PAGES / REDIRECTS
	createPage(input: CreatePageRequest): Promise<PageOperationResponse>
	duplicatePage(input: DuplicatePageRequest): Promise<PageOperationResponse>
	deletePage(input: DeletePageRequest): Promise<PageOperationResponse>
	getLayouts(): Promise<LayoutInfo[]>
	listRedirects(): Promise<GetRedirectsResponse>
	addRedirect(input: AddRedirectRequest): Promise<RedirectOperationResponse>
	updateRedirect(input: UpdateRedirectRequest): Promise<RedirectOperationResponse>
	deleteRedirect(input: DeleteRedirectRequest): Promise<RedirectOperationResponse>

	// MEDIA (pluggable adapter; undefined when none is configured)
	media?: MediaStorageAdapter
}

export function createCmsCore(fs: CmsFileSystem, opts: CmsCoreOptions = {}): CmsCore {
	const contentDir = opts.contentDir ?? 'src/content'
	const componentDirs = opts.componentDirs ?? ['src/components']
	const commit = opts.commit
	// One mtime-keyed content-config parse cache per core instance (per project root).
	const parseCache: ParseCache = new Map()
	// Each entry's parsed frontmatter, so a rescan after one save parses only that entry.
	const frontmatterCache: FrontmatterCache = new Map()
	const removedAddresses = new Map<string, Set<string>>()
	// Held by a mutation that touches a singleton, from before it counts the entries until its changes are committed.
	const singletonLock = new BoundedLock()

	function entryDeps(over: CmsFileSystem): EntryOpsDeps {
		return {
			fs: over,
			contentDir,
			parseCache,
			removedAddresses,
			componentDirs,
			resolveComponentDefinitions: () => scanComponentDefinitions(over, componentDirs),
		}
	}

	const readDeps = entryDeps(fs)

	/** A mutation's result is returned once its changes are committed, whether it reports success or not. */
	async function mutate<T>(operation: (over: CmsFileSystem) => Promise<T>): Promise<T> {
		if (commit === undefined) return operation(fs)
		const staged = createStagedFileSystem(fs)
		const result = await operation(staged)
		await commit(staged.changeset())
		return result
	}

	/**
	 * An entry mutation reports the hash of the bytes it wrote to the entry's file, taken from what it
	 * wrote: hashing the file again afterwards could pick up a later write by someone else.
	 */
	async function mutateEntry(operation: (deps: EntryOpsDeps) => Promise<MutationResult>): Promise<MutationResult> {
		const hold: { release: (() => void) | null } = { release: null }
		const holdSingletons = async () => {
			hold.release ??= await singletonLock.acquire()
			return hold.release !== null
		}
		let digestOf: (path: string) => string | undefined
		let result: MutationResult
		try {
			if (commit === undefined) {
				const recording = recordVersions(fs)
				result = await operation({ ...entryDeps(recording), holdSingletons })
				digestOf = path => recording.digest(path)
			} else {
				const staged = createStagedFileSystem(fs)
				result = await operation({ ...entryDeps(staged), holdSingletons })
				const changeset = staged.changeset()
				await commit(changeset)
				digestOf = path => changesetDigest(changeset, path)
			}
		} finally {
			// Only now: the next mutation must see what this one committed.
			hold.release?.()
		}
		if (!result.success || result.sourcePath === undefined) return result
		const sourceHash = digestOf(result.sourcePath)
		return sourceHash === undefined ? result : { ...result, sourceHash }
	}

	return {
		scanCollections(options) {
			return scanCollections(fs, contentDir, parseCache, { report: options?.report ?? false, frontmatterCache })
		},
		collectionScanReport,
		scanComponents() {
			return scanComponentDefinitions(fs, componentDirs)
		},
		getEntry(collection, slug) {
			return getEntryOp(readDeps, collection, slug)
		},
		getEntryAsset(collection, slug, assetPath) {
			return getEntryAssetOp(readDeps, collection, slug, assetPath)
		},
		getProjectAsset(assetPath) {
			return getProjectAssetOp(readDeps, assetPath)
		},
		createEntry(input) {
			return mutateEntry(deps => createEntryOp(deps, input))
		},
		updateEntry(input) {
			return mutateEntry(deps => updateEntryOp(deps, input))
		},
		deleteEntry(collection, slug) {
			return mutateEntry(deps => deleteEntryOp(deps, collection, slug))
		},
		renameEntry(collection, from, to) {
			return mutateEntry(deps => renameEntryOp(deps, collection, from, to))
		},
		addArrayItem(input) {
			return mutateEntry(deps => addArrayItemOp(deps, input))
		},
		removeArrayItem(input) {
			return mutateEntry(deps => removeArrayItemOp(deps, input))
		},
		createPage(input) {
			return mutate(over => createPageOp({ fs: over }, input))
		},
		duplicatePage(input) {
			return mutate(over => duplicatePageOp({ fs: over }, input))
		},
		deletePage(input) {
			return mutate(over => deletePageOp({ fs: over }, input))
		},
		getLayouts() {
			return getLayoutsOp({ fs })
		},
		listRedirects() {
			return listRedirectsOp({ fs })
		},
		addRedirect(input) {
			return mutate(over => addRedirectOp({ fs: over }, input))
		},
		updateRedirect(input) {
			return mutate(over => updateRedirectOp({ fs: over }, input))
		},
		deleteRedirect(input) {
			return mutate(over => deleteRedirectOp({ fs: over }, input))
		},
		media: opts.media,
	}
}
