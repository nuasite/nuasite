/**
 * Which entry a piece of rendered markdown on a page is the body of. On an entry's own page the URL
 * says it; a homepage, or any page that reads an entry and renders its body, is asked about here.
 */

import type { CollectionDefinition } from '@nuasite/cms-types'
import remarkParse from 'remark-parse'
import { unified } from 'unified'

import { parseMarkdownContent } from './collection-finder.ts'
import { collectionsReadBy } from './collection-reach.ts'
import { projectRelativeSource } from './source-files.ts'
import type { CollectionInfo } from './types.ts'

/** The element that holds rendered markdown. */
export interface MarkdownRegion {
	/** The file the renderer named, if it did: not every dev server tells the markdown plugins. */
	file?: string
	/** The text the element shows. */
	text: string
}

export type MarkdownRegionLookup = (region: MarkdownRegion) => Promise<CollectionInfo | undefined>

/**
 * A lookup for the regions of one page. A region is matched to the entry of the file it names, or to the
 * one entry whose whole body reads the same, in the collections the page's own `pageFiles` read. A body
 * that renders more than its own text (a component, a directive) has no match without a file, and two
 * entries that read the same have none either.
 */
export function markdownRegionLookup(pageFiles: readonly string[], collections: Record<string, CollectionDefinition>): MarkdownRegionLookup {
	const all = Object.values(collections).flatMap(({ name, entries }) =>
		(entries ?? []).map(({ slug, sourcePath }) => ({ name, slug, file: projectRelativeSource(sourcePath) }))
	).filter(({ file }) => /\.mdx?$/.test(file))
	let read: Promise<Set<string>> | undefined

	return async ({ file, text }) => {
		if (file) {
			const named = projectRelativeSource(file.replace(/\\/g, '/'))
			return all.find(entry => entry.file === named)
		}
		const shown = letters(text)
		if (!shown) return undefined
		read ??= collectionsReadBy(pageFiles, collections)
		const names = await read
		const found = await Promise.all(
			all.filter(({ name }) => names.has(name)).map(async (entry) => {
				const body = (await parseMarkdownContent(entry))?.body
				return body && lettersOf(entry.file, body) === shown ? [entry] : []
			}),
		)
		const [entry, ...others] = found.flat()
		return others.length === 0 ? entry : undefined
	}
}

/** What the body of each file reads as, kept until the body changes: parsing the markdown of a whole collection takes long. */
const readBodies = new Map<string, { body: string; letters: string }>()

function lettersOf(file: string, body: string): string {
	const known = readBodies.get(file)
	if (known?.body === body) return known.letters
	const read = { body, letters: letters(markdownText(body)) }
	readBodies.set(file, read)
	return read.letters
}

/** Letters and digits alone: quotes, dashes and spacing change when markdown is rendered. */
function letters(text: string): string {
	return text.replace(/[^\p{L}\p{N}]+/gu, '')
}

interface MarkdownNode {
	type: string
	value?: string
	children?: MarkdownNode[]
}

const SHOWN = new Set(['text', 'inlineCode', 'code'])

function markdownText(body: string): string {
	const write = (node: MarkdownNode): string => SHOWN.has(node.type) ? node.value ?? '' : (node.children ?? []).map(write).join(' ')
	return write(unified().use(remarkParse).parse(body))
}
