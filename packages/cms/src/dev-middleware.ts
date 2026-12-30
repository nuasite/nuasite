import { createCmsCore, createNodeFs, resolveByteRange } from '@nuasite/cms-core'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { CollectionOverrides } from './collection-overrides.ts'
import { getProjectRoot } from './config.ts'
import { EditorService } from './editor-service.ts'
import { handleCmsApiRoute } from './handlers/api-routes.ts'
import { handleCors, sendError } from './handlers/request-utils.ts'
import type { ManifestWriter } from './manifest-writer.ts'
import type { MediaStorageAdapter } from './media/types.ts'
import { currentProjectContext } from './project/context.ts'
import { READ_ONLY_REQUEST_HEADER } from './read-only-request.ts'
import type { CmsMarkerOptions, ComponentDefinition } from './types.ts'
import { normalizePagePath } from './utils.ts'

/** Minimal ViteDevServer interface to avoid version conflicts between Astro's bundled Vite and root Vite */
/** The site's own error page, also of a locale: Astro answers it with status 500 when it is opened to be edited, too. */
const OWN_ERROR_PAGE = /^(?:\/[\w-]+)?\/500$/

interface ViteDevServerLike {
	middlewares: {
		use: (middleware: (req: IncomingMessage, res: ServerResponse, next: () => void) => void) => void
	}
	transformIndexHtml: (url: string, html: string) => Promise<string>
	/** Vite's resolved config; a non-Vite host (pletivo) has no `server.fs`. */
	config?: { server?: { fs?: { allow?: readonly string[] } } }
	watcher?: {
		on: (event: string, listener: (...args: any[]) => void) => any
		removeListener: (event: string, listener: (...args: any[]) => void) => any
		emit: (event: string, ...args: any[]) => boolean
	}
}

export interface DevMiddlewareOptions {
	enableCmsApi?: boolean
	mediaAdapter?: MediaStorageAdapter
	/**
	 * Predicate that returns true for request URLs which should bypass CMS rewriting
	 * (typically vendor HTML under Astro's publicDir whose inline scripts can be
	 * corrupted by injected markers).
	 */
	isPublicStaticFile?: (urlPath: string) => boolean
	/** Maximum upload size in bytes for /_nua/cms/media/upload. */
	maxUploadSize: number
	/** Astro-config `collections` overrides, re-applied to the rescan an entry create or delete triggers. */
	collectionOverrides?: CollectionOverrides
}

/** What a rendered page loads from outside the root: Astro dev serves an imported image's `.src` from `/@fs/`. */
const IMAGE_FILE = /\.(avif|webp|png|jpe?g|gif|svg|ico)$/i

function isReadOnlyRequest(req: IncomingMessage): boolean {
	return req.headers[READ_ONLY_REQUEST_HEADER] !== undefined
}

function isUnder(file: string, directory: string): boolean {
	return file === directory || file.startsWith(directory.endsWith('/') ? directory : `${directory}/`)
}

/**
 * Whether a request may ask Vite for a file outside the root, read the way Vite's transform and `/@fs/` middlewares
 * read it: a leading `//` collapsed, `decodeURI`, a `/@id/` prefix dropped. Vite serves such a file at `/@fs/<path>`,
 * and at the bare absolute path, which it also completes with an extension, an index file or a package's `main`.
 * So every absolute path under a directory Vite may serve (`server.fs.allow`) but not under the root counts.
 * Best effort, not a file access boundary: symlinks, aliases and bare specifiers get past it (README, "Read-only requests").
 */
function isOutsideRootRead(req: IncomingMessage, root: string, allowed: readonly string[]): boolean {
	const url = req.url || '/'
	let file: string
	try {
		// Vite resolves a dot segment it gets raw against the root, so `/src/../../x` leaves it; a page never asks for one.
		if (/(^|\/)\.\.?(\/|$)/.test(decodeURI(url.split('?')[0] ?? ''))) return true
		file = decodeURI(new URL(url.replace(/^\/{2,}/, '/'), 'http://localhost').pathname)
	} catch {
		return true
	}
	if (file.startsWith('/@id/')) file = file.slice('/@id/'.length)
	if (IMAGE_FILE.test(file)) return false
	if (file.startsWith('/@fs/')) return true
	return !isUnder(file, root) && allowed.some(directory => isUnder(file, directory))
}

export function createDevMiddleware(
	server: ViteDevServerLike,
	config: Required<CmsMarkerOptions>,
	manifestWriter: ManifestWriter,
	componentDefinitions: Record<string, ComponentDefinition>,
	idCounter: { value: number },
	options: DevMiddlewareOptions,
) {
	const isPublicStaticFile = options.isPublicStaticFile ?? (() => false)
	const editor = new EditorService({ context: currentProjectContext(), config, manifestWriter, componentDefinitions })

	// First, ahead of Vite's own middlewares, which serve files outside the root.
	const root = getProjectRoot()
	const allowed = server.config?.server?.fs?.allow ?? []
	server.middlewares.use((req, res, next) => {
		if (isReadOnlyRequest(req) && isOutsideRootRead(req, root, allowed)) {
			res.statusCode = 403
			res.setHeader('Content-Type', 'text/plain; charset=utf-8')
			res.end('This preview is read only.')
			return
		}
		next()
	})

	// Serve uploaded media files directly from disk.
	// Vite's public dir middleware caches file listings, so newly uploaded files
	// may not be available immediately. This middleware bypasses that cache.
	if (options.mediaAdapter?.staticFiles) {
		const { urlPrefix, dir } = options.mediaAdapter.staticFiles
		const prefix = urlPrefix.endsWith('/') ? urlPrefix : `${urlPrefix}/`

		server.middlewares.use((req, res, next) => {
			const pathname = (req.url || '').split('?')[0] || ''
			if (!pathname.startsWith(prefix)) {
				next()
				return
			}

			const filename = path.basename(pathname)
			if (!filename || filename.includes('..')) {
				next()
				return
			}

			const filePath = path.join(dir, filename)
			fs.readFile(filePath)
				.then((data) => {
					const ext = path.extname(filename).toLowerCase()
					res.setHeader('Content-Type', mediaMimeFromExt(ext))
					res.setHeader('Cache-Control', 'no-store')
					res.setHeader('Accept-Ranges', 'bytes')
					// A <video> preview seeks through Range requests; Safari plays nothing without them.
					const range = resolveByteRange(req.headers.range ?? null, data.byteLength)
					if (range === 'unsatisfiable') {
						res.statusCode = 416
						res.setHeader('Content-Range', `bytes */${data.byteLength}`)
						res.end()
						return
					}
					if (range !== null) {
						res.statusCode = 206
						res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${data.byteLength}`)
						res.end(data.subarray(range.start, range.end + 1))
						return
					}
					res.end(data)
				})
				.catch(() => next())
		})
	}

	// CMS API endpoints (local dev server backend)
	if (options.enableCmsApi) {
		// One cms-core instance per project root. Structural routes (entry/page/redirect
		// CRUD, media) delegate to this brain over a node:fs adapter; the media adapter
		// and component dirs mirror the selection @nuasite/cms makes for the dev server.
		const projectRoot = getProjectRoot()
		const cmsFs = createNodeFs(projectRoot)
		const core = createCmsCore(cmsFs, {
			contentDir: config.contentDir,
			media: options.mediaAdapter,
			componentDirs: config.componentDirs,
		})

		server.middlewares.use((req, res, next) => {
			const url = req.url || ''
			if (!url.startsWith('/_nua/cms/')) {
				next()
				return
			}

			if (handleCors(req, res)) return

			const route = url.replace('/_nua/cms/', '').split('?')[0]!

			handleCmsApiRoute({
				req,
				res,
				route,
				manifestWriter,
				core,
				fs: cmsFs,
				projectRoot,
				contentDir: config.contentDir,
				mediaAdapter: options.mediaAdapter,
				maxUploadSize: options.maxUploadSize,
				collectionOverrides: options.collectionOverrides,
			})
				.catch((error) => {
					console.error('[@nuasite/cms] API error:', error)
					sendError(res, 'Internal server error', 500)
				})
		})
	}

	// Serve global CMS manifest (component definitions, available colors, collection definitions, and settings)
	server.middlewares.use(async (req, res, next) => {
		const pathname = (req.url || '').split('?')[0]
		if (pathname === '/cms-manifest.json' && !isReadOnlyRequest(req)) {
			res.setHeader('Content-Type', 'application/json')
			res.setHeader('Access-Control-Allow-Origin', '*')
			res.setHeader('Cache-Control', 'no-store')
			res.end(JSON.stringify(await editor.globalManifest(), null, 2))
			return
		}
		next()
	})

	// Serve per-page manifest endpoints (e.g., /about.json for /about page)
	server.middlewares.use(async (req, res, next) => {
		// A read-only request gets the site's own `.json` file, never a page manifest.
		if (isReadOnlyRequest(req)) {
			next()
			return
		}
		const url = new URL(req.url || '/', 'http://localhost')

		// Match /*.json pattern (but not files that actually exist)
		const match = url.pathname.match(/^\/(.*)\.json$/)
		if (match) {
			// /about.json -> /about, /index.json -> /, /blog/post.json -> /blog/post
			const pagePath = match[1] === 'index' ? '/' : '/' + match[1]
			const manifest = await editor.pageManifest(pagePath, { locateEntry: url.searchParams.get('locate') ?? undefined })
			if (manifest) {
				res.setHeader('Content-Type', 'application/json')
				res.setHeader('Access-Control-Allow-Origin', '*')
				res.setHeader('Cache-Control', 'no-store')
				res.end(JSON.stringify(manifest, null, 2))
				return
			}
		}
		next()
	})

	// Transform HTML responses — only buffer when Content-Type is text/html
	server.middlewares.use((req, res, next) => {
		const requestUrl = req.url || 'unknown'

		// Vendor HTML under publicDir is passed through untouched — the CMS rewriter
		// can corrupt files with inline-script patterns it doesn't expect.
		if (isPublicStaticFile(requestUrl)) {
			next()
			return
		}

		// The site renders the page from here on.
		const render = editor.startRender()
		const originalWrite = res.write
		const originalEnd = res.end
		let chunks: Buffer[] | null = null
		let isHtml: boolean | null = null

		const checkIfHtml = (): boolean => {
			if (isHtml !== null) return isHtml
			const contentType = res.getHeader('content-type')
			isHtml = !!(contentType && typeof contentType === 'string' && contentType.includes('text/html'))
			if (isHtml) {
				chunks = []
			}
			return isHtml
		}

		// Intercept response chunks — only buffer for HTML
		res.write = ((chunk: any, encodingOrCb?: any, cb?: any) => {
			if (!checkIfHtml()) {
				// Not HTML — pass through immediately, preserving backpressure
				return originalWrite.call(res, chunk, encodingOrCb, cb)
			}
			if (chunk) {
				chunks!.push(
					typeof chunk === 'string' ? Buffer.from(chunk, typeof encodingOrCb === 'string' ? encodingOrCb as BufferEncoding : 'utf-8') : Buffer.from(chunk),
				)
			}
			if (typeof encodingOrCb === 'function') encodingOrCb()
			else if (typeof cb === 'function') cb()
			return true
		}) as any

		res.end = ((chunk: any, ...args: any[]) => {
			if (!checkIfHtml()) {
				// Not HTML — pass through
				res.write = originalWrite
				res.end = originalEnd
				return res.end(chunk, ...args)
			}

			// Skip CMS processing for internal preview pages
			if (requestUrl.startsWith('/_nua/preview')) {
				res.write = originalWrite
				res.end = originalEnd
				return (res.end as any)(chunk, ...args)
			}

			if (chunk) {
				chunks!.push(Buffer.from(chunk))
			}

			const pagePath = normalizePagePath(requestUrl)
			// A failed render is no render of the page: its manifest would leave the page without anything to edit.
			if (res.statusCode >= 500 && !OWN_ERROR_PAGE.test(pagePath)) {
				res.write = originalWrite
				res.end = originalEnd
				return (res.end as any)(Buffer.concat(chunks!), ...args)
			}

			const html = Buffer.concat(chunks!).toString('utf8')

			// Mark the HTML and send it; source resolution continues after the response.
			editor.processPage(pagePath, html, render)
				.then((transformed) => {
					res.write = originalWrite
					res.end = originalEnd
					if (!res.headersSent) {
						res.removeHeader('content-length')
					}
					res.end(transformed, ...args)
				})
				.catch((error) => {
					console.error('[cms] Error transforming HTML:', error)

					res.write = originalWrite
					res.end = originalEnd

					if (chunks!.length > 0) {
						return res.end(Buffer.concat(chunks!), ...args)
					}
					return res.end(...args)
				})
			return
		}) as any

		next()
	})
}

function mediaMimeFromExt(ext: string): string {
	const map: Record<string, string> = {
		'.jpg': 'image/jpeg',
		'.jpeg': 'image/jpeg',
		'.png': 'image/png',
		'.gif': 'image/gif',
		'.webp': 'image/webp',
		'.avif': 'image/avif',
		'.ico': 'image/x-icon',
		'.mp4': 'video/mp4',
		'.webm': 'video/webm',
		'.pdf': 'application/pdf',
	}
	return map[ext] ?? 'application/octet-stream'
}
