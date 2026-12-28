/**
 * Which addresses the editor writes into a page. The server decides; the editor asks here too, so that it can say
 * so before a save.
 */

const ALLOWED_SCHEMES = new Set(['http', 'https', 'mailto', 'tel'])

export const ADDRESS_REFUSED = "This address can't be used. Use a web address (https://...), a page of the site (/page), an #anchor, mailto: or tel:"

/** Attributes whose value a browser opens or loads. */
const ADDRESS_ATTRIBUTES = new Set(['href', 'xlink:href', 'src', 'action', 'formaction'])

export function isAddressAttribute(name: string): boolean {
	return ADDRESS_ATTRIBUTES.has(name.toLowerCase())
}

/**
 * Whether an address is a web, mail or phone one, or leads somewhere on the site: a path or an anchor. It is read
 * as a browser reads the value of an attribute: character references stand for their characters, spaces and
 * control characters before it do not count, tabs and line breaks nowhere, nor does the case of the scheme.
 */
export function isAllowedAddress(address: string): boolean {
	const read = decodeReferences(address)
		// oxlint-disable-next-line no-control-regex -- these are what a browser leaves out
		.replace(/^[\u0000-\u0020]+/, '')
		.replace(/[\t\n\r]/g, '')
	const head = read.split(/[/?#]/, 1)[0]!
	// The value can also be a string in the page's code, where a backslash can stand for any character.
	if (head.includes('\\')) return false
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(head)?.[1]
	return scheme === undefined || ALLOWED_SCHEMES.has(scheme.toLowerCase())
}

const NAMED = { colon: ':', tab: '\t', newline: '\n' } as const

/** The character references that can hide a scheme: numeric ones, which need no semicolon, and the named ones of a colon, a tab and a line break. */
function decodeReferences(value: string): string {
	return value.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(colon|tab|newline)(?=;));?/gi, (reference, hex?: string, decimal?: string, name?: string) => {
		if (name) return NAMED[name.toLowerCase() as keyof typeof NAMED]
		const code = hex ? Number.parseInt(hex, 16) : Number(decimal)
		return code <= 0x10ffff ? String.fromCodePoint(code) : reference
	})
}
