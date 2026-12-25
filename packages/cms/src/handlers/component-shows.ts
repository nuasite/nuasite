/**
 * What a component's template always renders. A place in the source found by counting is certain only
 * when no tag can go missing: a missing one could be made up for by an instance from somewhere the
 * count does not see (the content of a collection, a tag chosen while rendering).
 */

import type { Node as AstroNode } from '@astrojs/compiler/types'
import { parse as parseBabel } from '@babel/parser'
import path from 'node:path'
import { getProjectRoot } from '../config.ts'
import { getCachedParsedFile } from '../source-finder/ast-parser.ts'
import { filesBehind } from '../source-finder/collection-reach.ts'
import { projectRelativeSource } from '../source-finder/source-files.ts'
import type { CachedParsedFile } from '../source-finder/types.ts'
import { resolveImportPath } from '../source-finder/variable-extraction.ts'
import { isMarkedTag } from './marked-tag.ts'

/** Elements whose content is not read as elements of the page. */
const OPAQUE = new Set(['script', 'style', 'noscript', 'template', 'textarea', 'title', 'iframe', 'pre'])

export function readTemplate(file: string): Promise<CachedParsedFile | null> {
	return getCachedParsedFile(path.join(getProjectRoot(), file))
}

/** The template a tag of `file` renders, `null` when its import does not lead to one. */
export async function templateOf(parsed: CachedParsedFile, file: string, name: string): Promise<string | null> {
	const binding = parsed.imports.find(({ localName }) => localName === name)
	const resolved = binding ? await resolveImportPath(binding.source, path.join(getProjectRoot(), file)) : null
	return resolved?.endsWith('.astro') ? projectRelativeSource(path.normalize(resolved)) : null
}

const childrenOf = (node: AstroNode): AstroNode[] => 'children' in node ? node.children : []
const has = (node: AstroNode, ...names: string[]) => 'attributes' in node && node.attributes.some(({ name }) => names.includes(name))
const isElement = (node: AstroNode) => node.type === 'element' && node.name !== 'slot'

/** Whether the frontmatter can end the rendering before the template starts. */
function canReturnEarly({ frontmatterContent }: CachedParsedFile): boolean {
	if (!frontmatterContent || !/\breturn\b/.test(frontmatterContent)) return false
	const returns = (node: unknown): boolean => {
		if (Array.isArray(node)) return node.some(returns)
		if (typeof node !== 'object' || node === null || !('type' in node)) return false
		if (node.type === 'ReturnStatement') return true
		if (/Function|ObjectMethod|ClassMethod|ClassPrivateMethod/.test(String(node.type))) return false
		return Object.values(node).some(returns)
	}
	try {
		return returns(parseBabel(frontmatterContent, { sourceType: 'module', plugins: ['typescript'], allowReturnOutsideFunction: true }).program.body)
	} catch {
		return true
	}
}

/** Whether every use of the component shows an element of its own, so that the page has an instance for it. */
export async function alwaysShows(file: string): Promise<boolean> {
	const parsed = file.endsWith('.astro') ? await readTemplate(file) : null
	if (!parsed || canReturnEarly(parsed)) return false
	const shows = (node: AstroNode): boolean => {
		if (isElement(node)) return !OPAQUE.has((node as { name: string }).name)
		return isMarkedTag(parsed, node) || ((node.type === 'root' || node.type === 'fragment') && childrenOf(node).some(shows))
	}
	return shows(parsed.ast)
}

/**
 * Whether what is written inside `around` (tags of `file`, outermost first) always shows, and as
 * something outside of `component`: an instance inside another one of the same component is no instance.
 */
export async function alwaysShowsInside(
	file: string,
	parsed: CachedParsedFile,
	around: AstroNode[],
	component: string,
	seen: readonly string[] = [],
): Promise<boolean> {
	for (const node of around) {
		if (has(node, 'slot', 'set:html', 'set:text', 'server:defer')) return false
		// Inside of `<slot>` is what shows when nothing is given for it.
		if (node.type === 'element' && (node.name === 'slot' || OPAQUE.has(node.name))) return false
		if (node.type !== 'component') continue
		const template = await templateOf(parsed, file, node.name)
		if (!template || template === component || !await alwaysShowsSlot(template, component, [...seen, file])) return false
	}
	return true
}

/** Whether a component always shows what is written between its tags. */
async function alwaysShowsSlot(file: string, component: string, seen: readonly string[]): Promise<boolean> {
	const parsed = seen.includes(file) ? null : await readTemplate(file)
	if (!parsed || canReturnEarly(parsed)) return false
	const slots: AstroNode[][] = []
	const walk = (node: AstroNode, around: AstroNode[]) => {
		if (node.type === 'element' && node.name === 'slot') {
			if (!has(node, 'name', 'slot')) slots.push(around)
		} else if (node.type !== 'expression') {
			for (const child of childrenOf(node)) walk(child, node.type === 'root' ? around : [...around, node])
		}
	}
	walk(parsed.ast, [])
	for (const around of slots) if (await alwaysShowsInside(file, parsed, around, component, seen)) return true
	return false
}

/**
 * Whether one use of the component always shows as one instance at most. A template that repeats its
 * outermost elements, or hands some of them to another component, can show one use as several,
 * which the count would take for several uses.
 */
export async function rendersOnePiece(file: string): Promise<boolean> {
	const parsed = await readTemplate(file)
	if (!parsed?.ast || !file.endsWith('.astro')) return false
	let roots = 0
	let isHandedOver = false
	let isRepeatedInside = false
	const walk = (node: AstroNode, inComponent: boolean, inCallback: boolean) => {
		if (node.type === 'element' || node.type === 'custom-element' || isMarkedTag(parsed, node)) {
			roots++
			isHandedOver ||= inComponent
			isRepeatedInside ||= inCallback
			return
		}
		const children = childrenOf(node)
		const calls = node.type === 'expression' && children.some(child => child.type === 'text' && /=>|\bfunction\b/.test(child.value))
		for (const child of children) walk(child, inComponent || node.type === 'component', inCallback || calls)
	}
	walk(parsed.ast, false, false)
	return !isRepeatedInside && !(isHandedOver && roots > 1)
}

/**
 * Whether a use of the component can show another one amid its own elements: through a slot, or by using
 * itself. What its template renders is then not in the order of the uses. One inside an element of
 * its own is no instance, so only what stands outside of its elements matters.
 */
export async function canHoldItself(file: string): Promise<boolean> {
	const parsed = await readTemplate(file)
	if (!parsed || parsed.content.includes('Astro.slots')) return true
	const holds = async (node: AstroNode): Promise<boolean> => {
		if (isElement(node) || isMarkedTag(parsed, node)) return false
		if (node.type === 'element' || await leadsTo(parsed, file, node)) return true
		for (const child of childrenOf(node)) if (await holds(child)) return true
		return false
	}
	return holds(parsed.ast)
}

/** Whether a tag in the component's own template, wherever it is, can render the component again. */
export async function usesItself(file: string): Promise<boolean> {
	const parsed = await readTemplate(file)
	if (!parsed) return true
	const uses = async (node: AstroNode): Promise<boolean> => {
		if (await leadsTo(parsed, file, node)) return true
		for (const child of childrenOf(node)) if (await uses(child)) return true
		return false
	}
	return uses(parsed.ast)
}

/** Whether `node`, a tag of `file`, renders a component of that file, itself or through others. */
async function leadsTo(parsed: CachedParsedFile, file: string, node: AstroNode): Promise<boolean> {
	if (node.type !== 'component') return false
	if (node.name === 'Astro.self') return true
	const template = await templateOf(parsed, file, node.name)
	return template !== null && (template === file || (await filesBehind([template])).has(file))
}
