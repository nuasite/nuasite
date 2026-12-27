/** What a command ends with, so that a script or an agent can tell what to do without reading the sentence. */
export const EXIT = {
	ok: 0,
	/** Nua Site refused it, or something is wrong with the folder. Repeating the command changes nothing. */
	failed: 1,
	usage: 2,
	signIn: 3,
	/** The site holds other versions of some files. Somebody has to decide which stay. */
	conflict: 4,
	/** Needs `--yes`, because there is no terminal to ask in. */
	confirm: 5,
	/** Nua Site cannot be reached or is busy. The same command may work later. */
	unavailable: 6,
} as const

export type ExitCode = (typeof EXIT)[keyof typeof EXIT]

export interface SiteErrorOptions {
	code: string
	exit: ExitCode
	message: string
	/** What to do about it, as a sentence or a command. */
	next?: string
	/** More for `--json`: paths, reasons, choices. */
	details?: Record<string, unknown>
}

/** A failure the person or the agent running the command is told about. Anything else thrown is a bug. */
export class SiteError extends Error {
	readonly code: string
	readonly exit: ExitCode
	readonly next: string | undefined
	readonly details: Record<string, unknown>

	constructor({ code, exit, message, next, details = {} }: SiteErrorOptions) {
		super(message)
		this.name = 'SiteError'
		this.code = code
		this.exit = exit
		this.next = next
		this.details = details
	}
}

export function usageError(message: string, next?: string): SiteError {
	return new SiteError({ code: 'usage', exit: EXIT.usage, message, next })
}
