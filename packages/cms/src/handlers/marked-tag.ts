/**
 * Tags of a template that say which prop of the component they show, `<Tag {...editable(p.title)}>` over
 * `const p = propsOf(Astro)`. One whose name is a variable renders an element the compiler does not note the
 * place of, so for such a tag the marker is what says that the template shows an element there.
 */

import type { Node as AstroNode } from '@astrojs/compiler/types'
import { parsePropAddress } from '@nuasite/cms-types'
import type { CachedParsedFile } from '../source-finder/types.ts'
import { escapeRegex } from '../utils.ts'

/** What the file calls the function nuasite exports as `name`. */
const localNameOf = ({ imports }: CachedParsedFile, name: string) => imports.find(({ importedName }) => importedName === name)?.localName ?? name

/** The prop `code` is the ref of, where the frontmatter says what its first part stands for. */
function propOfRef(parsed: CachedParsedFile, code: string): string | null {
	const propsOf = `${escapeRegex(localNameOf(parsed, 'propsOf'))}\\s*\\(\\s*Astro\\s*\\)`
	const [, ref, prop] = new RegExp(`^\\s*(${propsOf}|[\\w$]+)\\.([\\w$]+)\\s*$`).exec(code) ?? []
	if (!ref || !prop) return null
	if (new RegExp(`^${propsOf}$`).test(ref)) return prop
	const declared = new RegExp(`(?:^|[\\s;])const\\s+${escapeRegex(ref)}\\s*(?::[^=]+)?=\\s*${propsOf}`)
	return declared.test(parsed.frontmatterContent ?? '') ? prop : null
}

/** The prop a tag with a name of a variable, or `<Text>`, is marked with; `null` for any other tag. */
function markedProp(parsed: CachedParsedFile, node: AstroNode): string | null {
	if (node.type !== 'component' || node.name === 'Fragment' || node.name.startsWith('Astro.')) return null
	const binding = parsed.imports.find(({ localName }) => localName === node.name.split('.')[0])
	if (binding) {
		// An imported component does with its props what it likes; this one shows the ref it is given.
		if (binding.importedName !== 'Text' || !binding.source.startsWith('@nuasite/components')) return null
		const field = node.attributes.find(({ name, kind }) => name === 'field' && kind === 'expression')
		return field ? propOfRef(parsed, field.value) : null
	}
	for (const { kind, name, value } of node.attributes) {
		if (name === 'data-nua-prop' && kind === 'quoted') return parsePropAddress(value)?.prop ?? null
		if (kind !== 'spread') continue
		const ref = new RegExp(`^\\s*${escapeRegex(localNameOf(parsed, 'editable'))}\\s*\\(([^]*)\\)\\s*$`).exec(name)?.[1]
		const prop = ref === undefined ? null : propOfRef(parsed, ref)
		if (prop) return prop
	}
	return null
}

/** Whether the tag, which is none of an element by its name, shows one element because it is marked. */
export function isMarkedTag(parsed: CachedParsedFile, node: AstroNode): boolean {
	return markedProp(parsed, node) !== null
}

/** Where the template has its only marked tag for the prop, as `line:column`; `null` when it has none, or several. */
export function markedTagPlace(parsed: CachedParsedFile, prop: string): string | null {
	const places: string[] = []
	const walk = (node: AstroNode) => {
		if (markedProp(parsed, node) === prop && node.position) places.push(`${node.position.start.line}:${node.position.start.column}`)
		if ('children' in node) node.children.forEach(walk)
	}
	walk(parsed.ast)
	return places.length === 1 ? places[0]! : null
}
