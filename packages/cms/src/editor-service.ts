import { type CmsCore, type CmsFileSystem, resolvePathnameFromSpec, scanRouteCollections } from '@nuasite/cms-core'
import path from 'node:path'
import type { CollectionOverrides } from './collection-overrides.ts'
import { getProjectRoot } from './config.ts'
import { handleCmsApiRequest } from './handlers/api-routes.ts'
import { buildMapPattern, detectArrayPattern, extractArrayElementProps, parseInlineArrayName } from './handlers/array-ops.ts'
import {
	extractPropsFromSource,
	findComponentInvocationLine,
	findFrontmatterEnd,
	getPageFileCandidates,
	normalizeFilePath,
} from './handlers/component-ops.ts'
import { placeComponents } from './handlers/component-placement.ts'
import { withPropSources } from './handlers/prop-source.ts'
import { processHtml } from './html-processor.ts'
import type { ManifestWriter } from './manifest-writer.ts'
import type { MediaStorageAdapter } from './media/types.ts'
import { currentProjectContext, type ProjectContext, projectFiles, runInProjectContext } from './project/context.ts'
import { runYieldingToHost } from './project/host-yield.ts'
import { InFlight } from './project/request-scope.ts'
import type { CollectionRouteInfo } from './project/state.ts'
import { withSourceFileHashes } from './source-finder/file-hashes.ts'
import {
	buildCollectionTextIndex,
	collectionsReadByPage,
	declaredSitePathFromData,
	enhanceManifestWithSourceSnippets,
	filesBehindPage,
	findCollectionSource,
	findSourceLocation,
	parseMarkdownContent,
	readableCollectionsHoldText,
	reindexDirtyFiles,
} from './source-finder/index.ts'
import { markdownRegionLookup } from './source-finder/markdown-region.ts'
import { pageRouteFile, projectRelativeSource } from './source-finder/source-files.ts'
import type { PageSources } from './source-finder/types.ts'
import type {
	CmsMarkerOptions,
	CollectionDefinition,
	CollectionEntry,
	CollectionEntryInfo,
	ComponentDefinition,
	ComponentInstance,
	ManifestEntry,
	PageSeoData,
} from './types.ts'
import { firstNonEmptyLine, generateSourceHash } from './utils.ts'

/**
 * The visual editor's server side, independent of how pages are served: it marks rendered HTML
 * and records each page's manifest, serves the manifests, and answers the editor's API. The Astro
 * dev server drives it through Vite middleware; another host calls it directly. Every call runs in
 * the service's project context.
 */
export interface EditorServiceOptions {
	context: ProjectContext
	config: Required<CmsMarkerOptions>
	manifestWriter: ManifestWriter
	componentDefinitions: Record<string, ComponentDefinition>
	/** The editor API (`/_nua/cms/*`). Left out when another server answers it (proxy mode). */
	api?: {
		core: CmsCore
		fs: CmsFileSystem
		contentDir: string
		mediaAdapter?: MediaStorageAdapter
		maxUploadSize: number
		collectionOverrides?: CollectionOverrides
	}
}

/** The body of `/<page>.json`. */
export interface PageManifestResponse {
	page: string
	entries: Record<string, ManifestEntry>
	components: Record<string, ComponentInstance>
	componentDefinitions: Record<string, ComponentDefinition>
	collection?: CollectionEntry
	seo?: PageSeoData
}

export class EditorService {
	private readonly context: ProjectContext
	private readonly config: Required<CmsMarkerOptions>
	private readonly manifestWriter: ManifestWriter
	private componentDefinitions: Record<string, ComponentDefinition>
	private readonly api: EditorServiceOptions['api']
	/**
	 * Per page, the source resolution of its latest render, until a run of it settles. A manifest
	 * request waits for it, so the editor never receives entries without `sourcePath`, which it would
	 * treat as locked.
	 */
	private readonly unresolved = new Map<string, UnresolvedPage>()
	/**
	 * Resolutions in flight. A request joins only one it started itself and runs the resolution again
	 * otherwise: one another request started may never settle when that request was cut off.
	 */
	private readonly resolving = new InFlight<UnresolvedPage, void>()
	/** On-demand source searches in flight, by page and entry, so repeated clicks share one search. */
	private readonly pendingEntrySearch = new InFlight<string, void>()
	/** Entries a search found no source for; a new render of the page brings new entry objects. */
	private readonly unlocatable = new WeakSet<ManifestEntry>()
	private rendersStarted = 0
	/** Per page, the order of the render its manifest is of. */
	private readonly recordedRenders = new Map<string, number>()

	constructor(options: EditorServiceOptions) {
		this.context = options.context
		this.config = options.config
		this.manifestWriter = options.manifestWriter
		this.componentDefinitions = options.componentDefinitions
		this.api = options.api
	}

	setComponentDefinitions(definitions: Record<string, ComponentDefinition>): void {
		this.componentDefinitions = definitions
	}

	/** The order of a render that starts now, for {@link processPage}: take it as early as the start of the render is known. */
	startRender(): number {
		return ++this.rendersStarted
	}

	/**
	 * Mark a rendered page and record its manifest. Returns the marked HTML as soon as the
	 * elements are marked; their source locations are resolved after that, and
	 * {@link pageManifest} waits for them. With `waitUntil`, that resolution is handed to it and
	 * gives the event loop a turn between chunks of files. With `sourcesOnDemand`, it starts only
	 * when the page's manifest or an API request needs it, so nothing runs past the page's response.
	 * When a render of the page that started after `render` is recorded already, its manifest stays.
	 */
	processPage(
		pagePath: string,
		html: string,
		render: number,
		options: { waitUntil?: (work: Promise<unknown>) => void; sourcesOnDemand?: boolean } = {},
	): Promise<string> {
		const { waitUntil } = options
		return runInProjectContext(this.context, async () => {
			const { html: markedHtml, ...sources } = await markHtml(html, pagePath, this.config, this.manifestWriter)
			// The writes after this one look for the entries recorded here, so they need no check of the order.
			if ((this.recordedRenders.get(pagePath) ?? 0) > render) return markedHtml
			this.recordedRenders.set(pagePath, render)
			this.manifestWriter.addPage(pagePath, sources.entries, sources.components, sources.collection, sources.seo)
			const page = this.recordUnresolved(pagePath, sources, options.sourcesOnDemand === true)
			if (page.onDemand) return markedHtml
			const resolveSources = () => this.resolveSources(pagePath, sources)
			// Yielding only when the host keeps the work alive: a host that does not may drop a timer once its request ends.
			const phase2 = this.startResolution(pagePath, page, () => waitUntil ? runYieldingToHost(resolveSources) : resolveSources())
			// After the work is recorded: the manifest waits for it even if `waitUntil` throws.
			waitUntil?.(phase2)
			return markedHtml
		})
	}

	private resolveSources(pagePath: string, sources: SourceResolutionInput): Promise<void> {
		return enhanceManifestInBackground(
			pagePath,
			sources.entries,
			sources.components,
			sources.collection,
			sources.seo,
			sources.collectionDefinitions,
			this.config,
			this.manifestWriter,
		)
	}

	/** Records the resolution of the page's latest render; a method of its own, so the closure holds neither the input nor the marked HTML. */
	private recordUnresolved(pagePath: string, sources: SourceResolutionInput, onDemand: boolean): UnresolvedPage {
		const page: UnresolvedPage = {
			onDemand,
			resolve: () =>
				runInProjectContext(this.context, () =>
					// The request that starts it waits for it, so it may yield: that request keeps it alive.
					runYieldingToHost(async () => {
						// As the page render does: files invalidated since then are indexed again before the lookup.
						await reindexDirtyFiles()
						await this.resolveSources(pagePath, sources)
					})),
		}
		this.unresolved.set(pagePath, page)
		return page
	}

	/** The resolution of `page` this request has in flight, or `start()`; the first run to settle, failed or not, resolves the page. */
	private startResolution(pagePath: string, page: UnresolvedPage, start: () => Promise<void>): Promise<void> {
		return this.resolving.join(page, () => {
			const work = start()
			const settled = () => {
				if (this.unresolved.get(pagePath) === page) this.unresolved.delete(pagePath)
			}
			work.then(settled, settled)
			return work
		})
	}

	/** The page's source resolution, until one settles: the one this request runs, started when there is none. */
	private phase2Of(pagePath: string): Promise<void> | undefined {
		const page = this.unresolved.get(pagePath)
		if (page === undefined) return undefined
		return this.startResolution(pagePath, page, page.resolve)
	}

	/**
	 * The manifest of a page {@link processPage} has seen, once its sources are resolved.
	 * `locateEntry` names an entry whose text the page load left without a source: it is searched
	 * for across the project before the manifest is returned.
	 */
	async pageManifest(pagePath: string, options: { locateEntry?: string } = {}): Promise<PageManifestResponse | undefined> {
		const inFlight = this.phase2Of(pagePath)
		if (inFlight) {
			try {
				await inFlight
			} catch {
				// Serve whatever partial manifest there is.
			}
		}
		if (options.locateEntry !== undefined) await this.locateEntry(pagePath, options.locateEntry)
		const pageData = this.manifestWriter.getPageManifest(pagePath)
		if (!pageData) return undefined
		const response: PageManifestResponse = {
			page: pagePath,
			entries: pageData.entries,
			components: pageData.components,
			componentDefinitions: this.componentDefinitions,
		}
		if (pageData.collection) response.collection = pageData.collection
		if (pageData.seo) response.seo = pageData.seo
		return response
	}

	private async locateEntry(pagePath: string, entryId: string): Promise<void> {
		const search = this.pendingEntrySearch.join(
			`${pagePath}\0${entryId}`,
			() => runInProjectContext(this.context, () => locateTextOnDemand(pagePath, entryId, this.manifestWriter, this.unlocatable)),
		)
		try {
			await search
		} catch (error) {
			console.error('[cms] On-demand source search failed:', error)
		}
	}

	/** The body of `/cms-manifest.json`: definitions, colors and every page the editor can link to. */
	globalManifest(): Promise<Record<string, unknown>> {
		return runInProjectContext(this.context, async () => {
			// Pages from the filesystem, then collection entry pages, then visited pages (with SEO titles).
			const pageMap = new Map<string, { pathname: string; title?: string }>()
			for (const pagePath of await discoverPagesFromFilesystem()) {
				pageMap.set(pagePath, { pathname: pagePath })
			}
			const { collectionDefinitions, entryPages } = buildCollectionManifestPages(
				this.manifestWriter.getCollectionDefinitions(),
				await discoverCollectionRoutes(),
			)
			for (const page of entryPages) {
				pageMap.set(page.pathname, page)
			}
			for (const [pagePath, data] of this.manifestWriter.getPageDataForPreviews()) {
				const existing = pageMap.get(pagePath)
				const title = data.seo?.title?.content || existing?.title
				pageMap.set(pagePath, { pathname: pagePath, ...(title ? { title } : {}) })
			}
			const pages = Array.from(pageMap.values()).sort((a, b) => a.pathname.localeCompare(b.pathname))

			const manifest: Record<string, unknown> = {
				componentDefinitions: this.componentDefinitions,
				availableColors: this.manifestWriter.getAvailableColors(),
				availableTextStyles: this.manifestWriter.getAvailableTextStyles(),
				pages,
			}
			if (Object.keys(collectionDefinitions).length > 0) manifest.collectionDefinitions = collectionDefinitions
			const mdxComponents = this.manifestWriter.getMdxComponents()
			if (mdxComponents) manifest.mdxComponents = mdxComponents
			return manifest
		})
	}

	/** Answer `/_nua/cms/<route>`; `undefined` when this service has no API. */
	handleApi(route: string, request: Request): Promise<Response> | undefined {
		const api = this.api
		if (!api) return undefined
		return runInProjectContext(this.context, async () => {
			// The handlers read page manifests: sources left for on demand, not started or started by any request, are resolved first.
			const onDemand = [...this.unresolved].filter(([, page]) => page.onDemand).map(([pagePath]) => this.phase2Of(pagePath))
			// A failed resolution leaves the manifest partial, as the manifest request serves it.
			await Promise.allSettled(onDemand)
			return handleCmsApiRequest(route, request, { ...api, manifestWriter: this.manifestWriter, projectRoot: this.context.root })
		})
	}
}

/** The source resolution of one render of a page. */
interface UnresolvedPage {
	/** Processed with `sourcesOnDemand`: nothing resolves it until a request needs its manifest. */
	onDemand: boolean
	/** Runs the resolution, as a request that waits for it does. */
	resolve: () => Promise<void>
}

/** What the source resolution of a page reads from its marked render: all of it but the HTML. */
type SourceResolutionInput = Omit<Awaited<ReturnType<typeof markHtml>>, 'html'>

/**
 * Phase 1 (fast): Mark HTML with CMS IDs and build basic manifest entries.
 * Returns quickly so the page can be sent to the browser without delay.
 * Source resolution and snippet enhancement are deferred to Phase 2.
 */
async function markHtml(
	html: string,
	pagePath: string,
	config: Required<CmsMarkerOptions>,
	manifestWriter: ManifestWriter,
) {
	// Re-index only files that changed since last page load (tracked by Vite watcher).
	await reindexDirtyFiles()

	// In dev mode, reset counter per page for consistent IDs during HMR
	let pageCounter = 0
	const idGenerator = () => `cms-${pageCounter++}`

	// Check if this is a collection page
	const collectionInfo = await findCollectionSource(pagePath, config.contentDir, manifestWriter.getCollectionDefinitions())
	const isCollectionPage = !!collectionInfo

	let mdContent: Awaited<ReturnType<typeof parseMarkdownContent>> | undefined
	if (collectionInfo) {
		mdContent = await parseMarkdownContent(collectionInfo)
	}

	const bodyFirstLine = firstNonEmptyLine(mdContent?.body)

	const pageFiles = await headLookupFiles(pagePath, config)
	const result = await processHtml(
		html,
		pagePath,
		{
			attributeName: config.attributeName,
			includeTags: config.includeTags,
			excludeTags: config.excludeTags,
			includeEmptyText: config.includeEmptyText,
			generateManifest: config.generateManifest,
			markComponents: config.markComponents,
			componentDirs: config.componentDirs,
			skipMarkdownContent: isCollectionPage,
			collectionInfo: collectionInfo
				? { name: collectionInfo.name, slug: collectionInfo.slug, bodyFirstLine, bodyText: mdContent?.body, contentPath: collectionInfo.file }
				: undefined,
			findMarkdownRegion: markdownRegionLookup(pageFiles, manifestWriter.getCollectionDefinitions()),
			seo: config.seo,
			pageFiles,
			collectionDefinitions: manifestWriter.getCollectionDefinitions(),
			editing: manifestWriter.getEditingMode(),
			plainLists: true,
			markRender: true,
		},
		idGenerator,
	)

	// Build collection entry if this is a collection page
	let collectionEntry: CollectionEntry | undefined
	if (collectionInfo && mdContent) {
		collectionEntry = {
			collectionName: mdContent.collectionName,
			collectionSlug: mdContent.collectionSlug,
			sourcePath: mdContent.file,
			frontmatter: mdContent.frontmatter,
			body: mdContent.body,
			bodyStartLine: mdContent.bodyStartLine,
			wrapperId: result.collectionWrapperId,
		}
	}

	return {
		html: result.html,
		entries: result.entries,
		components: result.components,
		collection: collectionEntry,
		seo: result.seo,
		collectionDefinitions: result.collectionDefinitions,
	}
}

/**
 * Phase 2 (background): Resolve source locations, enhance snippets, populate
 * component props, and update the manifest. Runs after the HTML response is sent.
 */
export async function enhanceManifestInBackground(
	pagePath: string,
	entries: Record<string, ManifestEntry>,
	components: Record<string, ComponentInstance>,
	collection: CollectionEntry | undefined,
	seo: PageSeoData | undefined,
	collectionDefinitions: Record<string, CollectionDefinition> | undefined,
	config: Required<CmsMarkerOptions>,
	manifestWriter: ManifestWriter,
): Promise<void> {
	try {
		// Populate component props from source invocations
		const projectRoot = getProjectRoot()
		const fileCache = new Map<string, string[] | null>()
		const readLines = async (filePath: string): Promise<string[] | null> => {
			if (fileCache.has(filePath)) return fileCache.get(filePath)!
			try {
				const content = await projectFiles().readFile(filePath)
				const lines = content.split('\n')
				fileCache.set(filePath, lines)
				return lines
			} catch {
				fileCache.set(filePath, null)
				return null
			}
		}

		for (const comp of Object.values(components)) {
			if (comp.componentName.startsWith('__array:')) continue

			let found = false

			if (comp.invocationSourcePath) {
				const filePath = normalizeFilePath(comp.invocationSourcePath)
				const lines = await readLines(path.resolve(projectRoot, filePath))
				if (lines) {
					const invLine = findComponentInvocationLine(lines, comp.componentName, comp.invocationIndex ?? 0)
					if (invLine >= 0) {
						comp.props = extractPropsFromSource(lines, invLine, comp.componentName)
						found = true
					}
				}
			}

			if (!found) {
				for (const candidate of getPageFileCandidates(pagePath)) {
					const lines = await readLines(path.resolve(projectRoot, candidate))
					if (lines) {
						const invLine = findComponentInvocationLine(lines, comp.componentName, comp.invocationIndex ?? 0)
						if (invLine >= 0) {
							comp.props = extractPropsFromSource(lines, invLine, comp.componentName)
							break
						}
					}
				}
			}
		}

		// Resolve spread props for array-rendered components
		const componentGroups = new Map<string, typeof components[string][]>()
		for (const comp of Object.values(components)) {
			const key = `${comp.componentName}::${comp.invocationSourcePath ?? ''}`
			if (!componentGroups.has(key)) componentGroups.set(key, [])
			componentGroups.get(key)!.push(comp)
		}

		for (const group of componentGroups.values()) {
			if (group.length < 1) continue
			if (!group.some(c => Object.keys(c.props).length === 0)) continue

			const firstComp = group[0]!
			const filePath = normalizeFilePath(firstComp.invocationSourcePath ?? firstComp.sourcePath)
			const lines = await readLines(path.resolve(projectRoot, filePath))
			if (!lines) continue

			const fmEnd = findFrontmatterEnd(lines)

			let pattern: ReturnType<typeof detectArrayPattern>
			const parsed = parseInlineArrayName(firstComp.componentName)
			if (parsed) {
				const { arrayVarName, mapOccurrence } = parsed
				const mapRegex = new RegExp(buildMapPattern(arrayVarName))
				let mapLine = -1
				let seen = 0
				for (let i = fmEnd; i < lines.length; i++) {
					if (mapRegex.test(lines[i]!)) {
						if (seen === mapOccurrence) {
							mapLine = i
							break
						}
						seen++
					}
				}
				if (mapLine < 0) continue
				pattern = { arrayVarName, mapLineIndex: mapLine }
			} else {
				const invLine = findComponentInvocationLine(lines, firstComp.componentName, 0)
				if (invLine < 0) continue
				pattern = detectArrayPattern(lines, invLine)
			}
			if (!pattern) continue
			if (fmEnd === 0) continue

			const frontmatterContent = lines.slice(1, fmEnd - 1).join('\n')

			const sorted = [...group].sort((a, b) => (a.invocationIndex ?? 0) - (b.invocationIndex ?? 0))
			for (let i = 0; i < sorted.length; i++) {
				const comp = sorted[i]!
				if (Object.keys(comp.props).length > 0) continue

				const arrayProps = extractArrayElementProps(frontmatterContent, pattern.arrayVarName, i)
				if (arrayProps) {
					comp.props = arrayProps
				}
			}
		}

		const pageFiles = getPageFileCandidates(pagePath)
		const page = { ...pageSources(pageFiles, components), routeFile: await pageRouteFile(pagePath) }
		const enhanced = await withSourceFileHashes(await enhanceManifestWithSourceSnippets(entries, collectionDefinitions, pageFiles, page))

		const placements = await placeComponents(components, pagePath)
		for (const comp of Object.values(components)) {
			const placement = placements.get(comp.id)
			if (!placement) continue
			comp.placement = placement.kind
			comp.placementHash = generateSourceHash(placement.content)
			if (placement.parentId !== undefined) comp.parentId = placement.parentId
		}
		const placed = await withPropSources(enhanced, components, placements)

		// A newer render of the page, or another run of this resolution, recorded the page meanwhile: its manifest stays.
		const recorded = manifestWriter.getPageManifest(pagePath)
		if (recorded && recorded.entries !== entries) return
		// Text the snippet pass left without a source is searched for only when the editor asks
		// (locateTextOnDemand): that search walks every source file, which a page with many such
		// entries cannot pay on each load.
		manifestWriter.addPage(pagePath, placed, components, collection, seo)
	} catch (error) {
		console.error('[cms] Background enhancement failed:', error)
	}
}

/**
 * Search the files a page is built from for the source of one text entry the page load left without
 * one, and record what is found in the page's manifest. A page re-rendered meanwhile keeps its new manifest.
 */
async function locateTextOnDemand(
	pagePath: string,
	entryId: string,
	manifestWriter: ManifestWriter,
	unlocatable: WeakSet<ManifestEntry>,
): Promise<void> {
	const pageData = manifestWriter.getPageManifest(pagePath)
	const entry = pageData?.entries[entryId]
	if (!pageData || !entry || unlocatable.has(entry) || entry.sourcePath || entry.imageMetadata?.src || !entry.text || !entry.tag) return
	if (entry.textResolved === false || entry.propAddress) return

	const pageFiles = getPageFileCandidates(pagePath)
	const { renderedFiles } = pageSources(pageFiles, pageData.components)
	const collections = manifestWriter.getCollectionDefinitions()
	// A page render drops the collection text index until its phase 2 rebuilds it.
	await buildCollectionTextIndex(collections)
	const readable = await collectionsReadByPage(pageData.entries, [...pageFiles, ...renderedFiles], collections)
	const route = await pageRouteFile(pagePath)
	const within = await filesBehindPage(pageData.entries, [...pageFiles, ...renderedFiles, ...(route ? [route] : [])])
	// Collection content phase 2 could not pin to one entry: equal text in a template is not its source.
	const location = readableCollectionsHoldText(entry.text, readable)
		? undefined
		: await findSourceLocation(entry.text, entry.tag, pageFiles, renderedFiles, within)
	const placed: Record<string, ManifestEntry> = location
		? await withSourceFileHashes({
			[entryId]: {
				...entry,
				sourcePath: location.file,
				sourceLine: location.line,
				sourceSnippet: location.snippet,
				...(location.variableName ? { variableName: location.variableName } : {}),
			},
		})
		: {}

	// Another entry's search may have rewritten the page manifest meanwhile; a new render replaces the entry.
	const current = manifestWriter.getPageManifest(pagePath)
	if (!current || current.entries[entryId] !== entry) return
	if (!location) {
		unlocatable.add(entry)
		return
	}
	manifestWriter.addPage(pagePath, { ...current.entries, ...placed }, current.components, current.collection, current.seo)
}

/** The files `components` say the page is rendered from: each component's own file and the file invoking it. */
function pageSources(pageFiles: readonly string[], components: Record<string, ComponentInstance>): PageSources {
	const rendered = new Set(pageFiles)
	for (const component of Object.values(components)) {
		rendered.add(projectRelativeSource(component.sourcePath))
		if (component.invocationSourcePath) rendered.add(projectRelativeSource(component.invocationSourcePath))
	}
	return { renderedFiles: [...rendered], components }
}

/** The page's own files its head is looked up in: its literal candidates, and the route file that renders it, unless the head is not tracked. */
async function headLookupFiles(pagePath: string, config: Required<CmsMarkerOptions>): Promise<string[]> {
	const candidates = getPageFileCandidates(pagePath)
	if (config.seo.trackSeo === false) return candidates
	const route = await pageRouteFile(pagePath)
	return route === undefined || candidates.includes(route) ? candidates : [...candidates, route]
}

/** Page file extensions recognized by Astro */
const PAGE_EXTENSIONS = new Set(['.astro', '.md', '.mdx'])

/**
 * Scan src/pages directory to discover all static page routes.
 * Skips dynamic routes (files with [ in the name) and API routes (.ts/.js).
 */
async function discoverPagesFromFilesystem(): Promise<string[]> {
	const projectRoot = getProjectRoot()
	const pagesDir = path.join(projectRoot, 'src', 'pages')

	try {
		await projectFiles().access(pagesDir)
	} catch {
		return []
	}

	const pages: string[] = []

	async function walk(dir: string, urlPrefix: string) {
		const entries = await projectFiles().readdir(dir)
		for (const entry of entries) {
			if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue

			const fullPath = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				// Skip directories with dynamic segments
				if (entry.name.includes('[')) continue
				await walk(fullPath, `${urlPrefix}${entry.name}/`)
			} else {
				const ext = path.extname(entry.name)
				if (!PAGE_EXTENSIONS.has(ext)) continue
				// Skip dynamic routes
				if (entry.name.includes('[')) continue

				const baseName = path.basename(entry.name, ext)
				const pagePath = baseName === 'index'
					? urlPrefix.replace(/\/$/, '') || '/'
					: `${urlPrefix}${baseName}`
				pages.push(pagePath)
			}
		}
	}

	await walk(pagesDir, '/')
	return pages
}

/** Invalidate the cached collection routes (called when route files change) */
export function invalidateCollectionRoutesCache() {
	currentProjectContext().state.collectionRoutes = null
}

/**
 * Discover which collections are rendered as pages by scanning src/pages for
 * dynamic route files (e.g. [slug].astro) that call getCollection(). Returns a
 * map from collection name to its route info (see {@link CollectionRouteInfo}).
 * Recurses into dynamic directories too (e.g. `[topic]/[slug].astro`) so those
 * collections are still recognized as routed, just without a static prefix.
 * Result is cached after first call.
 */
export async function discoverCollectionRoutes(): Promise<Map<string, CollectionRouteInfo>> {
	const state = currentProjectContext().state
	if (state.collectionRoutes) return state.collectionRoutes

	const projectRoot = getProjectRoot()
	const pagesDir = path.join(projectRoot, 'src', 'pages')
	const routes = new Map<string, CollectionRouteInfo>()

	try {
		await projectFiles().access(pagesDir)
	} catch {
		state.collectionRoutes = routes
		return routes
	}

	async function walk(dir: string, urlPrefix: string, dynamicAncestor: boolean) {
		const entries = await projectFiles().readdir(dir)
		for (const entry of entries) {
			if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue

			const fullPath = path.join(dir, entry.name)
			if (entry.isDirectory()) {
				await walk(fullPath, `${urlPrefix}${entry.name}/`, dynamicAncestor || entry.name.includes('['))
			} else {
				const ext = path.extname(entry.name)
				if (!PAGE_EXTENSIONS.has(ext)) continue
				// Only interested in dynamic route files
				if (!entry.name.includes('[')) continue

				try {
					const content = await projectFiles().readFile(fullPath)
					const { staticPaths, all } = scanRouteCollections(content)
					const names = staticPaths.length > 0 ? staticPaths : all.slice(0, 1)
					for (const name of names) {
						// A static prefix is only usable when no ancestor directory is
						// itself dynamic — otherwise record "routed, no prefix" so the
						// caller still trusts declared URLs without fabricating one.
						routes.set(name, dynamicAncestor ? true : urlPrefix)
					}
				} catch { /* skip unreadable files */ }
			}
		}
	}

	await walk(pagesDir, '/', false)
	state.collectionRoutes = routes
	return routes
}

/** One page of the dev manifest's `pages` list, as contributed by a collection entry. */
interface EntryPage {
	pathname: string
	title?: string
}

/**
 * Project the scanned collection definitions for the dev manifest response: resolve each
 * entry's page URL, and report which pages those entries contribute to the manifest's
 * `pages` list. Pathnames are pre-populated so the collections browser can redirect to a
 * detail page without visiting it first. The entry's own declared URL
 * (urlPath/permalink/…) is preferred over the discovered static route prefix, because it
 * is correct even when the collection is served under a *dynamic* prefix (e.g.
 * `[topic]/[slug]`) that `discoverCollectionRoutes` can't map to a static one.
 *
 * Definitions are copied rather than mutated so heuristic pathnames don't persist if the
 * route file is later removed.
 */
export function buildCollectionManifestPages(
	collectionDefs: Record<string, CollectionDefinition>,
	collectionRoutes: Map<string, CollectionRouteInfo>,
): { collectionDefinitions: Record<string, CollectionDefinition>; entryPages: EntryPage[] } {
	const collectionDefinitions: Record<string, CollectionDefinition> = {}
	const entryPages: EntryPage[] = []

	for (const [name, def] of Object.entries(collectionDefs)) {
		const routeInfo = collectionRoutes.get(def.name)
		const routePrefix = typeof routeInfo === 'string' ? routeInfo : undefined
		// Whether any page route renders this collection. The heuristic fallbacks below (a
		// frontmatter-declared site path, or the discovered route prefix) only apply to
		// routed collections — otherwise a declared `cms.pathname` spec whose fields are
		// missing for an entry would fabricate a URL from an unrelated frontmatter field
		// (e.g. a data collection's own `url`).
		const routed = routeInfo !== undefined

		// A `fragment` collection is rendered inside other pages and has no page of its own,
		// so every source below would fabricate a URL that 404s — including `entry.pathname`,
		// which `addPage()` set to whichever page happened to render the fragment. It gets
		// `previewOf` instead, which is a preview target and not a URL of its own.
		// Otherwise: a declarative `cms.pathname` rule is the highest-priority source — it wins
		// over the rendered-route pathname. resolvePathnameFromSpec is the same resolver
		// manifest-writer uses at build, so dev-preview and the built manifest agree.
		const resolvePathname = (entry: CollectionEntryInfo): string | undefined =>
			def.fragment
				? undefined
				: resolvePathnameFromSpec(def, entry.data)
					?? entry.pathname
					?? (routed ? declaredSitePathFromData(entry.data) : undefined)
					?? (routePrefix ? `${routePrefix}${entry.slug}` : undefined)

		// Only patch entries whose resolved pathname/preview target differs from what they
		// already have, so unchanged definitions keep their identity.
		const previewPathname = def.fragment ? def.previewOf : undefined
		const patchedEntries = def.entries?.map(e => {
			const pathname = resolvePathname(e)
			if (pathname === e.pathname && previewPathname === e.previewPathname) return e
			const { pathname: _oldPathname, previewPathname: _oldPreview, ...rest } = e
			const patched: CollectionEntryInfo = { ...rest }
			if (pathname) patched.pathname = pathname
			if (previewPathname) patched.previewPathname = previewPathname
			return patched
		})
		const changed = patchedEntries?.some((e, i) => e !== def.entries![i]) ?? false
		const projected = changed ? { ...def, entries: patchedEntries! } : def
		collectionDefinitions[name] = projected

		// A fragment collection contributes no pages: its `previewOf` page belongs to
		// whatever really renders it, and an entry must never shadow that page in the
		// manifest. Entries of a fragment collection have no pathname anyway — the `continue`
		// keeps that a property of the collection rather than of the resolver.
		if (projected.fragment) continue
		for (const entry of projected.entries ?? []) {
			if (entry.pathname) {
				entryPages.push({ pathname: entry.pathname, title: entry.title })
			}
		}
	}

	return { collectionDefinitions, entryPages }
}
