import { resolvePathnameFromSpec } from '@nuasite/cms-core'
import type { EditingMode } from '@nuasite/cms-types'
import path from 'node:path'
import { getProjectRoot } from './config.ts'
import { projectFiles } from './project/context.ts'
import { parseTailwindConfig, parseTextStyles } from './tailwind-colors.ts'
import type {
	AvailableColors,
	AvailableTextStyles,
	CmsManifest,
	CollectionDefinition,
	CollectionEntry,
	ComponentDefinition,
	ComponentInstance,
	ManifestEntry,
	ManifestMetadata,
	PageEntry,
	PageSeoData,
} from './types.ts'
import { generateManifestContentHash, generateSourceFileHashes } from './utils.ts'

/** Current manifest schema version */
const MANIFEST_VERSION = '1.0'

/**
 * Manages streaming manifest writes during build.
 * Accumulates entries and writes per-page manifests as pages are processed.
 */
export class ManifestWriter {
	private globalManifest: CmsManifest
	private pageManifests: Map<string, {
		entries: Record<string, ManifestEntry>
		components: Record<string, ComponentInstance>
		collection?: CollectionEntry
		seo?: PageSeoData
	}> = new Map()
	private outDir: string = ''
	private manifestFile: string
	private componentDefinitions: Record<string, ComponentDefinition>
	private collectionDefinitions: Record<string, CollectionDefinition> = {}
	private editingMode: EditingMode = 'auto'
	private availableColors: AvailableColors | undefined
	private availableTextStyles: AvailableTextStyles | undefined
	private mdxComponents: string[] | undefined
	private writeQueue: Promise<void> = Promise.resolve()

	constructor(manifestFile: string, componentDefinitions: Record<string, ComponentDefinition> = {}) {
		this.manifestFile = manifestFile
		this.componentDefinitions = componentDefinitions
		this.globalManifest = {
			entries: {},
			components: {},
			componentDefinitions,
			collections: {},
			collectionDefinitions: {},
		}
	}

	/**
	 * Set the output directory for manifest files
	 */
	setOutDir(dir: string): void {
		this.outDir = dir
	}

	/**
	 * Update component definitions (called after initial scan)
	 */
	setComponentDefinitions(definitions: Record<string, ComponentDefinition>): void {
		this.componentDefinitions = definitions
		this.globalManifest.componentDefinitions = definitions
	}

	/**
	 * Set the list of component names allowed in the MDX component picker
	 */
	setMdxComponents(names: string[]): void {
		this.mdxComponents = names
		this.globalManifest.mdxComponents = names
	}

	/**
	 * Load available Tailwind colors and text styles from the project's CSS config
	 */
	async loadAvailableColors(projectRoot: string = getProjectRoot()): Promise<void> {
		this.availableColors = await parseTailwindConfig(projectRoot)
		this.availableTextStyles = await parseTextStyles(projectRoot)
		this.globalManifest.availableColors = this.availableColors
		this.globalManifest.availableTextStyles = this.availableTextStyles
	}

	/**
	 * Set available colors directly (for testing or custom colors)
	 */
	setAvailableColors(colors: AvailableColors): void {
		this.availableColors = colors
		this.globalManifest.availableColors = colors
	}

	/**
	 * Set available text styles directly (for testing or custom styles)
	 */
	setAvailableTextStyles(textStyles: AvailableTextStyles): void {
		this.availableTextStyles = textStyles
		this.globalManifest.availableTextStyles = textStyles
	}

	/**
	 * Set collection definitions (inferred schemas for content collections)
	 */
	setCollectionDefinitions(definitions: Record<string, CollectionDefinition>): void {
		this.collectionDefinitions = definitions
		// Strip entry.data before publishing to the manifest — it's only needed
		// server-side (for reference detection) and would bloat the browser payload.
		const stripped: Record<string, CollectionDefinition> = {}
		for (const [name, def] of Object.entries(definitions)) {
			stripped[name] = def.entries
				? { ...def, entries: def.entries.map(({ data, ...rest }) => rest) }
				: def
		}
		this.globalManifest.collectionDefinitions = stripped
	}

	/**
	 * Get collection definitions
	 */
	getCollectionDefinitions(): Record<string, CollectionDefinition> {
		return this.collectionDefinitions
	}

	/** Which elements pages offer for editing, from the project's `cmsConfig.editing`. */
	setEditingMode(mode: EditingMode): void {
		this.editingMode = mode
	}

	getEditingMode(): EditingMode {
		return this.editingMode
	}

	/**
	 * Clear all entry pathnames on collection definitions.
	 * Called when route files change so stale pathnames from addPage() don't
	 * point to routes that no longer exist.
	 */
	clearCollectionPathnames(): void {
		for (const def of Object.values(this.collectionDefinitions)) {
			if (def.entries) {
				for (const entry of def.entries) {
					entry.pathname = undefined
				}
			}
		}
	}

	/**
	 * Get the manifest path for a given page
	 * Places manifest next to the page: /about -> /about.json, / -> /index.json
	 */
	private getPageManifestPath(pagePath: string): string {
		if (pagePath === '/' || pagePath === '') {
			return path.join(this.outDir, 'index.json')
		}
		const cleanPath = pagePath.replace(/^\//, '')
		return path.join(this.outDir, `${cleanPath}.json`)
	}

	/**
	 * Add a page's entries to the manifest (called after each page is processed)
	 * This is non-blocking - writes are queued
	 */
	addPage(
		pagePath: string,
		entries: Record<string, ManifestEntry>,
		components: Record<string, ComponentInstance>,
		collection?: CollectionEntry,
		seo?: PageSeoData,
	): void {
		// Store in memory
		this.pageManifests.set(pagePath, { entries, components, collection, seo })

		// Update global manifest
		Object.assign(this.globalManifest.entries, entries)
		Object.assign(this.globalManifest.components, components)

		// Add collection entry to global manifest
		if (collection) {
			const collectionKey = `${collection.collectionName}/${collection.collectionSlug}`
			this.globalManifest.collections = this.globalManifest.collections || {}
			this.globalManifest.collections[collectionKey] = collection

			// Update pathname on collection definition entry (needed for dev mode
			// where finalize() doesn't run to populate pathnames)
			const def = this.collectionDefinitions[collection.collectionName]
			if (def?.entries) {
				const entry = def.entries.find(e => e.slug === collection.collectionSlug)
				if (entry) {
					entry.pathname = pagePath
				}
			}
		}

		// Queue the write operation (non-blocking, isolated errors)
		if (this.outDir) {
			this.writeQueue = this.writeQueue.then(() =>
				this.writePageManifest(pagePath, entries, components, collection, seo)
					.catch((err) => {
						console.error(`[@nuasite/cms] Failed to write manifest for ${pagePath}:`, err)
					})
			)
		}
	}

	/**
	 * Write a single page manifest to disk
	 */
	private async writePageManifest(
		pagePath: string,
		entries: Record<string, ManifestEntry>,
		components: Record<string, ComponentInstance>,
		collection?: CollectionEntry,
		seo?: PageSeoData,
	): Promise<void> {
		const manifestPath = this.getPageManifestPath(pagePath)

		// Generate metadata for this page manifest
		const metadata: ManifestMetadata = {
			version: MANIFEST_VERSION,
			generatedAt: new Date().toISOString(),
			generatedBy: 'cms',
			contentHash: generateManifestContentHash(entries),
			sourceFileHashes: generateSourceFileHashes(entries),
		}

		const pageManifest: {
			metadata: ManifestMetadata
			page: string
			entries: Record<string, ManifestEntry>
			components: Record<string, ComponentInstance>
			componentDefinitions: Record<string, ComponentDefinition>
			collection?: CollectionEntry
			seo?: PageSeoData
		} = {
			metadata,
			page: pagePath,
			entries,
			components,
			componentDefinitions: this.componentDefinitions,
		}

		if (collection) {
			pageManifest.collection = collection
		}

		if (seo) {
			pageManifest.seo = seo
		}

		await projectFiles().writeFile(manifestPath, JSON.stringify(pageManifest, null, 2))
	}

	/**
	 * Finalize manifest writes
	 * Call this in astro:build:done to ensure all writes complete
	 */
	async finalize(): Promise<{ totalEntries: number; totalPages: number; totalComponents: number }> {
		// Wait for all queued writes to complete
		await this.writeQueue

		// Build pages array with pathname and title, sorted by pathname
		const pages: PageEntry[] = Array.from(this.pageManifests.entries())
			.map(([pathname, data]) => {
				const entry: PageEntry = { pathname }
				if (data.seo?.title?.content) {
					entry.title = data.seo.title.content
				}
				return entry
			})
			.sort((a, b) => a.pathname.localeCompare(b.pathname))

		// Build a map from "collectionName/slug" → pagePath using page collections
		const collectionPathMap = new Map<string, string>()
		for (const [pagePath, data] of this.pageManifests) {
			if (data.collection) {
				const key = `${data.collection.collectionName}/${data.collection.collectionSlug}`
				collectionPathMap.set(key, pagePath)
			}
		}

		// Populate pathname on collection definition entries
		for (const def of Object.values(this.collectionDefinitions)) {
			if (!def.entries) continue
			for (const entry of def.entries) {
				// A declarative `cms.pathname` rule is the highest-priority source: it
				// wins over the rendered-page pathname. resolvePathnameFromSpec is the
				// same resolver the dev middleware uses, so dev and build agree.
				const fromSpec = resolvePathnameFromSpec(def, entry.data)
				if (fromSpec) {
					entry.pathname = fromSpec
					continue
				}
				const pathname = collectionPathMap.get(`${def.name}/${entry.slug}`)
				if (pathname) {
					entry.pathname = pathname
				}
			}
		}

		// Write global manifest with settings (component definitions, colors, text styles, collection definitions, and pages)
		if (this.outDir) {
			const globalManifestPath = path.join(this.outDir, this.manifestFile)
			const globalSettings: {
				componentDefinitions: Record<string, ComponentDefinition>
				collectionDefinitions?: Record<string, CollectionDefinition>
				availableColors?: AvailableColors
				availableTextStyles?: AvailableTextStyles
				pages: PageEntry[]
			} = {
				componentDefinitions: this.componentDefinitions,
				pages,
			}
			if (Object.keys(this.collectionDefinitions).length > 0) {
				globalSettings.collectionDefinitions = this.collectionDefinitions
			}
			if (this.availableColors) {
				globalSettings.availableColors = this.availableColors
			}
			if (this.availableTextStyles) {
				globalSettings.availableTextStyles = this.availableTextStyles
			}
			await projectFiles().writeFile(globalManifestPath, JSON.stringify(globalSettings, null, 2))
		}

		return {
			totalEntries: Object.keys(this.globalManifest.entries).length,
			totalPages: this.pageManifests.size,
			totalComponents: Object.keys(this.globalManifest.components).length,
		}
	}

	/**
	 * Get the global manifest (for virtual module support)
	 */
	getGlobalManifest(): CmsManifest {
		return this.globalManifest
	}

	/**
	 * Get a page's manifest data (for dev mode)
	 */
	getPageManifest(pagePath: string): {
		entries: Record<string, ManifestEntry>
		components: Record<string, ComponentInstance>
		collection?: CollectionEntry
		seo?: PageSeoData
	} | undefined {
		return this.pageManifests.get(pagePath)
	}

	/**
	 * Reset state (for dev mode reloads)
	 */
	reset(): void {
		this.pageManifests.clear()
		this.globalManifest = {
			entries: {},
			components: {},
			componentDefinitions: this.componentDefinitions,
			collections: {},
			collectionDefinitions: this.collectionDefinitions,
			availableColors: this.availableColors,
			availableTextStyles: this.availableTextStyles,
			mdxComponents: this.mdxComponents,
		}
		this.writeQueue = Promise.resolve()
	}

	/**
	 * Get page data for preview generation (pages and their components)
	 */
	getPageDataForPreviews(): Map<string, {
		entries: Record<string, ManifestEntry>
		components: Record<string, ComponentInstance>
		collection?: CollectionEntry
		seo?: PageSeoData
	}> {
		return this.pageManifests
	}

	/**
	 * Get component definitions
	 */
	getComponentDefinitions(): Record<string, ComponentDefinition> {
		return this.componentDefinitions
	}

	/**
	 * Get the output directory
	 */
	getOutDir(): string {
		return this.outDir
	}

	/**
	 * Get available colors (for use in dev middleware)
	 */
	getAvailableColors(): AvailableColors | undefined {
		return this.availableColors
	}

	/**
	 * Get available text styles (for use in dev middleware)
	 */
	getAvailableTextStyles(): AvailableTextStyles | undefined {
		return this.availableTextStyles
	}

	/**
	 * Get the list of component names allowed in the MDX component picker
	 */
	getMdxComponents(): string[] | undefined {
		return this.mdxComponents
	}
}
