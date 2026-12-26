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
 * A component marks an element with a prop of its own the same way, `{...editable(p.title)}` over `propsOf(Astro)`,
 * or a literal `data-nua-prop="#title"`:
 *
 * - `markers/bad-prop` (error): the marker names a prop the component's `Props` does not have, or another component.
 *   The element is then locked for good, or shows the wrong reason.
 * - `markers/old-version` (error or warning): a file imports `propsOf`, and the project's `package.json` asks for a
 *   nuasite from before it. A preview that runs a newer one works, the site's own build fails on the import.
 *
 * Only what the source states is judged. A tree or an entry this cannot trace to a `getEntry` or
 * `getCollection` imported from `astro:content`, or a `fieldsOf` imported from nuasite, in the same file (a
 * prop, a helper's return value) is left alone. A collection is called undeclared only when the config's
 * `collections` export was read whole, an entry missing only for a `glob()` collection whose files could be
 * listed, and a field undeclared only when the collection's field list is known to be complete. A prop is unknown
 * only when the file declares `Props` itself as a plain list: an interface that extends nothing, or an object type.
 */

import { parse as parseBabel, parseExpression } from '@babel/parser'
import type * as t from '@babel/types'
import { type EditingMode, parseFieldAddress, parsePropAddress } from '@nuasite/cms-types'
import { normalizeBase } from './check-entries.ts'
import type { CheckFinding } from './check.ts'
import { type DeclaredCollection, findLoadedContentConfig, type ParsedConfig, readContentConfig } from './content-config-ast.ts'
import { UnreadableDirectoryError } from './fs/glob.ts'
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
	/** The component's own props, from `propsOf(Astro)`. */
	| { kind: 'props' }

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
/** `const f = fieldsOf(x` inside a template expression, e.g. in a list's callback body; the callee is checked against the imports. */
const INLINE_CALL = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$]*)\s*\(\s*([A-Za-z_$][\w$]*)\s*(,)?/g
/** The parameters of an arrow function: `x =>`, `(x, i) =>`, `({ data }) =>`. */
const ARROW_PARAMETERS = /(\([^()]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]*)?=>/g
/** The parameters of a `function` expression. */
const FUNCTION_PARAMETERS = /\bfunction\b[^(]*\(([^)]*)\)/g
/** The names a declaration inside the expression binds: `const f =`, `let { a, b } =`. */
const LOCAL_DECLARATION = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*|\{[^}]*\}|\[[^\]]*\])/g

/**
 * The field markers of the given `.astro` files, checked against the project's content config. Files that
 * do not parse are skipped: the syntax check reports them.
 */
export async function checkFieldMarkers(fs: CmsFileSystem, sources: MarkerCheckSource[], ports: MarkerCheckPorts): Promise<CheckFinding[]> {
	const uses: MarkerUse[] = []
	const unmarked: UnmarkedText[] = []
	const findings: CheckFinding[] = []
	const propsOfImports: Array<Position & { file: string }> = []
	for (const { file, source } of sources) {
		let root: AstroTemplateNode
		try {
			root = await ports.parseAstro(source)
		} catch {
			continue
		}
		const frontmatter = root.children?.find(node => node.type === 'frontmatter')
		const { scope, names, props, propsOfLine } = frontmatterBindings(frontmatter?.value ?? '')
		if (propsOfLine !== undefined) propsOfImports.push({ file, line: (frontmatter?.position?.start.line ?? 1) + propsOfLine - 1 })
		walk(root, { file, scope, names, props, marked: false, inlineText: true, uses, unmarked, findings })
	}
	if (propsOfImports.length > 0) findings.push(...await oldVersionFindings(fs, propsOfImports))
	if (unmarked.length > 0 && (await editingMode(fs)) === 'mixed') findings.push(...unmarked.map(unmarkedFinding))
	if (uses.length === 0) return findings

	const srcDir = await contentSrcDir(fs)
	const loaded = await findLoadedContentConfig(fs, srcDir)
	// A config the reader cannot read is reported by the content check; judging addresses by nothing would call every one of them wrong.
	if (loaded !== null && !loaded.read) return findings
	const { parsed, declared, partial } = await readContentConfig(fs, new Map(), srcDir)
	if (declared.length === 0) return findings

	const wanted = new Set(uses.filter(use => use.id !== null).map(use => use.collection))
	const project: ProjectCollections = {
		parsed,
		declared: new Set(declared.map(collection => collection.name)),
		partial,
		entryIds: await listEntryIds(fs, declared.filter(collection => wanted.has(collection.name))),
	}
	for (const use of uses) {
		const finding = badFieldFinding(use, project)
		if (finding) findings.push(finding)
	}
	return findings
}

async function editingMode(fs: CmsFileSystem): Promise<EditingMode> {
	return (await parseProjectCmsConfig(fs)).editing ?? 'auto'
}

/** What the content config says about the collections a marker can name. */
interface ProjectCollections {
	/** The collections whose schema the reader could unwrap. */
	parsed: ParsedConfig
	/** Every collection name the config declares, also one whose schema could not be read. */
	declared: ReadonlySet<string>
	/** The `collections` export was not read whole, so a name missing from `declared` may still be declared. */
	partial: boolean
	entryIds: ReadonlyMap<string, ReadonlySet<string>>
}

/**
 * The entry ids of each collection loaded by a `glob()` over a literal base and pattern, as the dev API knows
 * them: the file's path below the base without its extension (`2024/hello`). Astro's own id is the same path
 * slugified, which is taken too. Only the files are listed, nothing is parsed. A collection with another loader,
 * or one whose files cannot all be listed or that lists none, is left out: its ids are unknown here, so none is judged.
 */
async function listEntryIds(fs: CmsFileSystem, collections: DeclaredCollection[]): Promise<Map<string, Set<string>>> {
	const ids = new Map<string, Set<string>>()
	for (const collection of collections) {
		if (collection.loaderBase === undefined) continue
		const patterns = collection.loaderPatterns ?? (collection.loaderPattern === undefined ? [] : [collection.loaderPattern])
		if (patterns.length === 0) continue
		const base = normalizeBase(collection.loaderBase)
		const found = new Set<string>()
		try {
			for (const pattern of patterns) {
				// A negated pattern narrows the others; leaving it out only lists more files, which judges fewer ids.
				if (pattern.startsWith('!')) continue
				for (const file of await fs.glob(base === '.' || base === '' ? pattern : `${base}/${pattern}`)) {
					const id = (base === '.' || base === '' ? file : file.slice(base.length + 1)).replace(/\.[^./]+$/, '')
					found.add(id)
					found.add(id.split('/').map(segment => segment.toLowerCase().replace(/\s+/g, '-')).join('/'))
				}
			}
		} catch (error) {
			if (error instanceof UnreadableDirectoryError) continue
			throw error
		}
		if (found.size > 0) ids.set(collection.name, found)
	}
	return ids
}

function at(position: Position): Position {
	return { ...(position.line === undefined ? {} : { line: position.line }), ...(position.column === undefined ? {} : { column: position.column }) }
}

function badFieldFinding(use: MarkerUse, project: ProjectCollections): CheckFinding | null {
	const base = { severity: 'error' as const, code: 'markers/bad-field', file: use.file, ...at(use) }
	if (!project.declared.has(use.collection)) {
		if (project.partial) return null
		return {
			...base,
			message: `${use.written} names collection "${use.collection}", which the content config does not declare, so saving it fails.`,
		}
	}
	const ids = project.entryIds.get(use.collection)
	if (use.id !== null && ids !== undefined && !ids.has(use.id)) {
		return { ...base, message: `${use.written} names entry "${use.id}", which "${use.collection}" does not hold, so saving it fails.` }
	}
	// A declared collection whose schema the reader could not unwrap: its fields are unknown, so none is judged.
	const collection = project.parsed.get(use.collection)
	const [key] = use.path
	if (!collection || key === undefined || collection.partialFields || collection.fields.length === 0) return null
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

/** The first release and the first pre-release with `propsOf`. */
const PROPS_OF_SINCE = { release: [0, 73, 0], beta: 8 } as const

/** Whether a version has `propsOf`: `null` when it cannot be read. */
function hasPropsOf(version: string): boolean | null {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/.exec(version)
	if (!match) return null
	const { release, beta } = PROPS_OF_SINCE
	for (const [index, wanted] of release.entries()) {
		const own = Number(match[index + 1])
		if (own !== wanted) return own > wanted
	}
	return match[4] === undefined || Number(match[4]) >= beta
}

/** The imports of `propsOf` in a project whose `package.json` asks for a nuasite from before it. A range this cannot read is not judged. */
async function oldVersionFindings(fs: CmsFileSystem, imports: Array<Position & { file: string }>): Promise<CheckFinding[]> {
	let manifest: unknown
	try {
		manifest = JSON.parse(await fs.readFile('package.json'))
	} catch {
		return []
	}
	const listed = ['dependencies', 'devDependencies'].flatMap((field) => {
		const ranges: unknown = typeof manifest === 'object' && manifest !== null ? Reflect.get(manifest, field) : undefined
		return typeof ranges === 'object' && ranges !== null ? Object.entries(ranges) : []
	})
	const since = PROPS_OF_SINCE.release.join('.')
	for (const [name, range] of listed) {
		if (!['@nuasite/nua', '@nuasite/cms', '@nuasite/cms-types'].includes(name) || typeof range !== 'string') continue
		const lowest = range.replace(/^[\^~]/, '')
		if (hasPropsOf(lowest) !== false) continue
		// A range from a pre-release of the first version on also takes that version; what is installed is not known here.
		const canHaveIt = range !== lowest && lowest.startsWith(`${since}-`)
		return imports.map(({ file, line }) => ({
			severity: canHaveIt ? 'warning' : 'error',
			code: 'markers/old-version',
			file,
			...at({ line }),
			message: canHaveIt
				? `propsOf is new in ${since}, and package.json also allows ${name} ${lowest}, which does not have it.`
				: `propsOf is new in ${since}, and package.json asks for ${name} ${range}, so the site's build fails on this import.`,
			hint: `Update ${name} to ^${since}, or write data-nua-prop="#<prop>" on the element without the import.`,
		}))
	}
	return []
}

interface WalkContext {
	file: string
	/** The names in the file's `Props`; `null` when they are not all known. */
	props: ReadonlySet<string> | null
	findings: CheckFinding[]
	scope: Scope
	/** The local names of the functions these rules know, from the file's imports. */
	names: Names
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
		scope = withCallbackBindings(text, scope, context.names)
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
	const checkProp = (prop: string, written: string) => {
		if (!context.props || context.props.has(prop)) return
		context.findings.push({
			severity: 'error',
			code: 'markers/bad-prop',
			file: context.file,
			...position,
			field: prop,
			message: `${written} names "${prop}", which is not a prop of this component, so the element cannot be edited.`,
			hint: `Declare "${prop}" in Props, or mark the prop this element shows.`,
		})
	}

	if (attribute.name === 'data-nua-prop') {
		if (attribute.kind !== 'quoted') return true
		const written = `data-nua-prop="${attribute.value}"`
		const address = parsePropAddress(attribute.value)
		if (address && (address.file === undefined || address.file === context.file.replaceAll('\\', '/'))) {
			checkProp(address.prop, written)
			return true
		}
		context.findings.push({
			severity: 'error',
			code: 'markers/bad-prop',
			file: context.file,
			...position,
			message: address
				? `${written} names another component, so the element cannot be edited.`
				: `${written} is not the address of a prop, so the element cannot be edited.`,
			hint: 'Write data-nua-prop="#<prop>" with a prop of this component.',
		})
		return true
	}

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
		if (!call || call.type !== 'CallExpression' || call.callee.type !== 'Identifier' || context.names.get(call.callee.name) !== 'editable') return false
		const [argument] = call.arguments
		if (!argument || argument.type === 'SpreadElement' || argument.type === 'ArgumentPlaceholder') return true
		const written = `editable(${code.slice(code.indexOf('(') + 1, code.lastIndexOf(')')).trim()})`
		const ref = treePath(argument, context.scope)
		if (ref) record({ ...ref, written })
		const prop = propOf(argument, context.scope)
		if (prop !== null) checkProp(prop, written)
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
		const prop = expression ? propOf(expression, context.scope) : null
		if (prop !== null) {
			checkProp(prop, `field={${attribute.value.trim()}}`)
			return true
		}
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

/** The prop a ref over `propsOf(Astro)` names: `title` of `p.title`, also of `p.title.items[0]` where the prop holds a field tree. */
function propOf(expression: t.Node, scope: Scope): string | null {
	let node: t.Node = expression
	let name: string | null = null
	while (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression' || node.type === 'TSNonNullExpression') {
		if (node.type !== 'TSNonNullExpression') name = propertyName(node)
		node = node.type === 'TSNonNullExpression' ? node.expression : node.object
	}
	return node.type === 'Identifier' && scope.get(node.name)?.kind === 'props' ? name : null
}

/** The prop names a component's own `Props` lists; `null` when the file has none, or one that takes names from elsewhere. */
function declaredProps(body: t.Statement[]): Set<string> | null {
	const names = new Set<string>()
	let isDeclared = false
	for (const statement of body) {
		const declaration = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement
		let members: t.TSTypeElement[]
		if (declaration?.type === 'TSInterfaceDeclaration' && declaration.id.name === 'Props') {
			if (declaration.extends?.length) return null
			members = declaration.body.body
		} else if (declaration?.type === 'TSTypeAliasDeclaration' && declaration.id.name === 'Props') {
			if (declaration.typeAnnotation.type !== 'TSTypeLiteral') return null
			members = declaration.typeAnnotation.members
		} else continue
		isDeclared = true
		for (const member of members) {
			if (member.type !== 'TSPropertySignature' && member.type !== 'TSMethodSignature') return null
			if (member.key.type === 'Identifier' && !member.computed) names.add(member.key.name)
			else if (member.key.type === 'StringLiteral') names.add(member.key.value)
			else return null
		}
	}
	return isDeclared ? names : null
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

/**
 * The scope inside a template expression. Every name the expression declares itself (a callback's parameters, a
 * `const` in a callback body) shadows the frontmatter's, so it is dropped first; then a traced list's `.map()` item
 * and a tree built from it with `fieldsOf` are bound again.
 */
function withCallbackBindings(code: string, scope: Scope, names: Names): Scope {
	const declared = new Set<string>()
	for (const match of code.matchAll(ARROW_PARAMETERS)) identifiersIn(match[1]!, declared)
	for (const match of code.matchAll(FUNCTION_PARAMETERS)) identifiersIn(match[1]!, declared)
	for (const match of code.matchAll(LOCAL_DECLARATION)) identifiersIn(match[1]!, declared)
	const shadowed = [...declared].filter(name => scope.has(name))

	let next: Map<string, Binding> | null = null
	const writable = (): Map<string, Binding> => (next ??= new Map(scope))
	for (const name of shadowed) writable().delete(name)
	for (const match of code.matchAll(MAP_CALLBACK)) {
		const list = scope.get(match[1]!)
		if (list?.kind === 'entries') writable().set(match[2]!, { kind: 'entry', collection: list.collection, id: null })
	}
	for (const match of code.matchAll(INLINE_CALL)) {
		if (names.get(match[2]!) !== 'fieldsOf') continue
		const entry = (next ?? scope).get(match[3]!)
		if (entry?.kind === 'entry') {
			writable().set(match[1]!, { kind: 'tree', collection: entry.collection, id: entry.id, localized: match[4] !== undefined })
		}
	}
	return next ?? scope
}

/** Every identifier in a parameter list or a declaration pattern; a type or a default value adds a name too, which only drops more. */
function identifiersIn(code: string, into: Set<string>): void {
	for (const match of code.matchAll(/[A-Za-z_$][\w$]*/g)) into.add(match[0])
}

/** The functions these rules read, by the name a file imports them under. */
type Known = 'getEntry' | 'getCollection' | 'fieldsOf' | 'propsOf' | 'editable'
type Names = ReadonlyMap<string, Known>

/** Where each function has to come from to be the one these rules know: a site's own `getEntry` may do anything. */
const KNOWN_IMPORTS: Record<Known, ReadonlySet<string>> = {
	getEntry: new Set(['astro:content']),
	getCollection: new Set(['astro:content']),
	fieldsOf: new Set(['@nuasite/cms/fields', '@nuasite/cms', '@nuasite/cms-types']),
	propsOf: new Set(['@nuasite/cms/fields', '@nuasite/cms', '@nuasite/cms-types']),
	editable: new Set(['@nuasite/cms/fields', '@nuasite/cms', '@nuasite/cms-types']),
}

function isKnown(name: string): name is Known {
	return Object.hasOwn(KNOWN_IMPORTS, name)
}

/**
 * What the frontmatter imports and binds: the local names of the {@link Known} functions, and the names bound to
 * an entry (`getEntry`), a list of them (`getCollection`), a tree (`fieldsOf`) or the component's props (`propsOf`).
 * With them the names in its `Props`, and the line `propsOf` is imported on.
 */
function frontmatterBindings(code: string): { scope: Scope; names: Names; props: ReadonlySet<string> | null; propsOfLine?: number } {
	const scope = new Map<string, Binding>()
	const names = new Map<string, Known>()
	let propsOfLine: number | undefined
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
		return { scope, names, props: null }
	}
	for (const statement of file.program.body) {
		if (statement.type !== 'ImportDeclaration' || statement.importKind === 'type') continue
		for (const specifier of statement.specifiers) {
			if (specifier.type !== 'ImportSpecifier' || specifier.importKind === 'type') continue
			const imported = specifier.imported.type === 'Identifier' ? specifier.imported.name : specifier.imported.value
			if (!isKnown(imported) || !KNOWN_IMPORTS[imported].has(statement.source.value)) continue
			names.set(specifier.local.name, imported)
			if (imported === 'propsOf') propsOfLine = specifier.loc?.start.line
		}
	}
	for (const statement of file.program.body) {
		if (statement.type !== 'VariableDeclaration') continue
		for (const declarator of statement.declarations) {
			if (declarator.id.type !== 'Identifier' || !declarator.init) continue
			const binding = bindingOf(declarator.init, scope, names)
			if (binding) scope.set(declarator.id.name, binding)
			// A later `let` reassignment is not followed, so a name declared with `let` is left untraced.
			else scope.delete(declarator.id.name)
			if (statement.kind === 'let') scope.delete(declarator.id.name)
		}
	}
	return { scope, names, props: declaredProps(file.program.body), propsOfLine }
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

function bindingOf(init: t.Node, scope: Scope, names: Names): Binding | null {
	const node = unwrap(init)
	if (node.type !== 'CallExpression' || node.callee.type !== 'Identifier') return null
	const [first, second] = node.arguments
	switch (names.get(node.callee.name)) {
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
			const entry = argument.type === 'Identifier' ? scope.get(argument.name) : bindingOf(argument, scope, names)
			if (entry?.kind !== 'entry') return null
			return { kind: 'tree', collection: entry.collection, id: entry.id, localized: second !== undefined }
		}
		case 'propsOf':
			return first?.type === 'Identifier' && first.name === 'Astro' ? { kind: 'props' } : null
		default:
			return null
	}
}
