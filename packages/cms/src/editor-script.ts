import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'

/** Where the site's own dev server has the editor, below the site's `base`. */
export const EDITOR_SCRIPT_PATH = '/@nuasite/cms-editor.js'

/** The editor built into this package. */
export interface EditorBundle {
	body: Buffer
	etag: string
}

/** Who answers the editor script's address: a host named by the options or the environment, or this dev server. */
export type EditorScript =
	| { from: 'elsewhere'; url: string }
	/** The built editor of the installed package, sent as it is. */
	| { from: 'bundle'; url: string }
	/** The editor's source, transformed by Vite: the monorepo, before the editor is built. */
	| { from: 'source'; url: string }

const bundles = new Map<string, EditorBundle>()

/** The path of the built editor in a package at `cmsRoot`. */
export function editorBundlePath(cmsRoot: string): string {
	return join(cmsRoot, 'dist/editor.js')
}

/**
 * The built editor of the package at `cmsRoot`, or undefined when it is not built.
 * Read once per process: an upgrade that replaces the file under a running dev server must not pair
 * the new editor with the server code already loaded.
 */
export function loadEditorBundle(cmsRoot: string): EditorBundle | undefined {
	const file = editorBundlePath(cmsRoot)
	const loaded = bundles.get(file)
	if (loaded) return loaded
	if (!existsSync(file)) return undefined
	const body = readFileSync(file)
	const bundle = { body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 32)}"` }
	bundles.set(file, bundle)
	return bundle
}

/**
 * Which editor script a dev page loads: `src`, then `NUA_CMS_EDITOR_SRC`, then the package's own.
 * The own address has no origin, so it works behind a proxy and on any host name.
 */
export function resolveEditorScript(options: { src?: string; envSrc?: string; base?: string; hasBundle: boolean }): EditorScript {
	const named = options.src ?? options.envSrc
	if (named !== undefined && named !== EDITOR_SCRIPT_PATH) return { from: 'elsewhere', url: named }
	if (!options.hasBundle) return { from: 'source', url: EDITOR_SCRIPT_PATH }
	const base = new URL(options.base || '/', 'http://localhost').pathname.replace(/\/+$/, '')
	return { from: 'bundle', url: `${base}${EDITOR_SCRIPT_PATH}` }
}

/**
 * Answers the editor script's address with the built editor. Astro strips the `base` before integrations see
 * a request and pletivo does not, so both forms are taken.
 */
export function editorBundleMiddleware(url: string, bundle: EditorBundle) {
	return (req: IncomingMessage, res: ServerResponse, next: () => void): void => {
		const pathname = (req.url || '').split('?')[0]
		if (pathname !== url && pathname !== EDITOR_SCRIPT_PATH) {
			next()
			return
		}
		// The address stays the same across upgrades, so the browser asks every time and is told when it has this one.
		res.setHeader('Cache-Control', 'no-cache')
		res.setHeader('ETag', bundle.etag)
		// Part of the header: a proxy that compresses the answer marks the tag as weak (`W/"…"`).
		if (req.headers['if-none-match']?.includes(bundle.etag)) {
			res.statusCode = 304
			res.end()
			return
		}
		res.setHeader('Content-Type', 'text/javascript; charset=utf-8')
		res.end(bundle.body)
	}
}
