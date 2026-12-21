/**
 * Where the `cms-sidecar` and `cms-studio` CLIs listen. The `/cms/v1` API has no
 * authentication and writes the project's files, so by default it answers this
 * machine only. A host that reaches it from elsewhere (a container runtime, a
 * proxy in front of it) passes `--host 0.0.0.0` and puts its own access control
 * in front.
 */
export const DEFAULT_HOST = '127.0.0.1'

/** Read `--<name> <value>` (or `--<name>=<value>`) from argv. */
export function readFlag(args: string[], name: string): string | undefined {
	const eq = `--${name}=`
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!
		if (arg === `--${name}`) return args[i + 1]
		if (arg.startsWith(eq)) return arg.slice(eq.length)
	}
	return undefined
}

/**
 * `--host <address>`, or `DEFAULT_HOST` without it. A `--host` with no address is an error, never a quiet fallback.
 * An IPv6 address may be written in URL brackets (`[::1]`); they are dropped, as `Bun.serve` takes the bare address.
 */
export function readHost(args: string[]): string {
	if (!args.some(arg => arg === '--host' || arg.startsWith('--host='))) return DEFAULT_HOST
	const raw = readFlag(args, 'host')
	const host = raw?.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw
	if (!host || host.startsWith('-')) {
		throw new Error('--host requires an address, e.g. --host 0.0.0.0')
	}
	return host
}

/** `host:port` for a log line or a URL, an IPv6 address in brackets. */
export function formatHostPort(host: string, port: number): string {
	return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}
