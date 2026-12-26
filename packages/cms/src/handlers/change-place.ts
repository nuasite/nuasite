/**
 * The guard of a save. A change is written only where its source still is what the editor read when the
 * edit began: the recorded snippet on the recorded line of the recorded file. Whatever else the browser
 * got wrong, or whatever changed in the file meanwhile, then costs a refused save and never an edit in
 * another text.
 *
 * A snippet the file holds more than once says less: after a line was added or removed, a copy can sit on the
 * recorded line and look the same. It counts only in the very file the editor read.
 */

import type { ChangePayload } from '../editor/types.ts'
import { escapeRegex, generateSourceHash, normalizePagePath } from '../utils.ts'
import { findElements, lineEnd, lineOf, lineStart, pickElement } from './element-span.ts'

/** Part of a file, in offsets. */
export interface Range {
	start: number
	end: number
}

export const SOURCE_CHANGED = 'The source of this element has changed since the page was loaded, so nothing was written. '
	+ 'Your edit is still in the page: copy it, reload the page and make it again'

interface Source {
	path: string | undefined
	line: number | undefined
	snippet: string | undefined
}

/** Where a change says it belongs: a class or an attribute can be written elsewhere than the element's text. */
function sourcesOf(change: ChangePayload): Source[] {
	const own: Source = { path: change.sourcePath, line: change.sourceLine, snippet: change.sourceSnippet }
	const at = ({ sourcePath, sourceLine, sourceSnippet }: { sourcePath?: string; sourceLine?: number; sourceSnippet?: string }): Source => {
		if (!sourceLine) return own
		return { path: sourcePath ?? own.path, line: sourceLine, snippet: sourceSnippet ?? (sourceLine === own.line ? own.snippet : undefined) }
	}
	if (change.styleChange) return [at(change.styleChange)]
	if (change.attributeChanges?.length) return change.attributeChanges.map(at)
	return [own]
}

/** The whole lines `snippet` takes up where it covers 1-based `line`, or `null` when it is not there. */
function linesHolding(content: string, { line, snippet }: Source): Range | null {
	if (!line || !snippet?.trim()) return null
	const from = lineStart(content, line)
	if (from < 0) return null
	const to = lineEnd(content, from)
	const at = content.indexOf(snippet, Math.max(0, from - snippet.length + 1))
	if (at < 0 || at > to) return null
	return { start: lineStart(content, lineOf(content, at)), end: lineEnd(content, at + snippet.length) }
}

/** Whether the lines hold more than one element the edited one could be. */
function isAmbiguous(lines: string, { origin }: ChangePayload): boolean {
	if (!origin?.tag || !origin.text) return false
	const candidates = findElements(lines, 0, lines.length, origin.tag)
	return candidates.filter(candidate => pickElement(lines, [candidate], origin.text, { from: 0, to: 0 })).length > 1
}

/**
 * The lines a change may write to in the file as it was read, or `null` when its source is not there any more.
 * For a prop it is the tag alone: another one on the line can give the same value.
 */
export function placeOf(content: string, change: ChangePayload, pageUrl: string): Range | null {
	const { origin } = change
	if (origin && normalizePagePath(origin.page) !== normalizePagePath(pageUrl)) return null
	const ranges: Range[] = []
	for (const source of sourcesOf(change)) {
		const range = source.path === change.sourcePath ? linesHolding(content, source) : null
		if (!range || isAmbiguous(content.slice(range.start, range.end), change)) return null
		const isRepeated = source.snippet !== undefined && content.indexOf(source.snippet) !== content.lastIndexOf(source.snippet)
		if (isRepeated && change.sourceFileHash !== generateSourceHash(content)) return null
		ranges.push(range)
	}
	// A class to replace has to be there; one that is only added says nothing of what was there before.
	const oldClass = change.styleChange?.oldClass
	if (oldClass && !new RegExp(`(?<![\\w:-])${escapeRegex(oldClass)}(?![\\w-])`).test(content.slice(ranges[0]!.start, ranges[0]!.end))) return null
	const place = { start: Math.min(...ranges.map(range => range.start)), end: Math.max(...ranges.map(range => range.end)) }
	return change.propName === undefined ? place : onlyTagIn(content, place, change.sourceSnippet)
}

/** Where the lines have the tag `snippet` is. A second one just like it on them leaves open which is meant. */
function onlyTagIn(content: string, { start, end }: Range, snippet: string): Range | null {
	const lines = content.slice(start, end)
	const at = lines.indexOf(snippet)
	if (at < 0 || at !== lines.lastIndexOf(snippet)) return null
	return { start: start + at, end: start + at + snippet.length }
}

/** Whether `after` differs from `before` in the range only. */
export function isWithin(before: string, after: string, { start, end }: Range): boolean {
	return after.length >= start + before.length - end && after.startsWith(before.slice(0, start)) && after.endsWith(before.slice(end))
}

/** A range of `before` in `after`, which was written from it within `written`. One that overlaps it covers both. */
export function moveRange(range: Range, written: Range, grownBy: number): Range {
	if (range.start >= written.end) return { start: range.start + grownBy, end: range.end + grownBy }
	if (range.end <= written.start) return range
	return { start: Math.min(range.start, written.start), end: Math.max(range.end, written.end) + grownBy }
}
