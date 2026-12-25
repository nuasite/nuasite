/**
 * Where the text of an element marked with a prop of its component (`data-nua-prop`) is written: in the tag
 * that uses the component. The marker says which prop, the place of the component (`component-placement.ts`)
 * which tag. Texts are compared only to notice an element that shows something else than the prop.
 */

import { parsePropAddress } from '@nuasite/cms-types'
import { projectRelativeSource } from '../source-finder/source-files.ts'
import type { ComponentInstance, ManifestEntry, PropLock } from '../types.ts'
import { generateSourceHash } from '../utils.ts'
import type { ComponentPlacement } from './component-placement.ts'
import { usesItself } from './component-shows.ts'
import { decodeEntities, lineEnd, lineOf, lineStart, tagEnd } from './element-span.ts'
import { propLiteral, type TagAttribute } from './tag-attributes.ts'

/**
 * Whether an element that shows `text` shows the literal: the page may have its spaces collapsed, and the entities
 * of an attribute decoded, by the compiler that rendered it.
 */
export function showsLiteral(text: string, { value, isJs }: NonNullable<TagAttribute['literal']>): boolean {
	const collapse = (from: string) => from.replace(/\s+/g, ' ').trim()
	const shown = collapse(text)
	return shown === collapse(value) || (!isJs && shown === collapse(decodeEntities(value)))
}

/** The page's entries, those of marked props with the place each is written in, or with the reason it cannot be edited. */
export async function withPropSources(
	entries: Record<string, ManifestEntry>,
	components: Record<string, ComponentInstance>,
	placements: ReadonlyMap<string, ComponentPlacement>,
): Promise<Record<string, ManifestEntry>> {
	const placed = { ...entries }
	for (const [id, entry] of Object.entries(entries)) {
		if (entry.propAddress === undefined || entry.propLock) continue
		const source = await propSource(entry, components, placements)
		placed[id] = typeof source === 'string' ? { ...entry, propLock: source } : { ...entry, ...source }
	}
	return placed
}

type PropSource = Pick<ManifestEntry, 'sourcePath' | 'sourceLine' | 'sourceSnippet' | 'sourceHash' | 'sourceFileHash'>

async function propSource(
	{ propAddress = '', propOwnerId = '', text = '' }: ManifestEntry,
	components: Record<string, ComponentInstance>,
	placements: ReadonlyMap<string, ComponentPlacement>,
): Promise<PropSource | PropLock> {
	const prop = parsePropAddress(propAddress)?.prop
	const owner = components[propOwnerId]
	const placement = placements.get(propOwnerId)
	// One inside another use of its own is no instance, so the owner could be the one around it.
	if (!prop || !owner || !placement || await usesItself(projectRelativeSource(owner.sourcePath))) return 'place'
	// The item of a list gives the prop, whatever the tag in the loop says.
	if (placement.kind === 'array-item') return 'expression'

	const { content, file, start } = placement
	const end = tagEnd(content, start)
	const sourceSnippet = content.slice(start, end)
	const sourceLine = lineOf(content, start)
	const lines = content.slice(lineStart(content, sourceLine), lineEnd(content, end))
	if (end < 0 || lines.indexOf(sourceSnippet) !== lines.lastIndexOf(sourceSnippet)) return 'place'
	const literal = propLiteral(sourceSnippet, prop)
	if (typeof literal === 'string') return literal
	if (!showsLiteral(text, literal)) return 'other-text'
	return {
		sourcePath: file,
		sourceLine,
		sourceSnippet,
		sourceHash: generateSourceHash(sourceSnippet),
		sourceFileHash: generateSourceHash(content),
	}
}
