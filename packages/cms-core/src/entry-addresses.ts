/** The addresses an entry leads to: the links and images of its Markdown, and its fields that hold an address. */

import { addressesInMarkup, type FieldType, isAddressAttribute, isAddressName } from '@nuasite/cms-types'
import remarkMdx from 'remark-mdx'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import type { ParsedField } from './content-config-ast.ts'
import { isPlainRecord } from './shared.ts'

const markdown = unified().use(remarkParse)
const mdx = unified().use(remarkParse).use(remarkMdx)

interface MarkdownNode {
	type: string
	url?: string
	label?: string | null
	/** The source of an `html` node or an expression. */
	value?: string
	/** Of a JSX tag a list; of a directive a record, which leads nowhere. */
	attributes?: JsxAttribute[] | Record<string, string | null | undefined> | null
	children?: MarkdownNode[]
}

/** One without a name is a spread. */
interface JsxAttribute {
	name?: string
	value?: string | null | { value: string }
}

/** The addresses in Markdown, each as written: of links, images and definitions, and in the tags. What is in code is text. */
export function addressesInMarkdown(source: string, isMdx = false): string[] {
	return addressesOfNode(parse(source, isMdx))
}

function parse(source: string, isMdx: boolean): MarkdownNode {
	if (isMdx) {
		try {
			return mdx.parse(source)
		} catch {
			// MDX with a mistake in it does not build, but can be saved and finished later.
		}
	}
	return markdown.parse(source)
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
			return addressesInCode(node.value ?? '')
		case 'mdxJsxFlowElement':
		case 'mdxJsxTextElement':
			return [...(Array.isArray(node.attributes) ? node.attributes : []).flatMap(addressesOfAttribute), ...inside]
		default:
			return inside
	}
}

function addressesOfAttribute({ name, value }: JsxAttribute): string[] {
	if (!name || !value) return []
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
/** Types whose value is text the author writes: a name can say that it is an address. */
const TEXT_TYPES = new Set<FieldType | undefined>(['text', 'textarea', 'array', 'object', undefined])

/** The addresses in the data of an entry. A field the config does not declare, or declares as text, is known by its name. */
export function addressesInFields(data: Record<string, unknown>, fields: readonly ParsedField[]): string[] {
	return Object.entries(data).flatMap(([name, value]) => {
		const field = fields.find(candidate => candidate.name === name)
		return addressesInValue(value, name, field?.type, field)
	})
}

function addressesInValue(value: unknown, name: string, type: FieldType | undefined, field: ParsedField | undefined): string[] {
	if (Array.isArray(value)) return value.flatMap(item => addressesInValue(item, name, field?.itemType, field))
	if (isPlainRecord(value)) return addressesInFields(value, field?.fields ?? [])
	if (typeof value !== 'string') return []
	if (type === 'markdown') return addressesInMarkdown(value)
	return (type && ADDRESS_TYPES.has(type)) || (TEXT_TYPES.has(type) && isAddressName(name)) ? [value] : []
}
