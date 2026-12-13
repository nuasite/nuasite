/**
 * Field markers in a site's templates, checked against its content config.
 *
 * A template marks an element with the field it shows, `{...editable(f.title)}` over a tree from
 * `fieldsOf(entry)`, or a literal `data-nua-field="site/site#title"`. The address is put together
 * while the page renders, so nothing fails until an editor saves the element and the write is refused.
 * Two rules read the markers from the source instead, without rendering anything:
 *
 * - `markers/bad-field` (error): a marker names a collection the content config does not declare, an
 *   entry the collection does not hold, or a field its schema does not declare. Every save of that
 *   element fails, so it counts as broken even though the build passes.
 * - `markers/unmarked-text` (warning, only with `cmsConfig.editing: 'mixed'`): an element renders a
 *   value of an entry (`{post.data.title}`, `{f.title.value}`) with no marker on it or around it. The
 *   editor then finds its source by matching the text, which is the guess the markers exist to replace.
 *
 * Only what the source states is judged. A tree or an entry this cannot trace to a `getEntry`,
 * `getCollection` or `fieldsOf` call in the same file (a prop, a helper's return value) is left alone, and
 * a field is called undeclared only when the collection's field list is known to be complete.
 */

import { parse as parseBabel, parseExpression } from '@babel/parser'
import type * as t from '@babel/types'
import { type EditingMode, parseFieldAddress } from '@nuasite/cms-types'
import { loadCollections } from './check-entries.ts'
import type { CheckFinding } from './check.ts'
import { findLoadedContentConfig, type ParsedConfig, readContentConfig } from './content-config-ast.ts'
import type { CmsFileSystem } from './fs/types.ts'
import { contentSrcDir, parseProjectCmsConfig } from './project-config-ast.ts'

/** The part of `@astrojs/compiler`'s AST these rules read; the compiler itself is the host's, see {@link MarkerCheckPorts}. */
export interface AstroTemplateNode {
	type: string
	name?: string
	value?: string
	attributes?: AstroTemplateAttribute[]
	children?: AstroTemplateNode[]
	position?: { start: { line: number; column: number } }
}

export interface AstroTemplateAttribute {
	kind: string
	name: string
	value: string
	position?: { start: { line: number; column: number } }
}

export interface MarkerCheckPorts {
	/** `@astrojs/compiler`'s `parse` of a component, its root node. Throws or rejects when it cannot parse the source. */
	parseAstro(source: string): Promise<AstroTemplateNode>
}

/** One `.astro` file to check: its root-relative path and its text. */
export interface MarkerCheckSource {
	file: string
	source: string
}

/** What a name in the template stands for, when the source says. */
type Binding =
	| { kind: 'entry'; collection: string; id: string | null }
	| { kind: 'entries'; collection: string }
	| { kind: 'tree'; collection: string; id: string | null; localized: boolean }

type Scope = ReadonlyMap<string, Binding>

interface Position {
	line?: number
	column?: number
}

/** A marker whose address could be read: where it is, what it names, and how the source wrote it. */
interface MarkerUse extends Position {
	file: string
	collection: string
	id: string | null
	/** Field path from the entry's data; empty when the source does not say past the entry. */
	path: string[]
	/** The tree was read with a `locale`, so a top-level key may live under `translations.<locale>`. */
	localized: boolean
	written: string
}

/** A value of an entry rendered as text with no marker on the element or around it. */
interface UnmarkedText extends Position {
	file: string
	collection: string
	written: string
	/** The field path, when the source names one; used for the hint. */
	path: string[]
}

const MARKER_ATTRIBUTES = new Set(['data-nua-field', 'data-nua-list'])
const TAG_TYPES = new Set(['element', 'component', 'custom-element', 'fragment'])
/** Elements whose text is not shown on the page as text to edit inline: the document title is the SEO panel's. */
const NOT_INLINE_TEXT = new Set(['title', 'script', 'style'])

/** `xs.map(x =>`, `xs.map((x) =>` and `xs.map(function (x)`: the item name a list's callback gives its items. */
const MAP_CALLBACK = /\b([A-Za-z_$][\w$]*)\s*\.\s*map\s*\(\s*(?:async\s+)?(?:function\s*[\w$]*\s*)?\(?\s*([A-Za-z_$][\w$]*)/g
/** `const f = fieldsOf(x` inside a template expression, e.g. in a list's callback body. */
const INLINE_FIELDS_OF = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*fieldsOf\s*\(\s*([A-Za-z_$][\w$]*)\s*(,)?/g

/**
 * The field markers of the given `.astro` files, checked against the project's content config. Files that
 * do not parse are skipped: the syntax check reports them.
 */
export async function checkFieldMarkers(fs: CmsFileSystem, sources: MarkerCheckSource[], ports: MarkerCheckPorts): Promise<CheckFinding[]> {
	const uses: MarkerUse[] = []
	const unmarked: UnmarkedText[] = []
	for (const { file, source } of sources) {
		let root: AstroTemplateNode
		try {
			root = await ports.parseAstro(source)
		} catch {
			continue
		}
		const frontmatter = root.children?.find(node => node.type === 'frontmatter')?.value ?? ''
		walk(root, { file, scope: frontmatterBindings(frontmatter), marked: false, inlineText: true, uses, unmarked })
	}
	if (uses.length === 0 && unmarked.length === 0) return []

	const findings: CheckFinding[] = []
	if (unmarked.length > 0 && (await editingMode(fs)) === 'mixed') findings.push(...unmarked.map(unmarkedFinding))
	if (uses.length === 0) return findings

	const srcDir = await contentSrcDir(fs)
	const loaded = await findLoadedContentConfig(fs, srcDir)
	// A config the reader cannot read is reported by the content check; judging addresses by nothing would call every one of them wrong.
	if (loaded !== null && !loaded.read) return findings
	const { parsed: config } = await readContentConfig(fs, new Map(), srcDir)
	if (config.size === 0) return findings

	const entryIds = uses.some(use => use.id !== null && config.has(use.collection)) ? await loadEntryIds(fs, config, `${srcDir}/content`) : new Map()
	for (const use of uses) {
		const finding = badFieldFinding(use, config, entryIds)
		if (finding) findings.push(finding)
	}
	return findings
}

async function editingMode(fs: CmsFileSystem): Promise<EditingMode> {
	return (await parseProjectCmsConfig(fs)).editing ?? 'auto'
}

/**
 * The entry ids of each collection that could be listed in full. A collection that is missing, unreadable or
 * empty is left out: its ids are unknown here (and the content check reports why), so no id is judged by it.
 */
async function loadEntryIds(fs: CmsFileSystem, config: ParsedConfig, contentDir: string): Promise<Map<string, Set<string>>> {
	const ids = new Map<string, Set<string>>()
	for (const [name, collection] of await loadCollections(fs, config, contentDir)) {
		if (!collection.exists || collection.unreadable !== undefined || collection.entries.length === 0) continue
		ids.set(name, new Set(collection.entries.map(entry => entry.stem)))
	}
	return ids
}

function at(position: Position): Position {
	return { ...(position.line === undefined ? {} : { line: position.line }), ...(position.column === undefined ? {} : { column: position.column }) }
}

function badFieldFinding(use: MarkerUse, config: ParsedConfig, entryIds: Map<string, Set<string>>): CheckFinding | null {
	const base = { severity: 'error' as const, code: 'markers/bad-field', file: use.file, ...at(use) }
	const collection = config.get(use.collection)
	if (!collection) {
		return {
			...base,
			message: `${use.written} names collection "${use.collection}", which the content config does not declare, so saving it fails.`,
		}
	}
	const ids = entryIds.get(use.collection)
	if (use.id !== null && ids !== undefined && !ids.has(use.id)) {
		return { ...base, message: `${use.written} names entry "${use.id}", which "${use.collection}" does not hold, so saving it fails.` }
	}
	const [key] = use.path
	if (key === undefined || collection.partialFields || collection.fields.length === 0) return null
	const declared = new Set(collection.fields.map(field => field.name))
	if (declared.has(key)) return null
	// A localized tree reads a translated key at `translations.<locale>.<key>`, whose fields this does not follow.
	if (use.localized && declared.has('translations')) return null
	return {
		...base,
		field: key,
		message: `${use.written} reads "${key}", which is not a field of "${use.collection}", so saving it fails.`,
		hint: `Declare "${key}" in the "${use.collection}" schema, or mark the field this element was meant to show.`,
	}
}

function unmarkedFinding(text: UnmarkedText): CheckFinding {
	const ref = text.path.length > 0 ? `f.${text.path.join('.')}` : 'f.<field>'
	return {
		severity: 'warning',
		code: 'markers/unmarked-text',
		file: text.file,
		...at(text),
		message: `${text.written} shows a value of "${text.collection}" with no field address, so the editor finds its source by matching the text.`,
		hint: `Mark the element with {...editable(${ref})}, where f = fieldsOf(<the entry>).`,
	}
}

interface WalkContext {
	file: string
	scope: Scope
	/** An element at or above this point carries a marker. */
	marked: boolean
	/** False inside an element whose text the inline editor does not edit (`<title>`, `<script>`, `<style>`). */
	inlineText: boolean
	uses: MarkerUse[]
	unmarked: UnmarkedText[]
}

function walk(node: AstroTemplateNode, context: WalkContext): void {
	if (node.type === 'frontmatter') return
	let { scope, marked } = context

	let { inlineText } = context
	if (TAG_TYPES.has(node.type)) {
		for (const attribute of node.attributes ?? []) {
			if (markerAttribute(attribute, node, context)) marked = true
		}
		if (node.type === 'element' && NOT_INLINE_TEXT.has(node.name ?? '')) inlineText = false
	}

	if (node.type === 'expression') {
		const text = (node.children ?? []).filter(child => child.type === 'text').map(child => child.value ?? '').join(' ')
		scope = withCallbackBindings(text, scope)
		const onlyText = (node.children ?? []).every(child => child.type === 'text')
		if (onlyText && !marked && inlineText) {
			const shown = shownValue(text.trim(), scope)
			if (shown) context.unmarked.push({ file: context.file, ...shown, ...at(node.position?.start ?? {}) })
		}
	}

	for (const child of node.children ?? []) walk(child, { ...context, scope, marked, inlineText })
}

/** Whether the attribute marks its element; a marker whose address can be read is recorded. */
function markerAttribute(attribute: AstroTemplateAttribute, tag: AstroTemplateNode, context: WalkContext): boolean {
	// The compiler does not place every kind of attribute; the element it sits on is the next best position.
	const position = at(attribute.position?.start ?? tag.position?.start ?? {})
	const record = (use: Omit<MarkerUse, 'file' | 'line' | 'column'>) => context.uses.push({ file: context.file, ...position, ...use })

	if (MARKER_ATTRIBUTES.has(attribute.name) && attribute.kind === 'quoted') {
		const parsed = parseFieldAddress(attribute.value)
		if (parsed) {
			const written = `${attribute.name}="${attribute.value}"`
			record({ collection: parsed.collection, id: parsed.id, path: parsed.path.split('.'), localized: false, written })
		}
		return true
	}

	if (attribute.kind === 'spread') {
		const code = (attribute.name || attribute.value).replace(/^\s*\.\.\./, '')
		const call = expressionOf(code)
		if (!call || call.type !== 'CallExpression' || call.callee.type !== 'Identifier' || call.callee.name !== 'editable') return false
		const [argument] = call.arguments
		const ref = argument && argument.type !== 'SpreadElement' && argument.type !== 'ArgumentPlaceholder' ? treePath(argument, context.scope) : null
		if (ref) record({ ...ref, written: `editable(${code.slice(code.indexOf('(') + 1, code.lastIndexOf(')')).trim()})` })
		return true
	}

	if (attribute.kind !== 'expression') return false

	// `data-nua-field={f.title.address}`: the address of a tree's ref, written out by hand.
	if (MARKER_ATTRIBUTES.has(attribute.name)) {
		const expression = expressionOf(attribute.value)
		if (expression?.type === 'MemberExpression' && propertyName(expression) === 'address') {
			const ref = treePath(expression.object, context.scope)
			if (ref) record({ ...ref, written: `${attribute.name}={${attribute.value.trim()}}` })
		}
		return true
	}

	// `<Text field={f.title} />` and the other field components of `@nuasite/components`, which spread `editable(field)` themselves.
	if (attribute.name === 'field' && tag.type === 'component') {
		const expression = expressionOf(attribute.value)
		const ref = expression ? treePath(expression, context.scope) : null
		if (!ref) return false
		record({ ...ref, written: `field={${attribute.value.trim()}}` })
		return true
	}
	return false
}

function expressionOf(code: string): t.Expression | null {
	try {
		return parseExpression(code, { plugins: ['typescript', 'jsx'] })
	} catch {
		return null
	}
}

function propertyName(member: t.MemberExpression | t.OptionalMemberExpression): string | null {
	const property = member.property
	if (!member.computed && property.type === 'Identifier') return property.name
	if (property.type === 'StringLiteral') return property.value
	if (property.type === 'NumericLiteral') return String(property.value)
	return null
}

/**
 * The entry and field path a ref expression over a traced tree stands for: `f.links.items[0].label` is
 * `links.0.label`. The path stops at the first part it cannot read, and null means the root is not a tree.
 */
function treePath(expression: t.Node, scope: Scope): Omit<MarkerUse, 'file' | 'line' | 'column' | 'written'> | null {
	const parts: (string | null)[] = []
	let node: t.Node = expression
	while (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression' || node.type === 'TSNonNullExpression') {
		if (node.type === 'TSNonNullExpression') {
			node = node.expression
			continue
		}
		parts.unshift(propertyName(node))
		node = node.object
	}
	if (node.type !== 'Identifier') return null
	const binding = scope.get(node.name)
	if (binding?.kind !== 'tree') return null

	const path: string[] = []
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index]
		if (part === null || part === undefined) break
		// A list's ref holds its items' trees under `items`, numbered as in the address.
		if (part === 'items' && path.length > 0) {
			const next = parts[index + 1]
			if (next === null || next === undefined || !/^\d+$/.test(next)) break
			path.push(next)
			index++
			continue
		}
		path.push(part)
	}
	return { collection: binding.collection, id: binding.id, path, localized: binding.localized }
}

/**
 * The value an expression shows when it is only a value of a traced entry or tree: `post.data.title` or
 * `f.title.value`. Anything more (a fallback, a call, a condition) is not judged.
 */
function shownValue(code: string, scope: Scope): Omit<UnmarkedText, 'file' | 'line' | 'column'> | null {
	if (code === '') return null
	const expression = expressionOf(code)
	if (!expression || (expression.type !== 'MemberExpression' && expression.type !== 'OptionalMemberExpression')) return null

	const names: (string | null)[] = []
	let node: t.Node = expression
	while (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
		names.unshift(propertyName(node))
		node = node.object
	}
	if (node.type !== 'Identifier' || names.some(name => name === null)) return null
	const binding = scope.get(node.name)
	const path = names as string[]

	if (binding?.kind === 'entry' && path[0] === 'data' && path.length > 1) {
		return { collection: binding.collection, path: path.slice(1), written: `{${code}}` }
	}
	if (binding?.kind === 'tree' && path.length > 1 && path[path.length - 1] === 'value') {
		return { collection: binding.collection, path: path.slice(0, -1).filter(name => name !== 'items'), written: `{${code}}` }
	}
	return null
}

/** The scope inside a template expression: a traced list's callback item, and a tree built from it. */
function withCallbackBindings(code: string, scope: Scope): Scope {
	let next: Map<string, Binding> | null = null
	const bind = (name: string, binding: Binding) => {
		next ??= new Map(scope)
		next.set(name, binding)
	}
	for (const match of code.matchAll(MAP_CALLBACK)) {
		const list = scope.get(match[1]!)
		if (list?.kind === 'entries') bind(match[2]!, { kind: 'entry', collection: list.collection, id: null })
	}
	for (const match of code.matchAll(INLINE_FIELDS_OF)) {
		const entry = (next ?? scope).get(match[2]!)
		if (entry?.kind === 'entry') bind(match[1]!, { kind: 'tree', collection: entry.collection, id: entry.id, localized: match[3] !== undefined })
	}
	return next ?? scope
}

/** The names the frontmatter binds to an entry (`getEntry`), a list of them (`getCollection`) or a tree (`fieldsOf`). */
function frontmatterBindings(code: string): Scope {
	const scope = new Map<string, Binding>()
	let file: t.File
	try {
		file = parseBabel(code, {
			sourceType: 'module',
			plugins: ['typescript', 'jsx'],
			errorRecovery: true,
			allowReturnOutsideFunction: true,
			allowAwaitOutsideFunction: true,
		})
	} catch {
		return scope
	}
	for (const statement of file.program.body) {
		if (statement.type !== 'VariableDeclaration') continue
		for (const declarator of statement.declarations) {
			if (declarator.id.type !== 'Identifier' || !declarator.init) continue
			const binding = bindingOf(declarator.init, scope)
			if (binding) scope.set(declarator.id.name, binding)
			// A later `let` reassignment is not followed, so a name declared with `let` is left untraced.
			else scope.delete(declarator.id.name)
			if (statement.kind === 'let') scope.delete(declarator.id.name)
		}
	}
	return scope
}

/** `await x`, `x as T`, `x!` and `(x)` all stand for `x` here. */
function unwrap(node: t.Node): t.Node {
	let current = node
	while (
		current.type === 'AwaitExpression' || current.type === 'TSAsExpression' || current.type === 'TSNonNullExpression'
		|| current.type === 'TSSatisfiesExpression' || current.type === 'ParenthesizedExpression'
	) {
		current = current.type === 'AwaitExpression' ? current.argument : current.expression
	}
	return current
}

function stringArgument(node: t.Node | undefined): string | null {
	return node?.type === 'StringLiteral' ? node.value : null
}

function bindingOf(init: t.Node, scope: Scope): Binding | null {
	const node = unwrap(init)
	if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier') return null
	const [first, second] = node.arguments
	switch (node.callee.name) {
		case 'getEntry': {
			const collection = stringArgument(first)
			return collection === null ? null : { kind: 'entry', collection, id: stringArgument(second) }
		}
		case 'getCollection': {
			const collection = stringArgument(first)
			return collection === null ? null : { kind: 'entries', collection }
		}
		case 'fieldsOf': {
			if (!first) return null
			const argument = unwrap(first)
			const entry = argument.type === 'Identifier' ? scope.get(argument.name) : bindingOf(argument, scope)
			if (entry?.kind !== 'entry') return null
			return { kind: 'tree', collection: entry.collection, id: entry.id, localized: second !== undefined }
		}
		default:
			return null
	}
}
