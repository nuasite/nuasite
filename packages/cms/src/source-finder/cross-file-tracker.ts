import type { ComponentNode, Node as AstroNode } from '@astrojs/compiler/types'
import path from 'node:path'

import { getProjectRoot } from '../config.ts'
import { projectFiles } from '../project/context.ts'
import { escapeRegex, resolveSourcePath } from '../utils.ts'
import { buildDefinitionPath, parseExpressionPath } from './ast-extractors.ts'
import { getCachedParsedFile } from './ast-parser.ts'
import { collectExpressionText, getTextContent, hasExpressionChild } from './element-finder.ts'
import { extractSimpleStringLiteral, resolveMapChain, wildcardPathToRegexBody } from './search-index.ts'
import { definitionSnippet, extractCompleteTagSnippet, extractOpeningTagSnippet, normalizeText } from './snippet-utils.ts'
import { astroFilesUnder, templateSearchDirs } from './source-files.ts'
import type { CachedParsedFile, ImportInfo, SourceLocation, VariableDefinition } from './types.ts'
import { getExportedDefinitions, resolveImportPath } from './variable-extraction.ts'

/**
 * The places in the source that can hold a value. An edit is written to a place, so a search collects
 * all of them, and only a single one is certain: with several, which one was rendered is not known.
 */
export class Places {
	private readonly byKey = new Map<string, SourceLocation>()

	/** `column` keeps apart two that differ in nothing else, such as the same component twice on a line. */
	add(location: SourceLocation, column = 0): void {
		const key = [location.file, location.line, column, location.variableName].join('|')
		if (!this.byKey.has(key)) this.byKey.set(key, location)
	}

	addAll(others: Places): void {
		for (const [key, location] of others.byKey) if (!this.byKey.has(key)) this.byKey.set(key, location)
	}

	get size(): number {
		return this.byKey.size
	}

	get first(): SourceLocation | undefined {
		return this.byKey.values().next().value
	}

	/** The place when it is the only one. */
	get only(): SourceLocation | undefined {
		return this.byKey.size === 1 ? this.first : undefined
	}
}

/** What is searched for, and where. */
export interface ValueSearch {
	/** Whether a value written in the source is the one that was rendered. */
	holds: (value: string) => boolean
	/** The templates (absolute) whose uses of a component a prop is followed to. */
	templates: readonly string[]
}

/** A search for rendered text, in the `templates` or in every template of the project. */
export async function textSearch(text: string, templates?: readonly string[]): Promise<ValueSearch> {
	const wanted = normalizeText(text)
	return { holds: value => normalizeText(value) === wanted, templates: templates ?? await astroFilesUnder(templateSearchDirs()) }
}

/** Limit of components a prop is followed through, against components that render each other. */
const MAX_DEPTH = 5

/**
 * Where the value of `expression` (a variable or a path like `links[0].href`, as used in `filePath`) is
 * written: in the file itself, in a module it imports, or, for a prop, where the component is used.
 */
export async function expressionPlaces(filePath: string, expression: string, search: ValueSearch): Promise<Places> {
	const found = new Places()
	const exprPath = parseExpressionPath(expression)
	if (exprPath) await collectExpression(filePath, exprPath, search, found, 0)
	return found
}

/**
 * Where the elements `tag` of a template get the text searched for: written in the element, or the value
 * of an expression in it. With `line`, only an element that opens on that line counts.
 */
export async function elementPlaces(filePath: string, tag: string, search: ValueSearch, line?: number): Promise<Places> {
	const found = new Places()
	const cached = await getCachedParsedFile(filePath)
	if (!cached) return found
	const wanted = tag.toLowerCase()
	const expressions: string[] = []
	const visit = (node: AstroNode, parentExpression: AstroNode | null) => {
		const start = node.position?.start
		if ((node.type === 'element' || node.type === 'component') && node.name.toLowerCase() === wanted && (!line || start?.line === line)) {
			if (search.holds(getTextContent(node))) {
				const from = start?.line ?? 0
				found.add({
					file: path.relative(getProjectRoot(), filePath),
					line: from,
					snippet: extractCompleteTagSnippet(cached.lines, from - 1, tag),
					openingTagSnippet: extractOpeningTagSnippet(cached.lines, from - 1, tag),
					type: 'static',
				}, start?.column)
			}
			for (const expression of hasExpressionChild(node).varNames) {
				const mapped = parentExpression && resolveMapChain(collectExpressionText(parentExpression), expression)
				expressions.push(mapped ? `${mapped.arrayPath}[*]${mapped.leafSuffix}` : expression)
			}
		}
		if ('children' in node && Array.isArray(node.children)) {
			for (const child of node.children) visit(child, node.type === 'expression' ? node : parentExpression)
		}
	}
	visit(cached.ast, null)
	for (const expression of new Set(expressions)) await collectExpression(filePath, expression, search, found, 0)
	return found
}

/** Whether the value of `expression` comes from outside the file: a prop or an import. An equal value in the file is then not its source. */
export function comesFromOutside(cached: CachedParsedFile, expression: string): boolean {
	const base = baseOf(expression)
	return base !== undefined && (base === 'Astro' || cached.propAliases.has(base) || cached.imports.some(({ localName }) => localName === base))
}

function baseOf(exprPath: string): string | undefined {
	return exprPath.trim().match(/^\w+/)?.[0]
}

/** The variables some code names, without those only written in a string. */
export function namesIn(code: string): string[] {
	const names = code.replace(/(['"])(?:\\.|(?!\1)[^\\\n])*\1/g, "''").matchAll(/(?<!(?<!\.\.)\.|\w)[A-Za-z_$][\w$]*/g)
	return [...new Set(Array.from(names, ([name]) => name))]
}

function definitionPlace(file: string, lines: string[], def: VariableDefinition): SourceLocation {
	return {
		file: path.relative(getProjectRoot(), file),
		line: def.line,
		snippet: definitionSnippet(lines, def),
		type: 'variable',
		variableName: buildDefinitionPath(def),
		definitionLine: def.line,
	}
}

/** The definitions `exprPath` names. A `[*]` in it, from a `.map()`, stands for any index. */
function definitionsAt(definitions: readonly VariableDefinition[], exprPath: string): VariableDefinition[] {
	const pattern = new RegExp(`^${wildcardPathToRegexBody(exprPath)}$`)
	return definitions.filter(def => pattern.test(buildDefinitionPath(def)))
}

/** `exprPath` may hold the `[*]` of a `.map()`. */
async function collectExpression(filePath: string, exprPath: string, search: ValueSearch, found: Places, depth: number): Promise<void> {
	const base = baseOf(exprPath)
	const cached = await getCachedParsedFile(filePath)
	if (!cached || !base || depth > MAX_DEPTH) return
	const add = (def: VariableDefinition) => {
		if (search.holds(def.value)) found.add(definitionPlace(filePath, cached.lines, def))
	}
	const defined = definitionsAt(cached.variableDefinitions, exprPath)

	const direct = exprPath.match(/^Astro\.props\b/)?.[0]
	const propName = direct ? '...' : cached.propAliases.get(base)
	if (propName !== undefined) {
		const inner = exprPath.slice((direct ?? base).length)
		// `...rest` holds the props that were not named.
		const [name, rest] = propName === '...' ? [inner.match(/^\.(\w+)/)?.[1], inner.replace(/^\.\w+/, '')] : [propName, inner]
		const passed = new Places()
		if (name) await collectProp(filePath, name, rest, search, passed, depth + 1)
		if (passed.size > 0) found.addAll(passed)
		// Nobody passes the value: it is the prop's default.
		else defined.forEach(add)
		return
	}

	const importInfo = cached.imports.find(({ localName }) => localName === base)
	if (defined.length === 0 && importInfo) {
		await collectImported(filePath, importInfo, exprPath, search, found)
		return
	}
	if (defined.length > 0) {
		defined.forEach(add)
		return
	}
	// The base is a loop variable or computed: a property of that name holds the value, in what the base is made from.
	const leaf = exprPath.match(/\w+$/)?.[0]
	const sources = sourceNames(cached, base)
	cached.variableDefinitions.filter(def => def.name === leaf && isNamedIn(sources, def)).forEach(add)
}

/**
 * The variables of a file `name` can have its value from: itself, those its declaration names, and for the
 * variable of a loop those of the list. Empty when it is not known where the name comes from.
 */
function sourceNames(cached: CachedParsedFile, name: string, seen: Set<string> = new Set()): Set<string> {
	if (seen.has(name)) return seen
	const code = cached.content.replace(/(['"])(?:\\.|(?!\1)[^\\\n])*\1/g, "''")
	const declaration = code.match(
		new RegExp(
			`\\b(?:const|let|var)\\s+(?:${name}\\b|[{[][^=]*?\\b${name}\\b[^=]*?[}\\]])[^=]*=([\\s\\S]*?)(?=\\n\\s*(?:const|let|var|import|export|function|type|interface)\\b|\\n---|$)`,
		),
	)
	if (declaration) {
		seen.add(name)
		for (const [used] of (declaration[1] ?? '').matchAll(/(?<![.\w])[A-Za-z_$][\w$]*/g)) {
			if (cached.variableDefinitions.some(def => rootOf(def) === used)) sourceNames(cached, used, seen)
		}
		return seen
	}
	const loops = code.matchAll(
		new RegExp(`(?<![.\\w])(\\w+)(?:\\.\\w+(?:\\([^()]*(?:\\([^()]*\\)[^()]*)*\\))?)*\\.map\\(\\s*\\(?[^()=]*\\b${name}\\b[^()=]*\\)?\\s*=>`, 'g'),
	)
	const lists = new Set(Array.from(loops, match => match[1] ?? ''))
	// Which of several loops the element is in is not known: then all their values have to be in the file.
	const isKnown = (list: string) => cached.variableDefinitions.some(def => rootOf(def) === list)
	if (lists.size > 1 && ![...lists].every(isKnown)) return seen
	for (const list of lists) sourceNames(cached, list, seen)
	return seen
}

const rootOf = (def: VariableDefinition) => baseOf(buildDefinitionPath(def)) ?? ''
const isNamedIn = (names: ReadonlySet<string>, def: VariableDefinition) => names.has(rootOf(def))

async function collectImported(
	fromFile: string,
	{ source, importedName, localName }: ImportInfo,
	exprPath: string,
	search: ValueSearch,
	found: Places,
): Promise<void> {
	const importedFile = await resolveImportPath(source, fromFile)
	if (!importedFile) return
	const definitions = await getExportedDefinitions(importedFile)
	if (definitions.length === 0) return
	// `import { siteConfig as config }`: the module defines `siteConfig`.
	const ownPath = importedName === 'default' ? exprPath : exprPath.replace(new RegExp(`^${escapeRegex(localName)}`), importedName)
	const named = definitionsAt(definitions, ownPath)
	const leaf = exprPath.match(/\w+$/)?.[0]
	const holding = (candidates: VariableDefinition[]) => candidates.filter(def => search.holds(def.value))
	let matching = holding(named)
	if (named.length === 0) {
		matching = holding(definitions.filter(def => def.name === leaf))
		if (matching.length === 0) matching = holding(definitions)
	}
	if (matching.length === 0) return
	const lines = (await projectFiles().readFile(importedFile)).split('\n')
	for (const def of matching) found.add(definitionPlace(importedFile, lines, def))
}

/** Where the uses of a component in `search.templates` get the value of its prop `name` from. `inner` is the path into the prop. */
export async function propPlaces(componentFile: string, name: string, inner: string, search: ValueSearch): Promise<Places> {
	const found = new Places()
	await collectProp(componentFile, name, inner, search, found, 0)
	return found
}

async function collectProp(componentFile: string, name: string, inner: string, search: ValueSearch, found: Places, depth: number): Promise<void> {
	if (depth > MAX_DEPTH) return
	for (const template of search.templates) {
		const cached = await getCachedParsedFile(template)
		if (!cached) continue
		const names = await localNamesOf(componentFile, template, cached)
		if (names.size === 0) continue
		for (const { node, parentExpression } of componentUses(cached.ast)) {
			if (!names.has(node.name)) continue
			for (const attr of node.attributes) {
				if (attr.type !== 'attribute') continue
				if (attr.kind === 'spread') {
					await followPassed(`${attr.name}.${name}`, parentExpression)
				} else if (attr.name === name) {
					const literal = literalValue(attr)
					if (literal === null) await followPassed(attr.kind === 'shorthand' ? name : attr.value, parentExpression)
					else if (inner === '' && search.holds(literal)) addPassed(template, cached, attr, found)
				}
			}
		}

		async function followPassed(expression: string, parentExpression: Parameters<typeof collectExpressionText>[0] | null): Promise<void> {
			const passedPath = parseExpressionPath(expression)
			if (!passedPath) return
			const mapped = parentExpression && resolveMapChain(collectExpressionText(parentExpression), passedPath)
			const from = mapped ? `${mapped.arrayPath}[*]${mapped.leafSuffix}` : passedPath
			await collectExpression(template, from + inner, search, found, depth)
		}
	}
}

/** The uses of components in a template, each with the expression (a `.map()`) it is in. */
function componentUses(ast: AstroNode): Array<{ node: ComponentNode; parentExpression: AstroNode | null }> {
	const uses: Array<{ node: ComponentNode; parentExpression: AstroNode | null }> = []
	const visit = (node: AstroNode, parentExpression: AstroNode | null) => {
		if (node.type === 'component') uses.push({ node, parentExpression })
		if ('children' in node && Array.isArray(node.children)) {
			for (const child of node.children) visit(child, node.type === 'expression' ? node : parentExpression)
		}
	}
	visit(ast, null)
	return uses
}

type PassedAttribute = ReturnType<typeof componentUses>[number]['node']['attributes'][number]

/** The value an attribute spells out, `null` when it is computed. */
function literalValue(attr: PassedAttribute): string | null {
	if (attr.kind === 'quoted') return attr.value
	if (attr.kind === 'expression') return extractSimpleStringLiteral(attr.value)
	if (attr.kind === 'template-literal') return attr.value.includes('${') ? null : attr.value
	return null
}

function addPassed(template: string, { lines }: CachedParsedFile, attr: PassedAttribute, found: Places): void {
	const line = attr.position?.start.line ?? 0
	found.add({
		file: path.relative(getProjectRoot(), template),
		line,
		snippet: invocationSnippet(lines, line),
		type: 'prop',
		variableName: attr.name,
	}, attr.position?.start.column)
}

/** The names a template uses a component under. One imported from elsewhere under the same name is another component. */
async function localNamesOf(componentFile: string, template: string, { imports }: CachedParsedFile): Promise<Set<string>> {
	const componentName = path.basename(componentFile, '.astro')
	const candidates = imports.filter(({ localName, importedName, source }) =>
		localName === componentName || importedName === componentName || path.basename(source, '.astro') === componentName
	)
	if (candidates.length === 0) return new Set([componentName])
	const names = new Set<string>()
	for (const { localName, source } of candidates) {
		const resolved = await resolveImportPath(source, template)
		// What is not a template re-exports the component, or cannot be resolved: the name decides.
		if (!resolved?.endsWith('.astro') || path.normalize(resolved) === path.normalize(componentFile)) names.add(localName)
	}
	return names
}

/** The places that pass the value, spelled out, to a prop of any component. */
export async function passedLiteralPlaces(search: ValueSearch): Promise<Places> {
	const found = new Places()
	for (const template of search.templates) {
		const cached = await getCachedParsedFile(template)
		if (!cached) continue
		for (const { node } of componentUses(cached.ast)) {
			for (const attr of node.attributes) {
				if (attr.type !== 'attribute') continue
				const literal = literalValue(attr)
				if (literal !== null && search.holds(literal)) addPassed(template, cached, attr, found)
			}
		}
	}
	return found
}

/** The source of a component's opening tag from the given line on. */
function invocationSnippet(lines: string[], line: number): string {
	const snippet: string[] = []
	for (const text of lines.slice(line - 1, line + 9)) {
		snippet.push(text)
		if (text.includes('>')) break
	}
	return snippet.join('\n')
}

// ============================================================================
// Attribute Source Location Finding
// ============================================================================

/**
 * Find where the value of a dynamic attribute is written, when that is certain.
 *
 * @param expression - The source expression (e.g., "component.githubUrl")
 * @param resolvedValue - The value from the rendered HTML
 * @param sourceFilePath - The file the attribute is in (relative to project root)
 * @param templates - The templates of the page (absolute) a prop is followed in; every template of the project without it
 */
export async function findAttributeSourceLocation(
	expression: string,
	resolvedValue: string,
	sourceFilePath: string,
	templates?: readonly string[],
): Promise<SourceLocation | undefined> {
	const filePath = resolveSourcePath(sourceFilePath)
	const cached = await getCachedParsedFile(filePath)
	if (!cached || !parseExpressionPath(expression)) return undefined

	const holds = (value: string) => value === resolvedValue
	const places = await expressionPlaces(filePath, expression, { holds, templates: templates ?? await astroFilesUnder(templateSearchDirs()) })
	return (places.size > 0 ? places : equalValues(filePath, cached, [expression], holds)).only
}

/**
 * The definitions of a file that hold the value of `expressions` which could not be followed. None when one
 * takes it from outside the file, or is a variable whose declaration does not name the definition: an equal
 * value under another name is then not its source.
 */
export function equalValues(
	filePath: string,
	cached: CachedParsedFile,
	expressions: readonly string[],
	holds: (value: string) => boolean,
): Places {
	const found = new Places()
	if (expressions.some(expression => comesFromOutside(cached, expression))) return found
	const sources = expressions.map(expression => new Set(namesIn(expression).flatMap(name => [...sourceNames(cached, name)])))
	for (const def of cached.variableDefinitions) {
		if (holds(def.value) && sources.every(names => isNamedIn(names, def))) found.add(definitionPlace(filePath, cached.lines, def))
	}
	return found
}
