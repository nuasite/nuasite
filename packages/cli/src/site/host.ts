import { usageError } from './errors.ts'

export const DEFAULT_HOST = 'https://app.nuasite.com'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * The origin of a Nua Site host as somebody typed it. The sign-in goes there with every request, so it has to be https; only
 * this computer may do without. The value is never repeated in the message: it may hold a password.
 */
export function parseHost(value: string): string {
	const text = value.trim()
	const url = URL.canParse(text) && text.includes('://') ? new URL(text) : URL.canParse(`https://${text}`) ? new URL(`https://${text}`) : null
	if (url === null || url.hostname === '') throw usageError('The host is not an address.', `Write it like ${DEFAULT_HOST}.`)
	if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
		throw usageError('The host is an address without a name, a password, a path or a query.', `Write it like ${DEFAULT_HOST}.`)
	}
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.has(url.hostname))) {
		throw usageError('The host has to start with https://. Only an address of this computer may use http://.')
	}
	return url.origin
}

/** The host the person chose: `--host`, then `NUA_HOST`. Null when they chose none; an empty `--host` is a mistake, not a choice. */
export function chosenHost(flag: string | undefined, env: NodeJS.ProcessEnv): string | null {
	if (flag !== undefined) return parseHost(flag)
	return env.NUA_HOST ? parseHost(env.NUA_HOST) : null
}

/** `--host …` for a command somebody is told to run, or nothing for the usual host. */
export function hostFlag(host: string): string {
	return host === DEFAULT_HOST ? '' : ` --host ${host}`
}
