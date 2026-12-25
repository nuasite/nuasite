import path from 'node:path'
import { getProjectRoot } from '../config.ts'
import type { ManifestWriter } from '../manifest-writer.ts'
import { projectFiles } from '../project/context.ts'
import type { CmsManifest, ComponentDefinition, ComponentInstance } from '../types.ts'
import { acquireFileLock, escapeHtml, escapeRegex, normalizePagePath, relativeImportPath, resolveAndValidatePath } from '../utils.ts'
import { placeComponent, type SeenComponent } from './component-placement.ts'
import { lineEnd, lineOf } from './element-span.ts'

export type InsertPosition = 'before' | 'after'

export interface InsertComponentRequest extends SeenComponent {
	position: InsertPosition
	referenceComponentId: string
	componentName: string
	props: Record<string, unknown>
	meta?: { source: string; url: string }
}

export interface InsertComponentResponse {
	success: boolean
	message?: string
	sourceFile?: string
	error?: string
}

export interface RemoveComponentRequest extends SeenComponent {
	componentId: string
	meta?: { source: string; url: string }
}

export interface RemoveComponentResponse {
	success: boolean
	message?: string
	sourceFile?: string
	error?: string
}

export async function handleInsertComponent(
	request: InsertComponentRequest,
	manifestWriter: ManifestWriter,
): Promise<InsertComponentResponse> {
	const { position, referenceComponentId, componentName, props, meta } = request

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

	// Find the reference component
	const referenceComponent = manifest.components[referenceComponentId]
	if (!referenceComponent) {
		return { success: false, error: `Reference component '${referenceComponentId}' not found in manifest` }
	}

	// Get component definition
	const componentDef = manifest.componentDefinitions[componentName]
	if (!componentDef) {
		return { success: false, error: `Component definition '${componentName}' not found in manifest` }
	}

	try {
		const place = await placeComponent(manifest.components, referenceComponentId, pagePath, request)
		if (place?.kind !== 'tag') return { success: false, error: uncertainPlace(referenceComponent) }

		const filePath = place.file
		const fullPath = resolveAndValidatePath(filePath)
		const release = await acquireFileLock(fullPath)
		try {
			const content = await projectFiles().readFile(fullPath)
			if (content !== place.content) return { success: false, error: uncertainPlace(referenceComponent) }

			const newComponentJsx = generateComponentJsx(componentName, props, componentDef)
			const { start, end, isAlone } = tagBounds(content, place)
			const at = position === 'before' ? start : end
			const separator = isAlone ? `\n${getIndentation(content.slice(content.lastIndexOf('\n', start - 1) + 1))}` : ''
			const inserted = position === 'before' ? newComponentJsx + separator : separator + newComponentJsx
			const lines = (content.slice(0, at) + inserted + content.slice(at)).split('\n')

			// Ensure the component is imported in the frontmatter
			ensureComponentImport(lines, componentName, componentDef.file, filePath)

			await projectFiles().writeFile(fullPath, lines.join('\n'))

			return {
				success: true,
				message: `Successfully inserted ${componentName} ${position} ${referenceComponent.componentName}`,
				sourceFile: filePath,
			}
		} finally {
			release()
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { success: false, error: message }
	}
}

export async function handleRemoveComponent(
	request: RemoveComponentRequest,
	manifestWriter: ManifestWriter,
): Promise<RemoveComponentResponse> {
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
		if (place?.kind !== 'tag') return { success: false, error: uncertainPlace(component) }

		const filePath = place.file
		const fullPath = resolveAndValidatePath(filePath)
		const release = await acquireFileLock(fullPath)
		try {
			const content = await projectFiles().readFile(fullPath)
			if (content !== place.content) return { success: false, error: uncertainPlace(component) }

			const { start, end, isAlone } = tagBounds(content, place)
			if (isAlone) {
				const lines = content.split('\n')
				const startLine = lineOf(content, start) - 1
				const endLine = lineOf(content, end) - 1
				const isBlankAfter = lines[endLine + 1]?.trim() === ''
				lines.splice(startLine, endLine - startLine + (isBlankAfter ? 2 : 1))
				await projectFiles().writeFile(fullPath, lines.join('\n'))
			} else {
				await projectFiles().writeFile(fullPath, content.slice(0, start) + content.slice(end))
			}

			return {
				success: true,
				message: `Successfully removed ${component.componentName} component`,
				sourceFile: filePath,
			}
		} finally {
			release()
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		return { success: false, error: message }
	}
}

// --- Helper functions ported from CmsComponentHandler ---

/** A tag's offsets, and whether nothing else is on the lines it is written on. */
function tagBounds(content: string, { start, end }: { start: number; end: number }): { start: number; end: number; isAlone: boolean } {
	const before = content.slice(content.lastIndexOf('\n', start - 1) + 1, start)
	const after = content.slice(end, lineEnd(content, end))
	return { start, end, isAlone: before.trim() === '' && after.trim() === '' }
}

/** Why a component cannot be removed or get a neighbour. */
export function uncertainPlace({ componentName }: ComponentInstance): string {
	return `It is not certain which place in the source renders this ${componentName}, so nothing was changed. Reload the page and try again, or edit the source`
}

export function getPageFileCandidates(pageUrl: string): string[] {
	let pathname: string
	try {
		const url = new URL(pageUrl)
		pathname = url.pathname
	} catch {
		pathname = pageUrl.split('?')[0]?.split('#')[0] ?? '/'
	}

	if (pathname.length > 1 && pathname.endsWith('/')) {
		pathname = pathname.slice(0, -1)
	}

	if (pathname === '/' || pathname === '') {
		return ['src/pages/index.astro', 'src/pages/index.mdx', 'src/pages/index.md']
	}

	const p = pathname.slice(1)
	return [
		`src/pages/${p}.astro`,
		`src/pages/${p}/index.astro`,
		`src/pages/${p}.mdx`,
		`src/pages/${p}/index.mdx`,
		`src/pages/${p}.md`,
		`src/pages/${p}/index.md`,
	]
}

/**
 * The line of the component's tag to read its props from, to show them. Past the last tag it is the
 * first one (a loop renders one tag many times), so it never says where to write: see `component-placement.ts`.
 */
export function findComponentInvocationLine(
	lines: string[],
	componentName: string,
	occurrenceIndex: number,
): number {
	const pattern = new RegExp(`<${escapeRegex(componentName)}(?:\\s|>|/>|$)`)
	// Skip frontmatter section in .astro/.mdx files (code between --- delimiters)
	const startLine = findFrontmatterEnd(lines)
	let found = 0
	for (let i = startLine; i < lines.length; i++) {
		if (pattern.test(lines[i]!)) {
			if (found === occurrenceIndex) return i
			found++
		}
	}
	return found > 0 ? findComponentInvocationLine(lines, componentName, 0) : -1
}

/**
 * Find the line index after the frontmatter block (--- ... ---).
 * Returns 0 if no frontmatter is found.
 */
export function findFrontmatterEnd(lines: string[]): number {
	if (lines.length === 0 || lines[0]!.trim() !== '---') return 0
	for (let i = 1; i < lines.length; i++) {
		if (lines[i]!.trim() === '---') return i + 1
	}
	return 0
}

function generateComponentJsx(
	componentName: string,
	props: Record<string, unknown>,
	_definition: ComponentDefinition,
): string {
	const propsString = Object.entries(props)
		.map(([key, value]) => {
			if (typeof value === 'string') {
				return `${key}="${escapeHtml(value)}"`
			}
			if (typeof value === 'boolean') {
				return value ? key : `${key}={false}`
			}
			if (typeof value === 'number') {
				return `${key}={${value}}`
			}
			return `${key}={${JSON.stringify(value)}}`
		})
		.join(' ')

	if (propsString) {
		return `<${componentName} ${propsString} />`
	}
	return `<${componentName} />`
}

export function getIndentation(line: string): string {
	const match = line.match(/^(\s*)/)
	return match ? match[1]! : ''
}

export function normalizeFilePath(p: string): string {
	if (!p.startsWith('/')) return p
	// Absolute filesystem paths (e.g. /Users/.../src/pages/index.astro) must stay intact
	const projectRoot = path.resolve(getProjectRoot())
	if (p.startsWith(projectRoot)) return p
	// Project-relative paths with a leading slash (e.g. /src/pages/...) → strip it
	return p.slice(1)
}

/**
 * Extract prop values from a component invocation in source code.
 * Parses the opening JSX tag starting at `lineIndex` and returns a map of prop names to values.
 */
export function extractPropsFromSource(
	lines: string[],
	lineIndex: number,
	componentName: string,
): Record<string, any> {
	// Accumulate lines until we have the complete opening tag
	let text = ''
	for (let i = lineIndex; i < lines.length; i++) {
		text += (i > lineIndex ? '\n' : '') + lines[i]!
		if (findOpeningTagEnd(text) >= 0) break
	}
	return parseOpeningTagProps(text, componentName)
}

/**
 * Find the position of `>` or `/>` that closes the opening tag,
 * correctly skipping over braces and string literals.
 * Returns -1 if the tag end is not found.
 */
function findOpeningTagEnd(text: string): number {
	let braceDepth = 0
	let inStr: string | null = null
	let pastTagName = false

	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!

		if (!pastTagName) {
			if (ch === '<') {
				// Skip past `<ComponentName`
				while (i < text.length && !/\s|\/|>/.test(text[i + 1] ?? '')) i++
				pastTagName = true
			}
			continue
		}

		if (inStr) {
			if (ch === '\\') {
				i++
				continue
			}
			if (ch === inStr) inStr = null
			continue
		}

		if (ch === '"' || ch === "'" || ch === '`') {
			inStr = ch
			continue
		}
		if (ch === '{') {
			braceDepth++
			continue
		}
		if (ch === '}') {
			braceDepth--
			continue
		}

		if (braceDepth === 0) {
			if (ch === '/' && text[i + 1] === '>') return i + 1
			if (ch === '>') return i
		}
	}

	return -1
}

/**
 * Parse JSX props from an opening tag string like `<Comp foo="bar" count={3} active />`.
 */
function parseOpeningTagProps(text: string, componentName: string): Record<string, any> {
	const props: Record<string, any> = {}

	// Find <ComponentName and skip past it
	const tagIdx = text.indexOf('<' + componentName)
	if (tagIdx < 0) return props

	let pos = tagIdx + 1 + componentName.length

	while (pos < text.length) {
		// Skip whitespace
		while (pos < text.length && /\s/.test(text[pos]!)) pos++

		// End of tag?
		if (pos >= text.length || text[pos] === '>' || text[pos] === '/') break

		// Spread: {...expr} — skip it
		if (text[pos] === '{') {
			pos = skipBracedBlock(text, pos)
			continue
		}

		// Parse attribute name
		const nameStart = pos
		while (pos < text.length && /[\w\-:.]/.test(text[pos]!)) pos++
		const name = text.slice(nameStart, pos)
		if (!name) {
			pos++
			continue
		}

		// Skip whitespace
		while (pos < text.length && /\s/.test(text[pos]!)) pos++

		// No `=` means boolean shorthand
		if (text[pos] !== '=') {
			props[name] = true
			continue
		}
		pos++ // skip =

		// Skip whitespace
		while (pos < text.length && /\s/.test(text[pos]!)) pos++

		const ch = text[pos]
		if (ch === '"' || ch === "'") {
			// Quoted string: prop="value" or prop='value'
			pos++
			const start = pos
			while (pos < text.length && text[pos] !== ch) {
				if (text[pos] === '\\') pos++
				pos++
			}
			props[name] = text.slice(start, pos)
			pos++ // skip closing quote
		} else if (ch === '{') {
			// JSX expression: prop={...}
			const inner = extractBracedContent(text, pos)
			pos = skipBracedBlock(text, pos)

			const trimmed = inner.trim()
			if (trimmed === 'true') props[name] = true
			else if (trimmed === 'false') props[name] = false
			else if (/^-?\d+(\.\d+)?$/.test(trimmed)) props[name] = Number(trimmed)
			else if (
				(trimmed.startsWith('"') && trimmed.endsWith('"'))
				|| (trimmed.startsWith("'") && trimmed.endsWith("'"))
			) {
				props[name] = trimmed.slice(1, -1)
			} else if (trimmed.startsWith('`') && trimmed.endsWith('`')) {
				props[name] = trimmed.slice(1, -1)
			} else {
				props[name] = trimmed // raw expression
			}
		}
	}

	return props
}

/** Skip past a balanced `{ ... }` block, handling nested braces and string literals. */
function skipBracedBlock(text: string, pos: number): number {
	let depth = 0
	let inStr: string | null = null
	while (pos < text.length) {
		const ch = text[pos]!
		if (inStr) {
			if (ch === '\\') {
				pos += 2
				continue
			}
			if (ch === inStr) inStr = null
		} else {
			if (ch === '{') depth++
			else if (ch === '}') {
				depth--
				if (depth === 0) return pos + 1
			} else if (ch === '"' || ch === "'" || ch === '`') inStr = ch
		}
		pos++
	}
	return pos
}

/** Extract the text content between `{` and its matching `}`. */
function extractBracedContent(text: string, pos: number): string {
	const start = pos + 1
	const end = skipBracedBlock(text, pos) - 1
	return text.slice(start, end)
}

/**
 * Ensure the component has an import statement in the file's frontmatter.
 * If the component is already imported, this is a no-op.
 * Mutates the `lines` array in place.
 */
export function ensureComponentImport(
	lines: string[],
	componentName: string,
	componentFile: string,
	targetFile: string,
): void {
	// Check if the component is already imported anywhere in the frontmatter
	const importPattern = new RegExp(
		`import\\s+${escapeRegex(componentName)}\\s+from\\s+['"]`,
	)

	const frontmatterEnd = findFrontmatterEnd(lines)

	// Scan frontmatter for existing import
	for (let i = 0; i < frontmatterEnd; i++) {
		if (importPattern.test(lines[i]!)) {
			return // Already imported
		}
	}

	const importStatement = `import ${componentName} from '${relativeImportPath(targetFile, componentFile)}'`

	if (frontmatterEnd > 0) {
		// Has frontmatter — insert import before the closing ---
		// Find the last import line or insert right after opening ---
		let insertAt = 1 // After opening ---
		for (let i = 1; i < frontmatterEnd - 1; i++) {
			if (/^\s*import\s/.test(lines[i]!)) {
				insertAt = i + 1
			}
		}
		lines.splice(insertAt, 0, importStatement)
	} else {
		// No frontmatter — create one at the top
		lines.splice(0, 0, '---', importStatement, '---')
	}
}
