/**
 * Where in the source a component on the page is written, so it can be removed or get a neighbour.
 *
 * The rendered page does not say it: it says which file an element comes from, not which of the
 * component's tags rendered it. The place is worked out by counting, and is certain only when the
 * page shows exactly as many instances as the tags in the source must render. In every other case
 * there is no placement: the editor offers no action, and the server refuses one.
 */

import type { Node as AstroNode } from '@astrojs/compiler/types'
import path from 'node:path'
import { getProjectRoot } from '../config.ts'
import { getCachedParsedFile } from '../source-finder/ast-parser.ts'
import { filesBehind } from '../source-finder/collection-reach.ts'
import { pageRouteFile, projectRelativeSource } from '../source-finder/source-files.ts'
import type { CachedParsedFile } from '../source-finder/types.ts'
import { resolveImportPath } from '../source-finder/variable-extraction.ts'
import type { ComponentInstance } from '../types.ts'
import { escapeRegex, generateSourceHash } from '../utils.ts'
import { type ArrayElementBounds, findPlainArray, parseInlineArrayName } from './array-ops.ts'
import { findElements, lineOf } from './element-span.ts'

export type ComponentPlacement =
	& {
		file: string
		content: string
		/** The instance whose template it is in, when that is a component's. */
		parentId?: string
	}
	& (
		/** Written as a tag of its own, between these offsets. */
		| { kind: 'tag'; start: number; end: number }
		/** Rendered by a `.map()` over an array the file spells out: the `index`th of `items`. */
		| { kind: 'array-item'; arrayName: string; items: ArrayElementBounds[]; index: number }
	)

/** The placements of a page's components, by ID; one missing here has no certain place. */
export async function placeComponents(
	components: Record<string, ComponentInstance>,
	pagePath: string,
): Promise<Map<string, ComponentPlacement>> {
	const placements = new Map<string, ComponentPlacement>()
	const instances = Object.values(components)
	if (instances.length === 0) return placements

	const place = (group: ComponentInstance[], at: (index: number) => ComponentPlacement | null) => {
		group.forEach((instance, i) => {
			const placement = at(i)
			if (placement) placements.set(instance.id, placement)
		})
	}

	for (const group of groupBy(instances.filter(c => c.isInlineArray), c => `${c.componentName}\0${c.invocationSourcePath ?? ''}`)) {
		const items = await inlineArrayItems(group[0]!)
		if (!items || !isRepeated(group.length, items.items.length, instancesOf(instances, items.file).length)) continue
		place(group, i => ({ ...items, index: i % items.items.length }))
	}

	const named = instances.filter(c => !c.isInlineArray)
	const files = named.length > 0 ? await pageTemplates(instances, pagePath) : null
	for (const group of groupBy(named, c => projectRelativeSource(c.sourcePath))) {
		const uses = await usesOf(group[0]!, files)
		const isOnePiece = await rendersOnePiece(group[0]!.sourcePath)
		const placeIn = async (file: string, found: ComponentUse[], shown: ComponentInstance[]) => {
			const slots = await slotsOf(file, found)
			const hosts = instancesOf(instances, file)
			if (!slots || !isRepeated(shown.length, slots.length, hosts.length)) return
			if (shown.length > 1 && !isOnePiece) return
			place(shown, i => ({ ...slots[i % slots.length]!, parentId: hosts[Math.floor(i / slots.length)]?.id }))
		}
		// With all its tags in one file, that is where every instance comes from.
		if (files?.isWhole && uses.size === 1) {
			for (const [file, found] of uses) await placeIn(file, found, group)
			continue
		}
		// With tags in several files, the element around an instance names its file, as long as no component stands between
		// the two there. What shows as several pieces can have one of them around another element than the rest.
		if (!isOnePiece) continue
		for (const shown of groupBy(group, c => projectRelativeSource(c.invocationSourcePath ?? ''))) {
			const parent = projectRelativeSource(shown[0]!.invocationSourcePath ?? '')
			const found = uses.get(parent)
			if (found?.every(use => use.isInsideElement)) await placeIn(parent, found, shown)
		}
	}
	return placements
}

/** The placement of one component, when the file it is in still is what the page's manifest was made from. */
export async function placeComponent(
	components: Record<string, ComponentInstance>,
	id: string,
	pagePath: string,
): Promise<ComponentPlacement | null> {
	const placement = (await placeComponents(components, pagePath)).get(id)
	const recorded = components[id]?.placementHash
	if (!placement || (recorded !== undefined && recorded !== generateSourceHash(placement.content))) return null
	return placement
}

/** Whether `shown` instances are what `perHost` of them in a file rendered `hosts` times must give. A page or layout is no instance: it renders once. */
function isRepeated(shown: number, perHost: number, hosts: number): boolean {
	return shown > 0 && shown === perHost * Math.max(hosts, 1)
}

function instancesOf(instances: ComponentInstance[], file: string): ComponentInstance[] {
	return instances.filter(c => !c.isInlineArray && projectRelativeSource(c.sourcePath) === file)
}

function groupBy<T>(items: T[], key: (item: T) => string): T[][] {
	const groups = new Map<string, T[]>()
	for (const item of items) {
		const group = groups.get(key(item))
		if (group) group.push(item)
		else groups.set(key(item), [item])
	}
	return [...groups.values()]
}

function readTemplate(file: string): Promise<CachedParsedFile | null> {
	return getCachedParsedFile(path.join(getProjectRoot(), file))
}

interface PageTemplates {
	files: string[]
	/** Whether these are all the files the page is built from: its route file is known. */
	isWhole: boolean
}

async function pageTemplates(instances: ComponentInstance[], pagePath: string): Promise<PageTemplates> {
	const route = await pageRouteFile(pagePath)
	const rendered = instances.flatMap(c => [c.sourcePath, c.invocationSourcePath ?? '']).filter(Boolean).map(projectRelativeSource)
	const files = [...await filesBehind([...new Set([...rendered, ...(route ? [route] : [])])])]
	return { files: files.filter(file => /\.(astro|mdx)$/.test(file) && !file.includes('node_modules/')), isWhole: route !== undefined }
}

/** A tag of a component in a template. */
interface ComponentUse {
	node: AstroNode
	/** Whether the nearest element around it is one of the same file, with no component between. */
	isInsideElement: boolean
	/** The components around it, outermost first. */
	within: string
	/** It, or something around it, is put in a named slot: it renders elsewhere than it is written. */
	isSlotted: boolean
	/** The expressions around it. */
	expressions: AstroNode[]
}

/** Every tag of the component, by the file it is in. */
async function usesOf(component: ComponentInstance, templates: PageTemplates | null): Promise<Map<string, ComponentUse[]>> {
	const uses = new Map<string, ComponentUse[]>()
	const target = projectRelativeSource(component.sourcePath)
	for (const file of templates?.files ?? []) {
		const parsed = await readTemplate(file)
		if (!parsed) continue
		if (!file.endsWith('.astro')) {
			// What an MDX page renders is not known here: an entry without tags to point to makes the place uncertain.
			if (new RegExp(`<${escapeRegex(component.componentName)}(?![\\w.-])`).test(parsed.content)) uses.set(file, [])
			continue
		}
		const names = new Map<string, boolean>()
		const isComponent = async (name: string): Promise<boolean> => {
			const known = names.get(name)
			if (known !== undefined) return known
			const binding = parsed.imports.find(({ localName }) => localName === name)
			const resolved = binding ? await resolveImportPath(binding.source, path.join(getProjectRoot(), file)) : null
			// An import that leads to no template (a file of re-exports, an unknown alias) is told by its name.
			const is = resolved?.endsWith('.astro')
				? projectRelativeSource(path.normalize(resolved)) === target
				: name === component.componentName || binding?.importedName === component.componentName
			names.set(name, is)
			return is
		}
		const found: ComponentUse[] = []
		const walk = async (node: AstroNode, around: Omit<ComponentUse, 'node'>): Promise<void> => {
			const isTag = 'attributes' in node
			const isSlotted = around.isSlotted || (isTag && node.attributes.some(({ name }) => name === 'slot'))
			if (node.type === 'component' && await isComponent(node.name)) found.push({ ...around, isSlotted, node })
			if (!('children' in node)) return
			const inner = {
				isSlotted,
				isInsideElement: node.type === 'element' || (node.type !== 'component' && around.isInsideElement),
				within: node.type === 'component' ? `${around.within}>${node.name}` : around.within,
				expressions: node.type === 'expression' ? [...around.expressions, node] : around.expressions,
			}
			for (const child of node.children) await walk(child, inner)
		}
		await walk(parsed.ast, { isInsideElement: false, within: '', isSlotted: false, expressions: [] })
		if (found.length > 0) uses.set(file, found)
	}
	return uses
}

/** What the tags in one file render, in the order the page shows them; `null` when that is not certain. */
async function slotsOf(file: string, uses: ComponentUse[]): Promise<ComponentPlacement[] | null> {
	const parsed = await readTemplate(file)
	if (!parsed || uses.length === 0) return null
	// Only alike surroundings show their tags alike, and only outside named slots in the order they are written.
	const [first, ...others] = uses
	if (others.length > 0 && (uses.some(use => use.isSlotted) || others.some(use => use.within !== first!.within))) return null

	const slots: ComponentPlacement[] = []
	for (const { node, expressions } of uses) {
		if (expressions.length === 0) {
			const span = spanOf(parsed, node)
			if (!span) return null
			slots.push({ kind: 'tag', file, content: parsed.content, ...span })
			continue
		}
		const [expression, nested] = expressions
		const arrayName = nested ? null : mappedArray(expression!)
		// A second tag in the same loop takes turns with this one.
		if (!arrayName || uses.some(other => other.node !== node && other.expressions.includes(expression!))) return null
		const items = findPlainArray(parsed.content, arrayName)
		if (!items) return null
		items.forEach((_, index) => slots.push({ kind: 'array-item', file, content: parsed.content, arrayName, items, index }))
	}
	return slots
}

/** The array an expression maps to markup one item after another: `{items.map((item) => (<Card />))}`. */
function mappedArray(expression: AstroNode): string | null {
	const children = 'children' in expression ? expression.children : []
	const [open, close] = [children[0], children.at(-1)]
	if (open?.type !== 'text' || close?.type !== 'text' || children.length < 3) return null
	const markup = children.slice(1, -1).filter(child => child.type !== 'text' || child.value.trim() !== '')
	if (markup.length !== 1 || !/^[\s);}]*$/.test(close.value)) return null
	return /^\s*([\w$]+)\??\.map\s*\(\s*(?:[\w$]+|\((?:[^()]|\([^()]*\))*\))\s*=>\s*(?:\{\s*return\b\s*)?\(?\s*$/.exec(open.value)?.[1] ?? null
}

/** Where the tag of `node` starts and ends: the same one among the file's tags of that name as among the parsed ones. */
function spanOf(parsed: CachedParsedFile, node: AstroNode): { start: number; end: number } | null {
	const name = 'name' in node ? node.name : ''
	const nodes: AstroNode[] = []
	const walk = (current: AstroNode) => {
		if (current.type === 'component' && current.name === name) nodes.push(current)
		if ('children' in current) current.children.forEach(walk)
	}
	walk(parsed.ast)
	const spans = findElements(parsed.content, 0, parsed.content.length).filter(element => element.name === name)
	const span = spans[nodes.indexOf(node)]
	if (!span || spans.length !== nodes.length || lineOf(parsed.content, span.start) !== node.position?.start.line) return null
	return { start: span.start, end: span.end }
}

/**
 * Whether one use of the component always shows as one instance at most. A template that repeats its
 * outermost elements, or hands some of them to another component, can show one use as several,
 * which the count would take for several uses.
 */
async function rendersOnePiece(sourcePath: string): Promise<boolean> {
	const parsed = await readTemplate(projectRelativeSource(sourcePath))
	if (!parsed?.ast || !projectRelativeSource(sourcePath).endsWith('.astro')) return false
	let roots = 0
	let isHandedOver = false
	let isRepeatedInside = false
	const walk = (node: AstroNode, inComponent: boolean, inCallback: boolean) => {
		if (node.type === 'element' || node.type === 'custom-element') {
			roots++
			isHandedOver ||= inComponent
			isRepeatedInside ||= inCallback
			return
		}
		if (!('children' in node)) return
		const calls = node.type === 'expression' && node.children.some(child => child.type === 'text' && /=>|\bfunction\b/.test(child.value))
		for (const child of node.children) walk(child, inComponent || node.type === 'component', inCallback || calls)
	}
	walk(parsed.ast, false, false)
	return !isRepeatedInside && !(isHandedOver && roots > 1)
}

/** The array behind elements a `.map()` renders in the template itself (see `vite-plugin-array-transform.ts`). */
async function inlineArrayItems(component: ComponentInstance): Promise<Omit<ComponentPlacement & { kind: 'array-item' }, 'index'> | null> {
	const arrayName = parseInlineArrayName(component.componentName)?.arrayVarName
	const file = projectRelativeSource(component.invocationSourcePath ?? '')
	const parsed = arrayName && file.endsWith('.astro') ? await readTemplate(file) : null
	if (!arrayName || !parsed) return null
	// The marker keeps only the last name of `data.items.map(`, which is another array than `items`.
	if (new RegExp(`\\{\\s*(?:\\w+\\??\\.)+${escapeRegex(arrayName)}\\??\\.map\\s*\\(`).test(parsed.content)) return null
	const items = findPlainArray(parsed.content, arrayName)
	return items && { kind: 'array-item', file, content: parsed.content, arrayName, items }
}
