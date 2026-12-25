/**
 * Where in the source a component on the page is written, so it can be removed or get a neighbour.
 *
 * The rendered page does not say it: it says which file an element comes from, not which of the
 * component's tags rendered it. The place is worked out by counting. It is certain only when every tag
 * must show at least one instance (see `component-shows.ts`) and the page has exactly as many as there
 * are tags: then each shows one, and none comes from anywhere else. In every other case there is no
 * placement: the editor offers no action, and the server refuses one.
 */

import type { Node as AstroNode } from '@astrojs/compiler/types'
import { filesBehind } from '../source-finder/collection-reach.ts'
import { pageRouteFile, projectRelativeSource } from '../source-finder/source-files.ts'
import type { CachedParsedFile } from '../source-finder/types.ts'
import type { ComponentInstance } from '../types.ts'
import { escapeRegex, generateSourceHash } from '../utils.ts'
import { type ArrayElementBounds, findPlainArray, parseInlineArrayName } from './array-ops.ts'
import { alwaysShows, alwaysShowsInside, canHoldItself, readTemplate, rendersOnePiece, templateOf } from './component-shows.ts'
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

/** What the user's page says of the render its component comes from: IDs alone name other components in another render. */
export interface SeenComponent {
	/** `renderHash` the element on the page carries. */
	renderHash?: string
	/** `placementHash` the page's manifest has for it. */
	placementHash?: string
}

/** The placements of a page's components, by ID; one missing here has no certain place. */
export async function placeComponents(
	components: Record<string, ComponentInstance>,
	pagePath: string,
): Promise<Map<string, ComponentPlacement>> {
	const placements = new Map<string, ComponentPlacement>()
	const instances = Object.values(components)
	if (instances.length === 0) return placements

	const place = async (group: ComponentInstance[], file: string, slots: ComponentPlacement[]) => {
		const hosts = instancesOf(instances, file)
		// A page or layout is no instance: it renders once.
		if (group.length === 0 || group.length !== slots.length * Math.max(hosts.length, 1)) return
		if (hosts.length > 1 && (await canHoldItself(file) || !await rendersOnePiece(file))) return
		group.forEach((instance, i) => {
			placements.set(instance.id, { ...slots[i % slots.length]!, parentId: hosts[Math.floor(i / slots.length)]?.id })
		})
	}

	for (const group of groupBy(instances.filter(c => c.isInlineArray), c => `${c.componentName}\0${c.invocationSourcePath ?? ''}`)) {
		const items = await inlineArrayItems(group[0]!)
		if (items) await place(group, items[0]!.file, items)
	}

	const named = instances.filter(c => !c.isInlineArray)
	const templates = named.length > 0 ? await pageTemplates(instances, pagePath) : null
	for (const group of groupBy(named, c => projectRelativeSource(c.sourcePath))) {
		const component = projectRelativeSource(group[0]!.sourcePath)
		if (!templates || !await alwaysShows(component)) continue
		const uses = await usesOf(group[0]!, templates.files)
		// With all its tags in one file, that is where every instance comes from.
		if (templates.isWhole && uses.size === 1) {
			for (const [file, found] of uses) {
				const slots = templates.rendered.has(file) ? await slotsOf(file, found, component) : null
				if (slots) await place(group, file, slots)
			}
			continue
		}
		// With tags in several files, the element around an instance names its file, as long as no component stands
		// between the two in any of them, and none of the tags can end up inside another one, where it is no instance.
		if ([...uses.values()].flat().some(use => !use.isInsideElement || holdsComponents(use.node))) continue
		for (const shown of groupBy(group, c => projectRelativeSource(c.invocationSourcePath ?? ''))) {
			const file = projectRelativeSource(shown[0]!.invocationSourcePath ?? '')
			const slots = await slotsOf(file, uses.get(file) ?? [], component)
			if (slots) await place(shown, file, slots)
		}
	}
	return placements
}

/** The placement of one component, when the user's page, the page's manifest and the file it is in are all of the same version. */
export async function placeComponent(
	components: Record<string, ComponentInstance>,
	id: string,
	pagePath: string,
	seen: SeenComponent,
): Promise<ComponentPlacement | null> {
	const { renderHash, placementHash } = components[id] ?? {}
	if (!renderHash || renderHash !== seen.renderHash) return null
	if (!placementHash || placementHash !== seen.placementHash) return null
	const placement = (await placeComponents(components, pagePath)).get(id)
	return placement && generateSourceHash(placement.content) === placementHash ? placement : null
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

interface PageTemplates {
	files: string[]
	/** Those that surely rendered: an element of theirs is on the page, or the page is their route. */
	rendered: Set<string>
	/** Whether `files` are all the page is built from: its route file is known. */
	isWhole: boolean
}

async function pageTemplates(instances: ComponentInstance[], pagePath: string): Promise<PageTemplates> {
	const route = await pageRouteFile(pagePath)
	const rendered = new Set(instances.flatMap(c => [c.sourcePath, c.invocationSourcePath ?? '']).filter(Boolean).map(projectRelativeSource))
	// Another page's element means that the site rendered another page for this path.
	const isWhole = route !== undefined && ![...rendered].some(file => file.startsWith('src/pages/') && file !== route)
	if (isWhole) rendered.add(route)
	const files = [...await filesBehind([...rendered])]
	return { files: files.filter(file => /\.(astro|mdx)$/.test(file) && !file.includes('node_modules/')), rendered, isWhole }
}

/** A tag of a component in a template. */
interface ComponentUse {
	node: AstroNode
	/** Whether the nearest element around it is one of the same file, with no component between. */
	isInsideElement: boolean
	/** What it is written inside of, outermost first; the expressions apart. */
	around: AstroNode[]
	/** The expressions around it. */
	expressions: AstroNode[]
}

/** Every tag of the component, by the file it is in. */
async function usesOf(component: ComponentInstance, files: string[]): Promise<Map<string, ComponentUse[]>> {
	const uses = new Map<string, ComponentUse[]>()
	const target = projectRelativeSource(component.sourcePath)
	for (const file of files) {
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
			const template = await templateOf(parsed, file, name)
			const binding = parsed.imports.find(({ localName }) => localName === name)
			// An import that leads to no template (a file of re-exports, an unknown alias) is told by its name.
			const is = template ? template === target : name === component.componentName || binding?.importedName === component.componentName
			names.set(name, is)
			return is
		}
		const found: ComponentUse[] = []
		const walk = async (node: AstroNode, outside: Omit<ComponentUse, 'node'>): Promise<void> => {
			if (node.type === 'component' && await isComponent(node.name)) found.push({ ...outside, node })
			if (!('children' in node)) return
			const isExpression = node.type === 'expression'
			const inner = {
				isInsideElement: node.type === 'element' || (node.type !== 'component' && outside.isInsideElement),
				around: isExpression || node.type === 'root' ? outside.around : [...outside.around, node],
				expressions: isExpression ? [...outside.expressions, node] : outside.expressions,
			}
			for (const child of node.children) await walk(child, inner)
		}
		await walk(parsed.ast, { isInsideElement: false, around: [], expressions: [] })
		if (found.length > 0) uses.set(file, found)
	}
	return uses
}

/** Whether something that can render a component is written between the tags of `node`. */
function holdsComponents(node: AstroNode): boolean {
	const children = 'children' in node ? node.children : []
	return children.some(child =>
		child.type === 'component' || child.type === 'expression' || (child.type === 'element' && child.name === 'slot') || holdsComponents(child)
	)
}

/** What the tags in one file always show, in the order the page shows them; `null` when that is not certain. */
async function slotsOf(file: string, uses: ComponentUse[], component: string): Promise<ComponentPlacement[] | null> {
	const parsed = await readTemplate(file)
	if (!parsed || uses.length === 0) return null
	// Only alike surroundings show their tags in the order they are written.
	const within = uses.map(({ around }) => around.flatMap(node => node.type === 'component' ? [node.name] : []).join('>'))
	if (within.some(names => names !== within[0])) return null

	const slots: ComponentPlacement[] = []
	for (const { node, around, expressions } of uses) {
		// The tag itself too: in a named slot it renders elsewhere, and a neighbour written next to it would not be put there.
		if ('attributes' in node && node.attributes.some(({ name }) => name === 'slot' || name === 'server:defer')) return null
		if (!await alwaysShowsInside(file, parsed, around, component)) return null
		if (expressions.length === 0) {
			const span = spanOf(parsed, node)
			if (!span) return null
			slots.push({ kind: 'tag', file, content: parsed.content, ...span })
			continue
		}
		const [expression, nested] = expressions
		const mapped = nested ? null : mappedArray(expression!)
		// Removing an item removes all it shows, so the component has to be all of it.
		if (!mapped || !isAllOf(mapped.markup, node)) return null
		const items = findPlainArray(parsed.content, mapped.arrayName)
		if (!items) return null
		items.forEach((_, index) => slots.push({ kind: 'array-item', file, content: parsed.content, arrayName: mapped.arrayName, items, index }))
	}
	return slots
}

const isContent = (node: AstroNode) => node.type !== 'text' || node.value.trim() !== ''

/** Whether `markup` is `node`, or elements around nothing but it. */
function isAllOf(markup: AstroNode, node: AstroNode): boolean {
	if (markup === node) return true
	if (markup.type !== 'element' && markup.type !== 'fragment') return false
	const content = markup.children.filter(isContent)
	return content.length === 1 && isAllOf(content[0]!, node)
}

/** The array an expression maps to markup one item after another, and that markup: `{items.map((item) => (<Card />))}`. */
function mappedArray(expression: AstroNode): { arrayName: string; markup: AstroNode } | null {
	const children = 'children' in expression ? expression.children : []
	const [open, close] = [children[0], children.at(-1)]
	if (open?.type !== 'text' || close?.type !== 'text' || children.length < 3) return null
	const [markup, ...others] = children.slice(1, -1).filter(isContent)
	if (!markup || others.length > 0 || !/^[\s);}]*$/.test(close.value)) return null
	const arrayName = /^\s*([\w$]+)\??\.map\s*\(\s*(?:[\w$]+|\((?:[^()]|\([^()]*\))*\))\s*=>\s*(?:\{\s*return\b\s*)?\(?\s*$/.exec(open.value)?.[1]
	return arrayName ? { arrayName, markup } : null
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

/** The items behind elements a `.map()` renders in the template itself (see `vite-plugin-array-transform.ts`). */
async function inlineArrayItems(component: ComponentInstance): Promise<ComponentPlacement[] | null> {
	const arrayName = parseInlineArrayName(component.componentName)?.arrayVarName
	const file = projectRelativeSource(component.invocationSourcePath ?? '')
	const parsed = arrayName && file.endsWith('.astro') ? await readTemplate(file) : null
	if (!arrayName || !parsed) return null
	// The marker keeps only the last name of `data.items.map(`, which is another array than `items`.
	if (new RegExp(`\\{\\s*(?:\\w+\\??\\.)+${escapeRegex(arrayName)}\\??\\.map\\s*\\(`).test(parsed.content)) return null
	const items = findPlainArray(parsed.content, arrayName)
	return items && items.map((_, index) => ({ kind: 'array-item', file, content: parsed.content, arrayName, items, index }))
}
