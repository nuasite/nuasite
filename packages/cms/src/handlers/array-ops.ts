import { parse as parseBabel } from '@babel/parser'
import type { ManifestWriter } from '../manifest-writer.ts'
import { projectFiles } from '../project/context.ts'
import type { CmsManifest } from '../types.ts'
import { acquireFileLock, escapeRegex, normalizePagePath, resolveAndValidatePath } from '../utils.ts'
import { findFrontmatterEnd, getIndentation, uncertainPlace } from './component-ops.ts'
import { placeComponent, type SeenComponent } from './component-placement.ts'

/**
 * Parse an inline array component name like `__array:varName` or `__array:varName#1`.
 * Returns the variable name and the .map() occurrence index (0-based).
 */
export function parseInlineArrayName(componentName: string): { arrayVarName: string; mapOccurrence: number } | null {
	if (!componentName.startsWith('__array:')) return null
	const rest = componentName.slice('__array:'.length)
	const hashIndex = rest.indexOf('#')
	if (hashIndex < 0) return { arrayVarName: rest, mapOccurrence: 0 }
	const occurrence = Number(rest.slice(hashIndex + 1))
	if (Number.isNaN(occurrence)) return null
	return {
		arrayVarName: rest.slice(0, hashIndex),
		mapOccurrence: occurrence,
	}
}

/**
 * Build a regex pattern string that matches `.map(` calls on variables/properties.
 *
 * Supports simple variables (`{items.map(`) and dotted property paths
 * (`{data.items.map(`, `{Astro.props.items.map(`).
 * Also handles optional chaining (`{items?.map(`).
 *
 * If `varName` is omitted, uses a capture group to match any variable name
 * (captures only the last segment before `.map`).
 */
export function buildMapPattern(varName?: string): string {
	// Allow optional leading dotted path segments (e.g. `Astro.props.`)
	const prefix = '(?:[\\w]+\\.)*'
	const name = varName ? escapeRegex(varName) : '(\\w+)'
	return `\\{${prefix}${name}\\??\\.map\\s*\\(`
}

export interface AddArrayItemRequest extends SeenComponent {
	referenceComponentId: string
	position: 'before' | 'after'
	props: Record<string, unknown>
	meta?: { source: string; url: string }
}

export interface AddArrayItemResponse {
	success: boolean
	message?: string
	sourceFile?: string
	error?: string
}

export interface RemoveArrayItemRequest extends SeenComponent {
	componentId: string
	meta?: { source: string; url: string }
}

export interface RemoveArrayItemResponse {
	success: boolean
	message?: string
	sourceFile?: string
	error?: string
}

/**
 * Scan backwards from a component invocation line to find a `.map(` pattern
 * and extract the array variable name.
 *
 * Looks for patterns like:
 *   {packages.map((pkg) => <PackageCard {...pkg} />)}
 *   {items.map(item => (
 */
export function detectArrayPattern(
	lines: string[],
	invocationLineIndex: number,
): { arrayVarName: string; mapLineIndex: number } | null {
	// Search up to 5 lines above (the `.map(` may be on the same line or a few lines above)
	const searchStart = Math.max(0, invocationLineIndex - 5)
	for (let i = invocationLineIndex; i >= searchStart; i--) {
		const line = lines[i]!
		const match = line.match(new RegExp(buildMapPattern()))
		if (match) {
			return { arrayVarName: match[1]!, mapLineIndex: i }
		}
	}
	return null
}

export interface ArrayElementBounds {
	startLine: number
	endLine: number
}

/**
 * Parse frontmatter with Babel, walk the AST to find the array variable declaration,
 * and return the line bounds of each element.
 *
 * @param frontmatterContent - The raw frontmatter code (between --- delimiters)
 * @param frontmatterStartLine - The 0-indexed line where frontmatter content starts in the file
 *                                (line after the opening `---`)
 * @param arrayVarName - The variable name of the array to find
 */
export function findArrayDeclaration(
	frontmatterContent: string,
	frontmatterStartLine: number,
	arrayVarName: string,
): ArrayElementBounds[] | null {
	let ast: ReturnType<typeof parseBabel>
	try {
		ast = parseBabel(frontmatterContent, {
			sourceType: 'module',
			plugins: ['typescript'],
			errorRecovery: true,
		})
	} catch {
		return null
	}

	// Walk the top-level statements to find the array declaration
	for (const node of ast.program.body) {
		// Handle: const foo = [...]
		if (node.type === 'VariableDeclaration') {
			for (const decl of node.declarations) {
				if (
					decl.id.type === 'Identifier'
					&& decl.id.name === arrayVarName
					&& decl.init?.type === 'ArrayExpression'
				) {
					return extractElementBounds(decl.init.elements, frontmatterStartLine)
				}
			}
		}
		// Handle: export const foo = [...]
		if (node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'VariableDeclaration') {
			for (const decl of node.declaration.declarations) {
				if (
					decl.id.type === 'Identifier'
					&& decl.id.name === arrayVarName
					&& decl.init?.type === 'ArrayExpression'
				) {
					return extractElementBounds(decl.init.elements, frontmatterStartLine)
				}
			}
		}
	}

	return null
}

function extractElementBounds(
	elements: any[],
	frontmatterStartLine: number,
): ArrayElementBounds[] {
	const bounds: ArrayElementBounds[] = []
	for (const el of elements) {
		if (el?.loc && el.type !== 'SpreadElement') {
			bounds.push({
				// Babel loc is 1-indexed; convert to 0-indexed file lines
				startLine: el.loc.start.line - 1 + frontmatterStartLine,
				endLine: el.loc.end.line - 1 + frontmatterStartLine,
			})
		}
	}
	return bounds
}

/**
 * Extract property values from a specific array element in the frontmatter.
 *
 * Parses the frontmatter code with Babel, finds the array variable declaration,
 * and returns the property values from the element at the given index.
 * Used to resolve spread props for array-rendered components (e.g. `{...item}`).
 */
export function extractArrayElementProps(
	frontmatterContent: string,
	arrayVarName: string,
	elementIndex: number,
): Record<string, any> | null {
	let ast: ReturnType<typeof parseBabel>
	try {
		ast = parseBabel(frontmatterContent, {
			sourceType: 'module',
			plugins: ['typescript'],
			errorRecovery: true,
		})
	} catch {
		return null
	}

	for (const node of ast.program.body) {
		const arrayExpr = findArrayExpression(node, arrayVarName)
		if (arrayExpr && elementIndex < arrayExpr.elements.length) {
			const element = arrayExpr.elements[elementIndex]
			if (element?.type === 'ObjectExpression') {
				return extractObjectValues(element, frontmatterContent)
			}
		}
	}

	return null
}

function findArrayExpression(node: any, varName: string): any | null {
	if (node.type === 'VariableDeclaration') {
		for (const decl of node.declarations) {
			if (
				decl.id.type === 'Identifier'
				&& decl.id.name === varName
				&& decl.init?.type === 'ArrayExpression'
			) {
				return decl.init
			}
		}
	}
	if (node.type === 'ExportNamedDeclaration' && node.declaration?.type === 'VariableDeclaration') {
		for (const decl of node.declaration.declarations) {
			if (
				decl.id.type === 'Identifier'
				&& decl.id.name === varName
				&& decl.init?.type === 'ArrayExpression'
			) {
				return decl.init
			}
		}
	}
	return null
}

function extractObjectValues(node: any, source: string): Record<string, any> {
	const props: Record<string, any> = {}
	for (const prop of node.properties) {
		if (prop.type !== 'ObjectProperty') continue
		const key = prop.key.type === 'Identifier' ? prop.key.name : prop.key.value
		if (!key) continue
		props[key] = extractAstValue(prop.value, source)
	}
	return props
}

function extractAstValue(node: any, source: string): any {
	switch (node.type) {
		case 'StringLiteral':
			return node.value
		case 'NumericLiteral':
			return node.value
		case 'BooleanLiteral':
			return node.value
		case 'NullLiteral':
			return null
		case 'TemplateLiteral':
			if (node.expressions.length === 0 && node.quasis.length === 1) {
				return node.quasis[0].value.cooked
			}
			return source.slice(node.start, node.end)
		case 'ArrayExpression':
			return node.elements.map((el: any) => el ? extractAstValue(el, source) : null)
		case 'ObjectExpression':
			return extractObjectValues(node, source)
		case 'UnaryExpression':
			if (node.operator === '-' && node.argument.type === 'NumericLiteral') {
				return -node.argument.value
			}
			return source.slice(node.start, node.end)
		default:
			return source.slice(node.start, node.end)
	}
}

/**
 * The items of the array `name` that the frontmatter of `content` spells out, when the array the page
 * maps is that very list: nothing spread into it, no gap, nothing else in the frontmatter changing it.
 * Items are added and removed as whole lines, so none may share a line with another or with a bracket.
 */
export function findPlainArray(content: string, name: string): ArrayElementBounds[] | null {
	const lines = content.split('\n')
	const end = findFrontmatterEnd(lines)
	if (end === 0) return null
	const frontmatter = lines.slice(1, end - 1).join('\n')
	const word = `(?<![\\w$.])${escapeRegex(name)}`
	const isChanged = new RegExp(
		`${word}\\s*(?:\\??\\.\\s*(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|length\\s*=[^=])\\b|=[^=>]|\\[[^\\]]*\\]\\s*=[^=])`,
	)
	const declaration = new RegExp(`\\b(?:const|let|var)\\s+${escapeRegex(name)}\\b[^=]*=`)
	if (isChanged.test(frontmatter.replace(declaration, ''))) return null

	let array
	try {
		const ast = parseBabel(frontmatter, { sourceType: 'module', plugins: ['typescript'], errorRecovery: true })
		array = ast.program.body.map(node => findArrayExpression(node, name)).find(Boolean)
	} catch {
		return null
	}
	if (!array || array.elements.length === 0 || array.elements.some((el: any) => !el || el.type === 'SpreadElement')) return null
	const items = extractElementBounds(array.elements, 1)
	// The line of `[` before the first item, and of `]` after the last (Babel's lines are 1-based, the frontmatter starts on the second line).
	let before = array.loc.start.line
	for (const item of items) {
		if (item.startLine <= before) return null
		before = item.endLine
	}
	return array.loc.end.line > before ? items : null
}

export async function handleRemoveArrayItem(
	request: RemoveArrayItemRequest,
	manifestWriter: ManifestWriter,
): Promise<RemoveArrayItemResponse> {
	const { componentId, meta } = request

	if (!meta?.url) {
		return { success: false, error: 'Page URL is required in meta' }
	}

	const pagePath = normalizePagePath(meta.url)
	const pageData = manifestWriter.getPageManifest(pagePath)
	if (!pageData) {
		return { success: false, error: 'Page manifest not found' }
	}

	const manifest: CmsManifest = {
		entries: pageData.entries,
		components: pageData.components,
		componentDefinitions: manifestWriter.getComponentDefinitions(),
	}

	const component = manifest.components[componentId]
	if (!component) {
		return { success: false, error: `Component '${componentId}' not found in manifest` }
	}

	try {
		const place = await placeComponent(manifest.components, componentId, pagePath, request)
		if (place?.kind !== 'array-item') return { success: false, error: uncertainPlace(component) }

		const arrayIndex = place.index
		const fullPath = resolveAndValidatePath(place.file)

		const release = await acquireFileLock(fullPath)
		try {
			const freshContent = await projectFiles().readFile(fullPath)
			if (freshContent !== place.content) return { success: false, error: uncertainPlace(component) }
			const freshLines = freshContent.split('\n')

			const bounds = place.items[arrayIndex]!
			const removeStart = bounds.startLine
			let removeEnd = bounds.endLine

			// Check line after removeEnd for a blank separator line (only between elements, not at start)
			if (removeStart > 0 && removeEnd + 1 < freshLines.length && freshLines[removeEnd + 1]!.trim() === '') {
				removeEnd++
			}

			// Remove the element lines
			freshLines.splice(removeStart, removeEnd - removeStart + 1)

			// Clean up: if the previous element now ends with a trailing comma
			// and there's a closing bracket right after, remove the comma
			if (removeStart > 0 && removeStart <= freshLines.length) {
				const prevLine = freshLines[removeStart - 1]!
				const nextLine = freshLines[removeStart]
				if (nextLine?.trim().startsWith(']') && prevLine.trimEnd().endsWith(',')) {
					freshLines[removeStart - 1] = prevLine.replace(/,\s*$/, '')
				}
			}

			await projectFiles().writeFile(fullPath, freshLines.join('\n'))

			return {
				success: true,
				message: `Successfully removed array item (${component.componentName} at index ${arrayIndex})`,
				sourceFile: place.file,
			}
		} finally {
			release()
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { success: false, error: message }
	}
}

export async function handleAddArrayItem(
	request: AddArrayItemRequest,
	manifestWriter: ManifestWriter,
): Promise<AddArrayItemResponse> {
	const { referenceComponentId, position, props, meta } = request

	if (!meta?.url) {
		return { success: false, error: 'Page URL is required in meta' }
	}

	const pagePath = normalizePagePath(meta.url)
	const pageData = manifestWriter.getPageManifest(pagePath)
	if (!pageData) {
		return { success: false, error: 'Page manifest not found' }
	}

	const manifest: CmsManifest = {
		entries: pageData.entries,
		components: pageData.components,
		componentDefinitions: manifestWriter.getComponentDefinitions(),
	}

	const referenceComponent = manifest.components[referenceComponentId]
	if (!referenceComponent) {
		return { success: false, error: `Reference component '${referenceComponentId}' not found in manifest` }
	}

	try {
		const place = await placeComponent(manifest.components, referenceComponentId, pagePath, request)
		if (place?.kind !== 'array-item') return { success: false, error: uncertainPlace(referenceComponent) }

		const arrayIndex = place.index
		const fullPath = resolveAndValidatePath(place.file)

		const release = await acquireFileLock(fullPath)
		try {
			const freshContent = await projectFiles().readFile(fullPath)
			if (freshContent !== place.content) return { success: false, error: uncertainPlace(referenceComponent) }
			const freshLines = freshContent.split('\n')
			const freshBounds = place.items

			const refBounds = freshBounds[arrayIndex]!

			// Generate JS object literal from props
			const newElement = generateObjectLiteral(props)

			// Get indentation from the reference element
			const indentation = getIndentation(freshLines[refBounds.startLine]!)

			// Indent the new element
			const indentedLines = newElement
				.split('\n')
				.map((line, i) => {
					if (i === 0) return indentation + line
					if (line.trim()) return indentation + line
					return line
				})
				.join('\n')

			if (position === 'before') {
				// Insert before the reference element
				const insertLine = refBounds.startLine
				freshLines.splice(insertLine, 0, ...(indentedLines + ',').split('\n'))
			} else {
				// Insert after the reference element
				const insertLine = refBounds.endLine + 1
				// Ensure the reference element has a trailing comma
				const refEndLine = freshLines[refBounds.endLine]!
				if (!refEndLine.trimEnd().endsWith(',')) {
					freshLines[refBounds.endLine] = refEndLine.replace(/(\s*)$/, ',$1')
				}
				freshLines.splice(insertLine, 0, ...(indentedLines + ',').split('\n'))
			}

			// Clean up trailing comma before closing bracket
			// Search forward from the last element to find this array's closing ]
			// The insertion always happens within the array, so the ] shifts by addedLineCount
			const lastEl = freshBounds[freshBounds.length - 1]!
			const addedLineCount = indentedLines.split('\n').length
			const closingSearchStart = lastEl.endLine + addedLineCount + 1
			for (let i = closingSearchStart; i < closingSearchStart + 5 && i < freshLines.length; i++) {
				if (freshLines[i]!.trim().startsWith(']')) {
					const prev = freshLines[i - 1]
					if (prev?.trimEnd().endsWith(',')) {
						freshLines[i - 1] = prev.replace(/,(\s*)$/, '$1')
					}
					break
				}
			}

			await projectFiles().writeFile(fullPath, freshLines.join('\n'))

			return {
				success: true,
				message: `Successfully added array item ${position} index ${arrayIndex}`,
				sourceFile: place.file,
			}
		} finally {
			release()
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { success: false, error: message }
	}
}

/**
 * Generate a JavaScript object literal string from props.
 * Example: { name: 'Components', slug: 'components' }
 */
export function generateObjectLiteral(props: Record<string, unknown>): string {
	const entries = Object.entries(props)
	if (entries.length === 0) return '{}'

	const parts = entries.map(([key, value]) => {
		const safeKey = /^[a-zA-Z_$]\w*$/.test(key) ? key : `'${key}'`
		return `${safeKey}: ${formatValue(value)}`
	})

	if (parts.length <= 3 && parts.join(', ').length < 60) {
		return `{ ${parts.join(', ')} }`
	}

	return `{\n\t${parts.join(',\n\t')},\n}`
}

function formatValue(value: unknown): string {
	if (typeof value === 'string') return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
	if (typeof value === 'number' || typeof value === 'boolean') return String(value)
	if (value === null) return 'null'
	if (value === undefined) return 'undefined'
	if (Array.isArray(value)) return `[${value.map(formatValue).join(', ')}]`
	if (typeof value === 'object') return generateObjectLiteral(value as Record<string, unknown>)
	return String(value)
}
