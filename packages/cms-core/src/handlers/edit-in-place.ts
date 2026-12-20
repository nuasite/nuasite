/**
 * Rewrite a data file or a frontmatter block so a save changes only what it changed.
 *
 * A save hands over the whole merged record. Serializing that record afresh restyles the file:
 * comments go, long lines are folded at 80 columns, JSON is re-indented. In a file an author or
 * the site's generator keeps by hand, every save then shows up as a diff of lines nobody edited.
 * Here the YAML document is parsed and only the values that differ are set, so the rest keeps its
 * comments, quoting and line layout; JSON keeps the file's indentation.
 */

import yaml from 'yaml'
import { isPlainRecord } from '../shared.ts'

/** A string that YAML would read back as a date when written plain. */
const YAML_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}/

type Segment = string | number

const isContainer = (value: unknown): boolean => typeof value === 'object' && value !== null

function sameValue(a: unknown, b: unknown): boolean {
	if (a === b) return true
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
 * The YAML source with `next` written into it, keeping everything `next` leaves as it was.
 * `null` when the source does not parse to a map: the caller then serializes afresh.
 */
export function editYamlSource(source: string, next: Record<string, unknown>): string | null {
	const doc = yaml.parseDocument(source)
	if (doc.errors.length > 0) return null
	const before: unknown = doc.toJS()
	if (before !== null && before !== undefined && !isPlainRecord(before)) return null
	applyChange(doc, [], before ?? {}, next)
	// No folding: a long value stays on one line, as an author or a generator writes it.
	return doc.toString({ lineWidth: 0 })
}

/** `value` as JSON indented the way `raw` is (tabs or its number of spaces), with its final newline. */
export function stringifyJsonLike(raw: string, value: unknown): string {
	const indentMatch = /\n([ \t]+)\S/.exec(raw)
	const unit = indentMatch?.[1]
	const indent = unit === undefined ? 2 : unit.startsWith('\t') ? '\t' : unit.length
	return JSON.stringify(value, null, indent) + '\n'
}
