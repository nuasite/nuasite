#!/usr/bin/env bun
import { createCmsCore, createNodeFs } from '@nuasite/cms-core'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { formatHostPort, readFlag, readHost } from './listen.ts'
import { mediaFromEnv } from './media-from-env.ts'
import { guardRequests, readAllowedHosts, readAllowedOrigins } from './request-guard.ts'
import { createServer } from './server.ts'

interface ServeArgs {
	port: number
	host: string
	allowedOrigins: string[]
	allowedHosts: string[]
	root: string
	contentDir?: string
}

/**
 * Resolve the installed `@nuasite/cms-core` version for the capabilities/health
 * payload: locate cms-core's entry module, walk up to its `package.json`, read
 * `version`. Avoids a deep `package.json` import. Falls back to '0.0.0'.
 */
function resolveCoreVersion(): string {
	try {
		const require = createRequire(import.meta.url)
		let dir = path.dirname(require.resolve('@nuasite/cms-core'))
		for (;;) {
			const pkgPath = path.join(dir, 'package.json')
			if (fs.existsSync(pkgPath)) {
				const parsed: unknown = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
				if (
					parsed && typeof parsed === 'object' && 'name' in parsed && parsed.name === '@nuasite/cms-core' && 'version' in parsed
					&& typeof parsed.version === 'string'
				) {
					return parsed.version
				}
			}
			const parent = path.dirname(dir)
			if (parent === dir) break
			dir = parent
		}
	} catch {
		// fall through
	}
	return '0.0.0'
}

/** Flags it does not know are ignored, so a runtime can pass a newer flag (`--host`) to an older release. */
function parseServeArgs(args: string[]): ServeArgs {
	const rawPort = readFlag(args, 'port')
	const port = rawPort !== undefined ? Number.parseInt(rawPort, 10) : Number.NaN
	if (!Number.isInteger(port) || port < 0 || port > 65535) {
		throw new Error('serve requires a valid --port <0-65535>')
	}
	const rawRoot = readFlag(args, 'root')
	const root = path.resolve(rawRoot ?? process.cwd())
	const contentDir = readFlag(args, 'content-dir')
	const allowedOrigins = readAllowedOrigins(readFlag(args, 'allowed-origins'), process.env.CMS_ALLOWED_ORIGINS)
	const allowedHosts = readAllowedHosts(readFlag(args, 'allowed-hosts'), process.env.CMS_ALLOWED_HOSTS)
	return { port, host: readHost(args), allowedOrigins, allowedHosts, root, contentDir }
}

function printUsage(): void {
	console.log(
		'Usage: cms-sidecar serve --port <port> [--host <address>] [--allowed-hosts <a,b>] [--allowed-origins <a,b>] [--root <dir>] [--content-dir <dir>]',
	)
	console.log('')
	console.log('Runs a thin HTTP server exposing @nuasite/cms-core over /cms/v1.')
	console.log('Listens on 127.0.0.1 unless --host says otherwise: the API has no authentication.')
	console.log('On loopback it answers only localhost, 127.0.0.1, [::1] or a host named in')
	console.log('--allowed-hosts / CMS_ALLOWED_HOSTS. A browser page may write only from the')
	console.log("server's own origin or one named in --allowed-origins / CMS_ALLOWED_ORIGINS.")
	console.log('Media adapter is selected by CMS_MEDIA_ADAPTER (contember|s3|local|none).')
}

function serve(args: string[]): void {
	const { port, host, allowedOrigins, allowedHosts, root, contentDir } = parseServeArgs(args)
	const fs = createNodeFs(root)
	const media = mediaFromEnv()
	const core = createCmsCore(fs, { contentDir, media: media.adapter })
	const coreVersion = resolveCoreVersion()
	const server = createServer({ core, fs, root, coreVersion, contentDir })

	const bunServer = Bun.serve({ port, hostname: host, fetch: guardRequests(server.fetch, { host, allowedOrigins, allowedHosts }) })
	// Ready line — the contract with the F2 service runtime (`readyPattern`).
	// Must match /cms-sidecar listening on .*:\d+/.
	console.log(`cms-sidecar listening on ${formatHostPort(host, Number(bunServer.port))}`)
}

const [, , command, ...args] = process.argv

switch (command) {
	case 'serve':
		serve(args)
		break
	case 'help':
	case '--help':
	case '-h':
	case undefined:
		printUsage()
		break
	default:
		console.error(`Unknown command: ${command}`)
		printUsage()
		process.exit(1)
}
