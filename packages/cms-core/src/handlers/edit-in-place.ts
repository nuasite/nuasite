/**
 * Rewrite a data file or a frontmatter block so a save changes only what it changed.
 *
 * A save hands over the whole merged record. Serializing that record afresh restyles the file:
 * comments go, long lines are folded at 80 columns, JSON is re-indented. In a file an author or
 * the site's generator keeps by hand, every save then shows up as a diff of lines nobody edited.
 * Here the YAML document is parsed and only the values that differ are set, so the rest keeps its
 * comments, quoting and blank lines. The document is written out again from its nodes, so its
 * indentation is the one detected from the file (its indent width, and whether a list sits under
 * its key or is indented below it), not every byte of the original. JSON keeps the file's
 * indentation.
 *
 * A document this cannot edit faithfully (anchors and aliases, map keys that are not strings) and
 * any result that does not read back as the record handed over are left to the caller, which then
 * serializes the record afresh as before.
 */

import yaml from 'yaml'
import { isPlainRecord } from '../shared.ts'

/** A string that YAML would read back as a date when written plain. */
const YAML_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}/

type Segment = string | number

const isContainer = (value: unknown): boolean => typeof value === 'object' && value !== null

function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
	if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => sameValue(item, b[i]))
	if (isPlainRecord(a) && isPlainRecord(b)) {
		const keys = Object.keys(a).filter(key => a[key] !== undefined)
		const otherKeys = Object.keys(b).filter(key => b[key] !== undefined)
		return keys.length === otherKeys.length && keys.every(key => Object.hasOwn(b, key) && sameValue(a[key], b[key]))
	}
	return false
}

/** A node for a new value, with date-like strings quoted so they read back as strings. */
function newNode(doc: yaml.Document, value: unknown): yaml.Node {
	const node = doc.createNode(value)
	yaml.visit(node, {
		Scalar(_key, scalar) {
			if (typeof scalar.value === 'string' && YAML_DATE_PATTERN.test(scalar.value)) scalar.type = yaml.Scalar.QUOTE_SINGLE
		},
	})
	return node
}

function applyChange(doc: yaml.Document, path: Segment[], before: unknown, after: unknown): void {
	if (sameValue(before, after)) return
	const current = path.length === 0 ? doc.contents : doc.getIn(path, true)

	if (isPlainRecord(before) && isPlainRecord(after) && yaml.isMap(current)) {
		for (const key of Object.keys(before)) {
			if (after[key] === undefined) doc.deleteIn([...path, key])
		}
		for (const [key, value] of Object.entries(after)) {
			if (value !== undefined) applyChange(doc, [...path, key], before[key], value)
		}
		return
	}
	// A list of the same length is edited item by item; one that grew or shrank is written anew.
	// So after a reorder the values are right, but a comment stays with its position, not its item.
	if (Array.isArray(before) && Array.isArray(after) && before.length === after.length && yaml.isSeq(current)) {
		after.forEach((item, index) => applyChange(doc, [...path, index], before[index], item))
		return
	}
	// A scalar for a scalar keeps its node, and with it a comment on the same line.
	if (yaml.isScalar(current) && !isContainer(after) && after !== undefined) {
		current.value = after
		if (typeof after === 'string' && YAML_DATE_PATTERN.test(after)) current.type = yaml.Scalar.QUOTE_SINGLE
		return
	}
	if (path.length === 0) doc.contents = newNode(doc, after) as typeof doc.contents
	else doc.setIn(path, newNode(doc, after))
}

/**
 * Whether editing nodes in place could write something other than the record handed over:
 * an anchored node changes every alias of it too (`toJS` resolved the aliases into copies), and
 * a key YAML reads as a number or a boolean (`2024:`) is not found by its string from the record,
 * so a change under it would add a second pair instead of editing the first.
 */
function hasUnsafeNodes(doc: yaml.Document): boolean {
	let unsafe = false
	yaml.visit(doc, {
		Alias() {
			unsafe = true
			return yaml.visit.BREAK
		},
		Pair(_key, pair) {
			if (!yaml.isScalar(pair.key) || typeof pair.key.value !== 'string') {
				unsafe = true
				return yaml.visit.BREAK
			}
		},
		Node(_key, node) {
			if (node.anchor) {
				unsafe = true
				return yaml.visit.BREAK
			}
		},
	})
	return unsafe
}

/**
 * The indentation the file uses: its indent width, and whether a list is indented under its key.
 * (`yaml` writes a list flush with its key only at an indent of two; at four it indents it by two.)
 */
function yamlLayout(source: string): { indent: number; indentSeq: boolean } {
	// A key that opens a nested map, and the first key inside it.
	const nested = /^( *)[^\s#-][^\n]*:[ \t]*\n\1( +)[^\s#-]/m.exec(source)
	const width = nested?.[2]?.length ?? 2
	// A key whose list starts at the key's own column (`hours:\n- days: …`).
	const flushSeq = /^( *)[^\s#-][^\n]*:[ \t]*\n\1- /m.test(source)
	return { indent: width >= 1 && width <= 8 ? width : 2, indentSeq: !flushSeq }
}

/**
 * The YAML source with `next` written into it, keeping everything `next` leaves as it was.
 * `null` when the source does not parse to a map, holds nodes this cannot edit safely, or the
 * result would not read back as `next`: the caller then serializes afresh.
 */
export function editYamlSource(source: string, next: Record<string, unknown>): string | null {
	const doc = yaml.parseDocument(source)
	if (doc.errors.length > 0) return null
	// An empty block (or one holding only a comment) with nothing to write stays as it is.
	if (doc.contents === null) return sameValue({}, next) ? source : null
	if (hasUnsafeNodes(doc)) return null
	const before: unknown = doc.toJS()
	if (!isPlainRecord(before)) return null
	applyChange(doc, [], before, next)
	// No folding: a long value stays on one line, as an author or a generator writes it.
	const edited = doc.toString({ ...yamlLayout(source), lineWidth: 0 })
	return sameValue(yaml.parse(edited) ?? {}, next) ? edited : null
}

/** `value` as JSON indented the way `raw` is (tabs or its number of spaces), with its final newline. */
export function stringifyJsonLike(raw: string, value: unknown): string {
	const indentMatch = /\n([ \t]+)\S/.exec(raw)
	const unit = indentMatch?.[1]
	const indent = unit === undefined ? 2 : unit.startsWith('\t') ? '\t' : unit.length
	return JSON.stringify(value, null, indent) + '\n'
}
