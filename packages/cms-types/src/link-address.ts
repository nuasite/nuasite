/**
 * Which addresses the editor writes into a page or its content. The server decides; the editors ask here too, so that
 * they can say so before a save.
 */

const ALLOWED_SCHEMES = new Set(['http', 'https', 'mailto', 'tel'])

const ADDRESSES_TO_USE = 'Use a web address (https://...), a page of the site (/page), an #anchor, mailto: or tel:'

/** What an editor says next to the field the address is typed in. */
export const ADDRESS_REFUSED = `This address can't be used. ${ADDRESSES_TO_USE}`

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

/** An address and, when it is the value of a content field, the names that lead to the field. */
export interface FieldAddress {
	address: string
	field: string
}

/**
 * Why an edit cannot be written: it adds an address that cannot be used. `null` when it does not. One the source has
 * already stays, whatever it is: refusing it would block every other edit there.
 */
export function refusalOfAddresses(written: ReadonlyArray<string | FieldAddress>, known: () => ReadonlyArray<string | FieldAddress>): string | null {
	const addressOf = (found: string | FieldAddress) => typeof found === 'string' ? found : found.address
	const refused = written.filter(found => !isAllowedAddress(addressOf(found)))
	if (refused.length === 0) return null
	const spelled = (found: string | FieldAddress) => decodeReferences(addressOf(found)).replaceAll('&amp;', '&')
	const present = new Set(known().map(spelled))
	const added = refused.find(found => !present.has(spelled(found)))
	if (added === undefined) return null
	const place = typeof added === 'string' ? '' : ` in the field "${added.field}"`
	return `This address can't be used: "${shortened(addressOf(added))}"${place}. ${ADDRESSES_TO_USE}`
}

/** Enough of an address to find it by. One with an image in it can be megabytes long. */
function shortened(address: string): string {
	return address.length > 60 ? `${address.slice(0, 60)}...` : address
}

/** Whether a content field or a prop of a component holds an address, going by its name: `href`, `buttonUrl`, `page_link`, `links`. */
export function isAddressName(name: string): boolean {
	return /(?:^|[_-])(?:href|url|uri|link|src)s?$/i.test(name) || /(?:Href|U(?:rl|RL|ri|RI)|Link|Src)s?$/.test(name)
}

const TAG = /<([a-z][^\s/>]*)/gi
/** An attribute as a browser reads it. */
const HTML_ATTRIBUTE = attributeWith(`"[^"]*"|'[^']*'|[^\\s>]+`)
/** And in code, where a value can be an expression in braces, and the quotes of a tag in a string are escaped. */
const CODE_ATTRIBUTE = attributeWith(`\\{(?:[^{}]|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*\\}|\\\\?"[^"]*"|\\\\?'[^']*'|[^\\s>]+`)

function attributeWith(value: string): RegExp {
	return new RegExp(`[\\s/]*([^\\s/>][^\\s/>=]*)(?:\\s*=\\s*(${value}))?`, 'y')
}

/** The addresses in the tags of HTML, a template or JSX, each as written. */
export function addressesInMarkup(markup: string): string[] {
	return [...new Set([HTML_ATTRIBUTE, CODE_ATTRIBUTE].flatMap(attribute => readAddresses(markup, attribute)))]
}

function readAddresses(markup: string, attribute: RegExp): string[] {
	const addresses: string[] = []
	const tags = new RegExp(TAG)
	for (let tag = tags.exec(markup); tag; tag = tags.exec(markup)) {
		const isComponent = /^[A-Z]/.test(tag[1]!)
		attribute.lastIndex = tags.lastIndex
		for (let found = attribute.exec(markup); found; found = attribute.exec(markup)) {
			tags.lastIndex = attribute.lastIndex
			const [, name, value] = found
			if (value === undefined || !(isAddressAttribute(name!) || (isComponent && isAddressName(name!)))) continue
			addresses.push(value.replace(/^(?:\{\s*)?\\?["'`]/, '').replace(/\\?["'`](?:\s*\})?$/, ''))
		}
	}
	return addresses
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
