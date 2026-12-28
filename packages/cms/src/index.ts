import type { AstroIntegration } from 'astro'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createLocalStorageAdapter, createNodeFs, createPublicStaticFileChecker, parseProjectCmsConfig } from '@nuasite/cms-core'
import type { EditingMode } from '@nuasite/cms-types'
import { processBuildOutput } from './build-processor.ts'
import type { CollectionOverrides } from './collection-overrides.ts'
import { ComponentRegistry } from './component-registry.ts'
import { getProjectRoot, setProjectRoot } from './config.ts'
import { createDevMiddleware } from './dev-middleware.ts'
import { getErrorCollector, resetErrorCollector } from './error-collector.ts'
import { parseHostOriginsEnv } from './host-origins.ts'
import { ADMIN_ROUTE, createLocalAdminMiddleware } from './local-admin.ts'
import { ManifestWriter } from './manifest-writer.ts'
import { addMarkdownPlugins } from './markdown/processor.ts'
import { rehypeCmsMarker } from './markdown/rehype.ts'
import { resolveMarkerConfig } from './marker-config.ts'
import type { MediaStorageAdapter } from './media/types.ts'
import { type CmsMode, resolveCmsMode } from './mode.ts'
import { packageRoot } from './package-root.ts'
import { mergeCmsRedirectsInto } from './redirects.ts'
import { type RouteMapSite, writeRouteMap } from './route-map-writer.ts'
import { scanCollections } from './scan-cache.ts'
import type { CmsFeatures, CmsMarkerOptions, ComponentDefinition } from './types.ts'
import { inlineNuasitePackages, userExternals } from './vite-plugin-inline-nuasite.ts'
import { createVitePlugin } from './vite-plugin.ts'

export { addMarkdownPlugins, unifiedOptionsOf } from './markdown/processor.ts'
export { cmsRemarkPlugins } from './markdown/remark.ts'

export interface NuaCmsOptions extends CmsMarkerOptions {
	/**
	 * URL to the CMS editor (inline visual-editing widget) script.
	 *
	 * Resolution order in dev:
	 * 1. this `src`, if set;
	 * 2. the `NUA_CMS_EDITOR_SRC` environment variable (lets the host runtime point
	 *    dev-preview at a specific CDN/local editor without a config change);
	 * 3. the public CDN editor (`DEFAULT_CDN_EDITOR_SRC`) when a pre-built editor
	 *    bundle ships with the package (the npm-installed case — e.g. a generated
	 *    site's dev-preview), so the inline editor updates via a CDN push,
	 *    independent of the site's `@nuasite/cms` version (matching hosting);
	 * 4. the bundled editor served from the dev server, used only in the monorepo
	 *    (no pre-built bundle) so editor source changes hot-reload.
	 */
	src?: string
	/**
	 * CMS configuration passed as window.NuaCmsConfig.
	 */
	cmsConfig?: {
		apiBase?: string
		highlightColor?: string
		debug?: boolean
		theme?: Record<string, string>
		themePreset?: string
		features?: CmsFeatures
		/**
		 * The origins of the pages that may embed the editor and drive it by `postMessage`
		 * (a hosting dashboard: `['https://dashboard.example']`; `'self'` for the site's own origin).
		 * Without it the editor takes no message from a parent window and sends none, so the host API
		 * is off. Defaults to the comma-separated `NUA_CMS_HOST_ORIGINS` environment variable, so a
		 * platform that runs the site's dev server can set it without touching the site's config. The
		 * editor also takes the origins listed on its own script URL (`?hostOrigins=`).
		 */
		hostOrigins?: string[]
		listStyles?: Array<{ label: string; class: string }>
		/**
		 * The project's language as a BCP 47 tag (`'cs'`). Collection labels are compared in it, so
		 * collections are listed in the same order for every editor and in every collection browser.
		 * Defaults to Astro's `i18n.defaultLocale`; without either, labels are compared as English.
		 *
		 * Only takes effect when written as a string literal (or a top-level `const` holding one)
		 * in the Astro config file itself, where the CMS options are passed: the `nua.cms` block,
		 * `nuaCms({ … })` or `nua({ cms: { … } })` in `integrations`. The value is read from that
		 * file's source, not from the options at runtime. A locale that comes from an env
		 * variable, a helper, an import, a spread, a conditional or `mergeConfig` does nothing,
		 * in the in-page editor as well as in a standalone sidecar; the dev server logs a warning
		 * when that happens. This way the two can never disagree.
		 */
		locale?: string
		/**
		 * Which elements of a page the inline editor offers:
		 * - `'auto'` (default): every text and image it can trace back to a source, found by matching.
		 * - `'mixed'`: the same, and an element marked with `data-nua-field` (from `editable()` or the
		 *   `Text`, `List` and `Image` components) is edited through its field address, never by matching.
		 * - `'explicit'`: only marked elements, and components.
		 *
		 * Read from the Astro config source like `locale`, so it only takes effect as a string literal there.
		 */
		editing?: EditingMode
		/** Open the entry editor's metadata (frontmatter) panel by default instead of collapsed. */
		openMetadataByDefault?: boolean
		/**
		 * Describes the host site's color theme. The CMS draws editor chrome and outlines
		 * in a contrasting color. 'auto' (default) detects via prefers-color-scheme and
		 * the page's computed background.
		 */
		siteTheme?: 'auto' | 'light' | 'dark'
	}
	/**
	 * Run mode (cms-headless F7). Controls whether the plugin serves a local
	 * full-page collections admin:
	 *
	 * - `local` (default for `pletivo dev` on a developer machine): lazily spawn an
	 *   in-process cms-sidecar over the project's `node:fs` and serve the
	 *   `@nuasite/collections-admin` SPA at `/_nua/admin`. The inline widget runs
	 *   in-page as usual.
	 * - `hosted` (inside the agent sandbox): a no-op for spawning/serving — the
	 *   sidecar is a managed sandbox service and the admin is the hosted platform's tab.
	 *   The plugin stays marker + CDN-inject only.
	 *
	 * Auto-detected from the environment when omitted (a sandbox env signal ⇒
	 * `hosted`; otherwise `local`). An explicit value always wins.
	 */
	mode?: CmsMode
	/**
	 * Proxy /_nua/cms requests to this target URL during dev.
	 * Example: 'http://localhost:8787'
	 */
	proxy?: string
	/**
	 * Media storage adapter for file uploads.
	 * Defaults to local filesystem (public/uploads) when no proxy is configured.
	 */
	media?: MediaStorageAdapter
	/**
	 * Directories containing components available in the MDX component picker.
	 * Only components within these directories (relative to project root) will appear.
	 * Example: ['src/components/mdx'] or ['src/components/mdx', 'src/components/blocks']
	 */
	mdxComponentDirs?: string[]
	/**
	 * Per-collection overrides for the CMS browser.
	 * Highest priority — overrides scanner defaults and frontmatter comment directives.
	 */
	collections?: CollectionOverrides
	/**
	 * Enable polling for file watching.
	 * Set to `true` on filesystems that don't support native events (e.g. network mounts).
	 * E2B sandboxes use ext4 with full inotify support, so polling is unnecessary.
	 * @default false
	 */
	usePolling?: boolean
	/**
	 * Maximum upload size in bytes. Applied to `/_nua/cms/media/upload` requests
	 * (enforced on the server and pre-checked on the client).
	 * @default 20 * 1024 * 1024 (20 MB)
	 */
	maxUploadSize?: number
}

const DEFAULT_MAX_UPLOAD_SIZE = 20 * 1024 * 1024

const VIRTUAL_CMS_PATH = '/@nuasite/cms-editor.js'

/**
 * Virtual module id of the local `/_nua/admin` SPA entry (cms-headless F7). The
 * HTML shell loads it as `<script type="module">`; the Vite plugin resolves it to
 * `src/admin/entry.tsx` so the dev server transforms it (TSX → JS, real React).
 */
const VIRTUAL_ADMIN_ENTRY = '/@nuasite/cms-admin-entry.js'

/**
 * Public CDN editor script. The hosting layer injects the same URL, so with the
 * prebuilt bundle dev-preview and hosted sites load the identical inline editor and
 * a CDN push updates both without touching the site.
 */
const DEFAULT_CDN_EDITOR_SRC = 'https://cdn.nuasite.com/script/latest/cms-editor.js'

/**
 * Tailwind's Vite plugin, for the editor styles when the editor is served from source (the monorepo, where
 * `dist/editor.js` is not built). `@tailwindcss/vite` is only a dev dependency, so an installed package,
 * which ships the bundle, never loads it.
 *
 * Imported here, at the top level. Astro evaluates the integration through a Vite module runner that it
 * closes once the config is loaded, so an import made in `astro:config:setup` fails with "Vite module runner
 * has been closed" (#116). A top-level await finishes while the config is still loading.
 */
const cmsRoot = packageRoot(import.meta.url)
const editorTailwind = existsSync(join(cmsRoot, 'dist/editor.js'))
	? undefined
	: (await import('@tailwindcss/vite').catch(() => undefined))?.default

export default function nuaCms(options: NuaCmsOptions = {}): AstroIntegration {
	const {
		// CMS editor options
		src,
		cmsConfig,
		proxy,
		media,
		mdxComponentDirs,
		usePolling = false,
		maxUploadSize = DEFAULT_MAX_UPLOAD_SIZE,
	} = options
	const markerConfig = resolveMarkerConfig(options)
	const { manifestFile, markComponents, componentDirs, contentDir } = markerConfig

	// Run mode (cms-headless F7): `local` serves a full-page collections admin at
	// /_nua/admin over an in-process sidecar; `hosted` (inside the agent sandbox)
	// is a no-op for that — the managed sandbox sidecar + the hosted platform's tab own it.
	// An explicit `options.mode` wins; otherwise auto-detect from the environment.
	const mode = resolveCmsMode(options.mode)
	const serveLocalAdmin = mode === 'local'

	// When no proxy, enable local CMS API with default media adapter
	const enableCmsApi = !proxy
	// Uploads go under the project's root, which is known once `astro:config:setup` has run.
	const defaultMedia = () => createLocalStorageAdapter({ dir: join(getProjectRoot(), 'public/uploads') })

	// Default apiBase to local dev server when no proxy; thread maxUploadSize through
	// to the editor so the client can pre-check before sending the upload.
	const resolvedCmsConfig = {
		...(cmsConfig ?? {}),
		...(enableCmsApi && !cmsConfig?.apiBase ? { apiBase: '/_nua/cms' } : {}),
		maxUploadSize,
		hostOrigins: cmsConfig?.hostOrigins ?? parseHostOriginsEnv(process.env.NUA_CMS_HOST_ORIGINS),
	}

	let componentDefinitions: Record<string, ComponentDefinition> = {}
	let isPublicStaticFile: ((urlPath: string) => boolean) | undefined
	// The dev server writes Astro's routes for the sidecar; `routeMapSite` is set once the config is known.
	let writesRouteMap = false
	let routeMapSite: RouteMapSite | undefined
	// Astro's root, which need not be the working directory (`astro build --root site`).
	let projectRoot: string | undefined

	const idCounter = { value: 0 }
	const manifestWriter = new ManifestWriter(manifestFile, componentDefinitions)

	return {
		name: '@nuasite/cms',
		hooks: {
			'astro:config:setup': async ({ config, updateConfig, command, injectScript, injectRoute, logger }) => {
				// CMS is only needed during dev — skip all setup during build
				if (command !== 'dev') return
				writesRouteMap = true
				// Lets `Sections` render what visitors do not see. `import.meta.env.DEV` says so under Vite only.
				Reflect.set(globalThis, '__NUASITE_EDITABLE__', true)

				// Inject dev-only component preview route (prerender:false → SSR with query param access)
				injectRoute({
					pattern: '/_nua/preview',
					entrypoint: join(cmsRoot, 'src/pages/component-preview.astro'),
					prerender: false,
				})

				// --- CMS Marker setup ---
				idCounter.value = 0
				manifestWriter.reset()
				resetErrorCollector()
				// The editor reads and writes sources at Astro's root, which need not be the working directory.
				setProjectRoot(fileURLToPath(config.root))

				await manifestWriter.loadAvailableColors()

				if (markComponents) {
					const registry = new ComponentRegistry(componentDirs)
					await registry.scan()
					componentDefinitions = registry.getComponents()
					manifestWriter.setComponentDefinitions(componentDefinitions)

					if (mdxComponentDirs) {
						const normalizedDirs = mdxComponentDirs.map(dir => dir.endsWith('/') ? dir : dir + '/')
						const mdxNames = Object.values(componentDefinitions)
							.filter(def => normalizedDirs.some(dir => def.file.startsWith(dir)))
							.map(def => def.name)
						manifestWriter.setMdxComponents(mdxNames)
					}

					const componentCount = Object.keys(componentDefinitions).length
					if (componentCount > 0) {
						logger.info(`Found ${componentCount} component definitions`)
					}
				}

				// With the per-collection overrides from astro config applied (highest priority)
				const collectionDefinitions = await scanCollections(contentDir, options.collections)

				manifestWriter.setCollectionDefinitions(collectionDefinitions)

				const collectionCount = Object.keys(collectionDefinitions).length
				if (collectionCount > 0) {
					logger.info(`Found ${collectionCount} content collection(s)`)
				}

				const pluginContext = {
					manifestWriter,
					componentDefinitions,
					config: markerConfig,
					idCounter,
					command,
				}

				const vitePlugins: any[] = [...(createVitePlugin(pluginContext) as any), inlineNuasitePackages({ keep: userExternals(config.vite) })]

				// Local-mode (cms-headless F7): resolve the /_nua/admin SPA entry virtual
				// module to src/admin/entry.tsx so Vite transforms it (TSX → JS, real
				// React) and HMR works. The HTML shell loads this id as a module script.
				if (serveLocalAdmin) {
					vitePlugins.push({
						name: 'nuasite-cms-admin-entry',
						resolveId(id: string) {
							if (id === VIRTUAL_ADMIN_ENTRY) {
								return join(cmsRoot, 'src/admin/entry.tsx')
							}
						},
					})
				}

				// Detect pre-built editor bundle (present when installed from npm)
				const editorBundlePath = join(cmsRoot, 'dist/editor.js')
				const hasPrebuiltBundle = existsSync(editorBundlePath)

				// Resolve which editor script dev-preview injects:
				// 1. explicit `src`; 2. `NUA_CMS_EDITOR_SRC` env; 3. the public CDN editor
				// when shipping a pre-built bundle (npm-installed site) — so dev-preview
				// loads the same CDN editor as hosting and a CDN push updates it without a
				// site rebuild; 4. the bundled source (monorepo only) for editor HMR.
				const envSrc = process.env.NUA_CMS_EDITOR_SRC
				const resolvedEditorSrc = src ?? envSrc ?? (hasPrebuiltBundle ? DEFAULT_CDN_EDITOR_SRC : VIRTUAL_CMS_PATH)

				// Local virtual-module serving is only needed when injecting the bundled
				// editor (the monorepo source path) — not for an external/CDN URL.
				const servesBundledEditor = resolvedEditorSrc === VIRTUAL_CMS_PATH

				// --- CMS Editor setup (dev only) ---
				if (command === 'dev') {
					const editorSrc = resolvedEditorSrc

					// The project's language, for ordering collection labels. Read from the config
					// source by the same function the sidecar's `/config` uses — rather than from the
					// resolved config at hand — so the in-page editor and every sidecar client are
					// given the same value, including when neither can read it: a `cmsConfig.locale`
					// the source does not give for this page is dropped here (`undefined` does not
					// serialize), not passed through — with a warning, since the option was set and
					// did nothing.
					const { locale, editing } = await parseProjectCmsConfig(createNodeFs(getProjectRoot()))
					// Read from the source like the locale, so the sidecar and the page agree on it.
					manifestWriter.setEditingMode(editing ?? 'auto')
					if (cmsConfig?.editing !== undefined && cmsConfig.editing !== (editing ?? 'auto')) {
						logger.warn(
							`cmsConfig.editing "${cmsConfig.editing}" is not what the Astro config source gives (${editing ? `"${editing}"` : 'nothing'}),`
								+ ` so "${editing ?? 'auto'}" is used. Write it as one of 'auto', 'mixed' or 'explicit' where the CMS options are passed.`,
						)
					}
					if (cmsConfig?.locale !== undefined && cmsConfig.locale !== locale) {
						// Three different reasons end up here, and the log line cannot tell which: the value
						// is not a literal in the source; it is, on a CMS instance that is not the one a
						// page ends up with; or it is, and the options reach the integration by a route the
						// source reader cannot follow. Naming only the first sends the others looking for a
						// fix they have already made.
						logger.warn(
							`cmsConfig.locale "${cmsConfig.locale}" differs from what the Astro config source gives`
								+ ` (${locale ? `"${locale}"` : 'nothing'}), so ${locale ? `"${locale}"` : 'no locale'} is used.`
								+ ` Either it is not a string literal there; or another CMS instance in the config is the one in effect`
								+ ` (nua runs its own CMS, which takes over from a nuaCms() listed next to it);`
								+ ` or the CMS options are not written where the integration is called in the config`
								+ ` (they come from a helper, an import, a spread, a conditional or nested \`integrations\` entry, or mergeConfig).`,
						)
					}
					const configScript = `window.NuaCmsConfig = ${JSON.stringify({ ...resolvedCmsConfig, locale, editing: editing ?? 'auto' })};`

					injectScript(
						'page',
						`
						if (window.location.pathname.startsWith('/_nua/')) {
							// Skip CMS editor on internal preview pages
						} else {
							${configScript}
							if (!document.querySelector('script[data-nuasite-cms]')) {
								const s = document.createElement('script');
								s.type = 'module';
								s.src = ${JSON.stringify(editorSrc)};
								s.dataset.nuasiteCms = '';
								document.head.appendChild(s);
							}
							// Vite's reload announces itself like a host's (\`reloadClientScript\`), so the editor can show
							// the change in place. Vite cannot be told to leave a reload out, but it leaves out one for the
							// .html of another page.
							import.meta.hot?.on('vite:beforeFullReload', (payload) => {
								const event = new CustomEvent('nua:external-change', { cancelable: true, detail: {} });
								if (!window.dispatchEvent(event)) payload.path = '/_nua/shown-in-place.html';
							});
						}
					`,
					)

					if (servesBundledEditor) {
						// Monorepo dev (no pre-built bundle): serve the editor source files
						// directly so Vite transforms TSX, resolves imports, and HMR works.
						vitePlugins.push({
							name: 'nuasite-cms-editor',
							resolveId(id: string) {
								if (id === VIRTUAL_CMS_PATH) {
									return join(cmsRoot, 'src/editor/index.tsx')
								}
							},
						})

						// Prepend @jsxImportSource pragma for editor .tsx files
						// so Vite's Oxc uses Preact's h function
						vitePlugins.push({
							name: 'nuasite-cms-preact-jsx',
							transform(code: string, id: string) {
								if (id.includes('/src/editor/') && id.endsWith('.tsx') && !code.includes('@jsxImportSource')) {
									return `/** @jsxImportSource preact */\n${code}`
								}
							},
						})

						// Add Tailwind CSS Vite plugin for editor styles
						if (editorTailwind) vitePlugins.push(editorTailwind())
					}
				}

				// Proxy API requests to the backend
				const proxyConfig: Record<string, any> = {}
				if (proxy) {
					proxyConfig['/_nua'] = {
						target: proxy,
						changeOrigin: true,
					}
				}

				// Only add react->preact aliases when serving the editor source files
				// (monorepo dev) — an external/CDN editor URL needs no module rewriting.
				const needsAliases = servesBundledEditor

				// Marks where rendered markdown starts, so the HTML processor can find the entry's wrapper.
				if (!addMarkdownPlugins(config, { rehypePlugins: [rehypeCmsMarker] })) {
					logger.warn(
						`The "${config.markdown.processor.name}" markdown processor does not run rehype plugins, so markdown content is not marked`
							+ ` for editing. Set \`markdown.processor: unified()\` from @astrojs/markdown-remark (@nuasite/nua does this by default).`,
					)
				}

				updateConfig({
					vite: {
						plugins: vitePlugins,
						resolve: needsAliases
							? {
								alias: {
									'react': 'preact/compat',
									'react-dom': 'preact/compat',
									'react/jsx-runtime': 'preact/jsx-runtime',
								},
							}
							: undefined,
						server: {
							proxy: proxyConfig,
							...(usePolling ? { watch: { usePolling: true } } : {}),
						},
					},
				})
			},

			'astro:config:done': ({ config }) => {
				projectRoot = fileURLToPath(config.root)
				isPublicStaticFile = createPublicStaticFileChecker(fileURLToPath(config.publicDir))
				routeMapSite = { root: fileURLToPath(config.root), base: config.base, trailingSlash: config.trailingSlash }
			},

			// Astro's resolved routes give the sidecar the routes a source scan cannot see (injected
			// ones) and how the site serves them (config `base`, trailing slash). Runs again on route changes.
			'astro:routes:resolved': async ({ routes, logger }) => {
				if (!writesRouteMap || !routeMapSite) return
				try {
					await writeRouteMap(routes, routeMapSite)
				} catch (error) {
					logger.warn(`CMS route map not written: ${error instanceof Error ? error.message : String(error)}`)
				}
			},

			'astro:server:setup': ({ server, logger }) => {
				const mediaAdapter = media ?? (enableCmsApi ? defaultMedia() : undefined)
				createDevMiddleware(
					server,
					markerConfig,
					manifestWriter,
					componentDefinitions,
					idCounter,
					{ enableCmsApi, mediaAdapter, isPublicStaticFile, maxUploadSize, collectionOverrides: options.collections },
				)
				logger.info('CMS dev middleware initialized')
				if (enableCmsApi) {
					logger.info('CMS API enabled at /_nua/cms/')
				}

				// Local-mode full-page collections admin (cms-headless F7). Registered
				// only in `local` mode — in `hosted` (sandbox) this is a strict no-op:
				// the managed sandbox sidecar (F2) + the hosted platform's tab (F3) own it.
				// The in-process sidecar + SPA are built lazily on the first /_nua/admin
				// hit, so dev startup stays fast. Media defaults to local public/uploads.
				if (serveLocalAdmin) {
					createLocalAdminMiddleware(server, {
						contentDir,
						componentDirs,
						collectionOverrides: options.collections,
						mediaAdapter: media ?? defaultMedia(),
						maxUploadSize,
						entryModuleId: VIRTUAL_ADMIN_ENTRY,
					})
					logger.info(`CMS collections admin available at ${ADMIN_ROUTE}`)
				}
			},

			'astro:build:done': async ({ dir, logger }) => {
				if (projectRoot === undefined) throw new Error('@nuasite/cms: astro:build:done ran before astro:config:done')
				await mergeCmsRedirectsInto(dir, projectRoot, logger)
			},
		},
	}
}

export {
	createContemberStorageAdapter as contemberMedia,
	createLocalStorageAdapter as localMedia,
	createS3StorageAdapter as s3Media,
} from '@nuasite/cms-core'
export {
	type CollectionLayout,
	type CollectionLayoutSection,
	type Color,
	type Date,
	type DateHints,
	type DateTime,
	defineCmsCollection,
	defineCmsSingleton,
	editable,
	type Email,
	FIELD_TYPES,
	type FieldEntry,
	type FieldRef,
	fieldsOf,
	type FieldsOfOptions,
	type FieldTree,
	type FileHints,
	type Image,
	type ImageHints,
	isFieldType,
	isListRef,
	itemAddress,
	type LayoutHints,
	type ListRef,
	type LocalizedData,
	n,
	type NumberHints,
	parseFieldAddress,
	type PathnameSegment,
	type PathnameSpec,
	type PropRef,
	type PropRefs,
	propsOf,
	type Reference,
	type SectionOptions,
	type SectionProps,
	type SectionType,
	type Textarea,
	type TextareaHints,
	type TextHints,
	type Time,
	type Url,
	type VideoHints,
} from './fields.ts'
export type { MediaFolderItem, MediaItem, MediaListOptions, MediaListResult, MediaStorageAdapter, MediaTypeFilter } from './media/types.ts'
export { type CmsMode, detectHostedFromEnv, resolveCmsMode } from './mode.ts'
export { READ_ONLY_REQUEST_HEADER } from './read-only-request.ts'

export { scanCollections } from '@nuasite/cms-core'
export { createPublicStaticFileChecker } from '@nuasite/cms-core'
export { collectionPagesByPathname } from './collection-pages.ts'
export { getProjectRoot, resetProjectRoot, setProjectRoot } from './config.ts'
export { rehypeCmsMarker } from './markdown/rehype.ts'
export { type FieldMigration, migrateAstroImages, type MigrationOptions, type MigrationResult } from './migrate-astro-image.ts'
export { type ProjectAtRoot, projectAtRoot, runAtProjectRoot } from './project/at-root.ts'
export {
	astroRedirectLines,
	mergeCmsRedirectsInto,
	mergeConfigRedirectsInto,
	mergeRedirectsInto,
	type MergeRedirectsIntoOptions,
	type RedirectsLogger,
} from './redirects.ts'
export { inlineNuasitePackages, userExternals } from './vite-plugin-inline-nuasite.ts'
/**
 * Scan the content collections of the current project (its root, or the one entered with
 * {@link runAtProjectRoot}). Unlike cms-core's `scanCollections`, it takes no filesystem and shares the
 * project's content-config parse cache; it applies no Astro-config `collections` overrides, which only
 * change labels. Hand the result to {@link findCollectionSource} or {@link collectionPagesByPathname}
 * when resolving many pages in a row: without it, every call scans every collection again.
 */
export { scanCollections as scanProjectCollections } from './scan-cache.ts'
export type { CollectionInfo, MarkdownContent, SourceLocation, VariableReference } from './source-finder/index.ts'
export { findCollectionSource, parseMarkdownContent } from './source-finder/index.ts'
export type {
	Attribute,
	AvailableColors,
	AvailableTextStyles,
	CanonicalUrl,
	CmsCapability,
	CmsCheckSlugMessage,
	CmsCreatePageMessage,
	CmsDeletePageMessage,
	CmsDeselectElementMessage,
	CmsDuplicatePageMessage,
	CmsEditorState,
	CmsElementDeselectedMessage,
	CmsElementSelectedMessage,
	CmsFeatures,
	CmsGetLayoutsMessage,
	CmsHelloMessage,
	CmsHostFormErrorCode,
	CmsInboundMessage,
	CmsLayoutsMessage,
	CmsManifest,
	CmsMarkerOptions,
	CmsNextChangeMessage,
	CmsOpenDialogMessage,
	CmsOpenEntryMessage,
	CmsOpenRedirectsMessage,
	CmsPageNavigatedMessage,
	CmsPageResultMessage,
	CmsPostMessage,
	CmsReadyData,
	CmsReadyMessage,
	CmsSaveResultMessage,
	CmsSelectedElement,
	CmsSeoResultMessage,
	CmsSetEditingMessage,
	CmsSetFeaturesMessage,
	CmsSetHighlightsMessage,
	CmsSetSelectModeMessage,
	CmsSetSeoMessage,
	CmsSetThemeMessage,
	CmsSlugCheckedMessage,
	CmsStateChangedMessage,
	CollectionDefinition,
	CollectionEntry,
	ComponentDefinition,
	ComponentInstance,
	ComponentProp,
	ContentConstraints,
	FieldDefinition,
	FieldHints,
	FieldType,
	ImageMetadata,
	JsonLdEntry,
	ManifestEntry,
	ManifestMetadata,
	OpenGraphData,
	PageEntry,
	PageSeoData,
	SeoKeywords,
	SeoMetaTag,
	SeoOptions,
	SeoSourceInfo,
	SeoTitle,
	TailwindColor,
	TextStyleValue,
	TwitterCardData,
} from './types.ts'
