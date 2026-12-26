/** The attributes of one opening tag of a template, read by scanning, each with where its value is. */

import { parseExpression } from '@babel/parser'
import type { PropLock } from '../types.ts'

export interface TagAttribute {
	/** Its name; `null` for a spread. */
	name: string | null
	/**
	 * The value a literal says, `undefined` when it is not a literal. That of an attribute is as written: Astro 7
	 * gives a component its entities undecoded, the compiler before it decoded.
	 */
	literal?: {
		value: string
		/** Where the literal's body is, between its quotes. */
		start: number
		end: number
		quote: string
		/** Whether it is a string of an expression, where a backslash escapes, and not an attribute's value. */
		isJs: boolean
	}
}

/** Offset just past the `}` that closes the `{` at `start`, or -1. */
function expressionEnd(text: string, start: number): number {
	let depth = 0
	for (let i = start; i < text.length; i++) {
		const ch = text[i]!
		if (ch === '{') depth++
		else if (ch === '}' && --depth === 0) return i + 1
		else if (ch === '"' || ch === "'" || ch === '`') {
			for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === '\\') i++
		}
	}
	return -1
}

/** A string an expression consists of, as in `title={"Garden"}`. */
function stringLiteral(code: string, offset: number): TagAttribute['literal'] {
	try {
		const node = parseExpression(code)
		const start = offset + (node.start ?? 0) + 1
		const end = offset + (node.end ?? 0) - 1
		const quote = code[node.start ?? 0]!
		// In parentheses the node does not start with its quote.
		if (!/["'`]/.test(quote)) return undefined
		if (node.type === 'StringLiteral') return { value: node.value, start, end, quote, isJs: true }
		if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
			return { value: node.quasis[0]?.value.cooked ?? '', start, end, quote, isJs: true }
		}
	} catch {
		// Not an expression on its own: a comment, or a syntax error.
	}
	return undefined
}

/** The attributes of the opening tag `source` is, in order; `null` when it cannot be read. */
export function tagAttributes(source: string): TagAttribute[] | null {
	const attributes: TagAttribute[] = []
	const name = /^<[\w$.:-]+/.exec(source)?.[0]
	if (!name) return null
	let i = name.length
	while (i < source.length) {
		const ch = source[i]!
		if (/\s/.test(ch) || (ch === '/' && source[i + 1] === '>')) {
			i++
			continue
		}
		if (ch === '>') return i + 1 === source.length ? attributes : null
		if (ch === '{') {
			const end = expressionEnd(source, i)
			if (end < 0) return null
			const code = source.slice(i + 1, end - 1).trim()
			if (code.startsWith('...')) attributes.push({ name: null })
			else if (/^[\w$]+$/.test(code)) attributes.push({ name: code })
			// Whatever else stands here is not known to leave the props alone.
			else if (!/^\/\*[^]*\*\/$/.test(code)) return null
			i = end
			continue
		}
		const attribute = /^[^\s"'<>/={}`]+/.exec(source.slice(i))?.[0]
		if (!attribute) return null
		i += attribute.length
		const equals = /^\s*=\s*/.exec(source.slice(i))?.[0]
		if (!equals) {
			attributes.push({ name: attribute })
			continue
		}
		i += equals.length
		const open = source[i]!
		if (open === '"' || open === "'") {
			const end = source.indexOf(open, i + 1)
			if (end < 0) return null
			attributes.push({ name: attribute, literal: { value: source.slice(i + 1, end), start: i + 1, end, quote: open, isJs: false } })
			i = end + 1
		} else if (open === '{') {
			const end = expressionEnd(source, i)
			if (end < 0) return null
			attributes.push({ name: attribute, literal: stringLiteral(source.slice(i + 1, end - 1), i + 1) })
			i = end
		} else if (open === '`') {
			const end = source.indexOf('`', i + 1)
			if (end < 0) return null
			attributes.push({ name: attribute, literal: stringLiteral(source.slice(i, end + 1), i) })
			i = end + 1
		} else {
			const value = /^[^\s"'<>={}`]+/.exec(source.slice(i))?.[0]
			if (!value) return null
			attributes.push({ name: attribute })
			i += value.length
		}
	}
	return null
}

/** The literal a tag gives the prop, or why there is none to write. */
export function propLiteral(openingTag: string, prop: string): NonNullable<TagAttribute['literal']> | PropLock {
	const attributes = tagAttributes(openingTag)
	if (!attributes) return 'place'
	const own = attributes.filter(({ name }) => name === prop)
	if (own.length > 1) return 'place'
	const at = attributes.findIndex(({ name }) => name === prop)
	// What a spread holds is not known: after the attribute it can replace the value, without one be it.
	if (attributes.slice(at + 1).some(({ name }) => name === null)) return 'spread'
	if (!own[0]) return 'default'
	return own[0].literal ?? 'expression'
}
