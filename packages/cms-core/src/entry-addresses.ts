/** The addresses an entry leads to: the links and images of its Markdown, and its fields that hold an address. */

import { addressesInMarkup, type FieldAddress, type FieldType, isAddressAttribute, isAddressName } from '@nuasite/cms-types'
import remarkMdx from 'remark-mdx'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { isPlainRecord } from './shared.ts'

const markdown = unified().use(remarkParse)
const mdx = unified().use(remarkParse).use(remarkMdx)
/** For MDX that does not parse. Like MDX, it reads the Markdown between two tags and has no indented code. */
const brokenMdx = unified().data({ micromarkExtensions: [{ disable: { null: ['htmlFlow', 'codeIndented'] } }] }).use(remarkParse)

interface MarkdownNode {
	type: string
	url?: string
	label?: string | null
	/** The source of an `html` node or an expression. */
	value?: string
	/** Of a JSX tag a list; of a directive a record, which leads nowhere. */
	attributes?: JsxAttribute[] | Record<string, string | null | undefined> | null
	children?: MarkdownNode[]
	position?: { start: { offset?: number }; end: { offset?: number } }
}

/** One without a name is a spread, with its source as the value. */
interface JsxAttribute {
	name?: string
	value?: string | null | { value: string }
}

/** The addresses in Markdown, each as written: of links, images and definitions, and in the tags. What is in code is text. */
export function addressesInMarkdown(source: string, isMdx = false): string[] {
	if (!isMdx) return addressesOfNode(markdown.parse(source))
	let tree: MarkdownNode
	try {
		tree = mdx.parse(source)
	} catch {
		// MDX with a mistake in it does not build, but can be saved and finished later. Plain Markdown knows no
		// expressions: without them, an address would be a new one once the mistake is fixed.
		const plain: MarkdownNode = brokenMdx.parse(source)
		return [...addressesOfNode(plain), ...addressesInCode(withoutCode(source, plain))]
	}
	return addressesOfNode(tree)
}

/** The source without its code blocks and code in a line. */
function withoutCode(source: string, node: MarkdownNode): string {
	const start = node.position?.start.offset
	const end = node.position?.end.offset
	if ((node.type === 'code' || node.type === 'inlineCode') && start !== undefined && end !== undefined) {
		return source.slice(0, start) + ' '.repeat(end - start) + source.slice(end)
	}
	return (node.children ?? []).reduce(withoutCode, source)
}

function addressesOfNode(node: MarkdownNode): string[] {
	const inside = (node.children ?? []).flatMap(addressesOfNode)
	switch (node.type) {
		case 'link':
		case 'image':
			return [node.url ?? '', ...inside]
		case 'definition':
			// The text of a footnote, which plain Markdown does not know.
			return node.label?.startsWith('^') ? [] : [node.url ?? '']
		case 'html':
			return addressesInMarkup(node.value ?? '')
		case 'mdxFlowExpression':
		case 'mdxTextExpression':
		case 'mdxjsEsm':
			return addressesInCode(node.value ?? '')
		case 'mdxJsxFlowElement':
		case 'mdxJsxTextElement':
			return [...(Array.isArray(node.attributes) ? node.attributes : []).flatMap(addressesOfAttribute), ...inside]
		default:
			return inside
	}
}

function addressesOfAttribute({ name, value }: JsxAttribute): string[] {
	if (!value) return []
	if (!name) return typeof value === 'string' ? addressesInCode(value) : []
	const isAddress = isAddressAttribute(name) || isAddressName(name)
	if (typeof value === 'string') return isAddress ? [value] : []
	const literal = /^\s*(["'`])([\s\S]*)\1\s*$/.exec(value.value)?.[2]
	return literal === undefined ? addressesInCode(value.value) : isAddress ? [literal] : []
}

const PROPERTY = /(?:^|[{,\s])(["']?)([\w:-]+)\1\s*:\s*(["'`])((?:\\.|(?!\3)[^\\])*)\3/g

/** The addresses in an expression: in its tags, and in its objects under a name of an address. */
function addressesInCode(code: string): string[] {
	const properties = [...code.matchAll(PROPERTY)].filter(([, , name]) => isAddressAttribute(name!) || isAddressName(name!))
	return [...addressesInMarkup(code), ...properties.map(([, , , , value]) => value!)]
}

const ADDRESS_TYPES = new Set<FieldType>(['url', 'image', 'file', 'video'])

/** What is known of a declared field: from the config, or from a scan of the collection. */
interface AddressField {
	name: string
	type?: FieldType
	itemType?: FieldType
	fields?: readonly AddressField[]
	/** Of a list of sections: what each type of section declares. */
	sections?: ReadonlyArray<{ type: string; fields: readonly AddressField[] }>
}

/**
 * The addresses in the data of an entry, or in any part of it. A field whose type does not say that it holds one is
 * known by its name.
 */
export function addressesInFields(data: unknown, fields: readonly AddressField[]): FieldAddress[] {
	return addressesInValue(data, { path: [], isNamed: false, fields })
}

/** What is said of a link next to where it leads. */
const TEXT_NAME = /(?:label|text|title|name|description|note)$/i

interface ValuePlace {
	path: readonly string[]
	/** Whether a name says that the value is an address. */
	isNamed: boolean
	type?: FieldType
	itemType?: FieldType
	fields?: readonly AddressField[]
	sections?: AddressField['sections']
}

function addressesInValue(value: unknown, place: ValuePlace): FieldAddress[] {
	const { path, isNamed, type, itemType, fields = [], sections } = place
	if (Array.isArray(value)) {
		return value.flatMap(item => {
			const section = isPlainRecord(item) ? sections?.find(candidate => candidate.type === item.type) : undefined
			// `links: ['/shop']` is a list of addresses, the names in `links: [{ label: …, target: … }]` speak for themselves.
			return addressesInValue(item, { ...place, type: itemType, isNamed: isNamed && !isPlainRecord(item), fields: section?.fields ?? fields })
		})
	}
	if (isPlainRecord(value)) {
		// `links: { shop: … }` holds addresses under names of its own, `link: { label: …, href: … }` says which one is.
		const isInherited = isNamed && !Object.keys(value).some(isAddressName)
		return Object.entries(value).flatMap(([name, inner]) => {
			const field = fields.find(candidate => candidate.name === name)
			return addressesInValue(inner, {
				path: [...path, name],
				isNamed: isAddressName(name) || (isInherited && !field && !TEXT_NAME.test(name)),
				type: field?.type,
				itemType: field?.itemType,
				fields: field?.fields,
				sections: field?.sections,
			})
		})
	}
	if (typeof value !== 'string') return []
	const field = path.join(' > ')
	if (type === 'markdown') return addressesInMarkdown(value).map(address => ({ address, field }))
	return isNamed || (type && ADDRESS_TYPES.has(type)) ? [{ address: value, field }] : []
}
