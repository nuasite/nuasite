/**
 * The rules of .gitignore files for folders without git. It follows git's own code (dir.c and wildmatch.c), bytes and all,
 * because a rule read in another way sends a file somebody wanted left out. The tests compare it with the real git.
 */

export interface IgnoreRule {
	negated: boolean
	directoryOnly: boolean
	/** Tied to the folder of its file; otherwise the pattern is about the last name of a path only. */
	anchored: boolean
	/** One character for each byte of UTF-8. */
	pattern: string
}

/** The rules of one ignore file. */
export interface IgnoreLayer {
	rules: IgnoreRule[]
	/** The folder of the file with a `/` at its end, or '' for the top one. The rules say nothing about paths outside it. */
	base: string
}

/** A .gitignore file as gitignore(5) describes it. */
export function parseIgnoreFile(text: string): IgnoreRule[] {
	return text.replace(/^\uFEFF/, '').split('\n').flatMap(line => parseRule(line.replace(/\r$/, '')) ?? [])
}

function parseRule(line: string): IgnoreRule | null {
	if (line.startsWith('#')) return null
	let pattern = withoutTrailingSpaces(line)
	const negated = pattern.startsWith('!')
	if (negated) pattern = pattern.slice(1)
	const directoryOnly = pattern.endsWith('/')
	if (directoryOnly) pattern = pattern.slice(0, -1)
	// A slash at the start or in the middle ties the pattern to the folder of its file; without one it matches at any depth.
	const anchored = pattern.includes('/')
	if (pattern.startsWith('/')) pattern = pattern.slice(1)
	return pattern === '' ? null : { negated, directoryOnly, anchored, pattern: bytes(pattern) }
}

/** Spaces at the end do not count unless a backslash is before them. */
function withoutTrailingSpaces(line: string): string {
	let end = line.length
	while (end > 0 && line[end - 1] === ' ' && !isEscaped(line, end - 1)) end--
	return line.slice(0, end)
}

function isEscaped(text: string, index: number): boolean {
	let backslashes = 0
	while (index - backslashes > 0 && text[index - backslashes - 1] === '\\') backslashes++
	return backslashes % 2 === 1
}

/** Composed first, as git does on a Mac: the disk there may hold é as two characters, and a rule rarely does. */
function bytes(text: string): string {
	return Buffer.from(text.normalize('NFC'), 'utf8').toString('latin1')
}

/**
 * Whether git would leave the path out. `layers` go from the weakest to the strongest: the user's own file first, then the
 * .gitignore files from the top folder down. The last rule that matches decides. The caller does not go into a folder that
 * is left out, so nothing below one can be brought back, as in git.
 */
export function isIgnored(layers: readonly IgnoreLayer[], path: string, isDirectory: boolean, ignoreCase: boolean): boolean {
	for (const { base, rules } of layers.toReversed()) {
		if (!path.startsWith(base)) continue
		const inside = bytes(path.slice(base.length))
		const name = inside.slice(inside.lastIndexOf('/') + 1)
		const rule = rules.findLast(({ directoryOnly, anchored, pattern }) =>
			(isDirectory || !directoryOnly) && match(pattern, 0, anchored ? inside : name, 0, { inPath: anchored, ignoreCase }) === MATCH
		)
		if (rule !== undefined) return !rule.negated
	}
	return false
}

const MATCH = 0
const NO_MATCH = 1
/** Nothing further to the right can match either. */
const ABORT_ALL = 2
/** The same up to the next `**`. */
const ABORT_TO_STARS = 3

interface MatchOptions {
	/** `*`, `?` and sets stop at a slash. */
	inPath: boolean
	ignoreCase: boolean
}

/** `dowild` of git's wildmatch.c. `''` stands for the end of either text. */
function match(pattern: string, p: number, text: string, t: number, options: MatchOptions): number {
	const start = p
	const at = (index: number) => pattern[index] ?? ''
	const fold = (character: string) => (options.ignoreCase && character >= 'A' && character <= 'Z' ? character.toLowerCase() : character)
	for (; p < pattern.length; p++, t++) {
		const tested = fold(text[t] ?? '')
		const wanted = fold(at(p))
		if (tested === '' && wanted !== '*') return ABORT_ALL
		if (wanted === '?') {
			if (options.inPath && tested === '/') return NO_MATCH
		} else if (wanted === '[') {
			const set = matchSet(pattern, p + 1, tested, options.ignoreCase)
			if (set === null) return ABORT_ALL
			if (!set.isIn || (options.inPath && tested === '/')) return NO_MATCH
			p = set.end
		} else if (wanted === '*') {
			const before = p - 1
			let stars = 0
			for (; at(p) === '*'; p++) stars++
			let overSlashes = !options.inPath
			if (stars > 1 && options.inPath && (before < start || at(before) === '/') && (['', '/'].includes(at(p)) || pattern.startsWith('\\/', p))) {
				// `foo/**/bar` is also `foo/bar`.
				if (at(p) === '/' && match(pattern, p + 1, text, t, options) === MATCH) return MATCH
				overSlashes = true
			}
			if (p === pattern.length) return overSlashes || !text.includes('/', t) ? MATCH : ABORT_TO_STARS
			if (!overSlashes && at(p) === '/') {
				t = text.indexOf('/', t)
				if (t === -1) return ABORT_ALL
				continue
			}
			for (; t < text.length; t++) {
				const rest = match(pattern, p, text, t, options)
				if (rest !== NO_MATCH) {
					if (!overSlashes || rest !== ABORT_TO_STARS) return rest
				} else if (!overSlashes && text[t] === '/') return ABORT_TO_STARS
			}
			return ABORT_ALL
		} else {
			// After a backslash the letter is taken as it is, in git also when case does not matter.
			if (tested !== (wanted === '\\' ? at(++p) : wanted)) return NO_MATCH
		}
	}
	return t < text.length ? NO_MATCH : MATCH
}

/** A set from the character after its `[`; `end` is its `]`. Null for one that is not finished or names an unknown class. */
function matchSet(pattern: string, p: number, tested: string, ignoreCase: boolean): { isIn: boolean; end: number } | null {
	const at = (index: number) => pattern[index] ?? ''
	const upper = ignoreCase && tested >= 'a' && tested <= 'z' ? tested.toUpperCase() : tested
	const negated = at(p) === '!' || at(p) === '^'
	if (negated) p++
	let isIn = false
	/** Where a range could begin: '' after a range and after a class. */
	let previous = ''
	do {
		let character = at(p)
		if (character === '') return null
		if (character === '\\') {
			character = at(++p)
			if (character === '') return null
			if (tested === character) isIn = true
		} else if (character === '-' && previous !== '' && at(p + 1) !== '' && at(p + 1) !== ']') {
			character = at(++p)
			if (character === '\\') character = at(++p)
			if (character === '') return null
			if ((tested >= previous && tested <= character) || (upper >= previous && upper <= character)) isIn = true
			character = ''
		} else if (character === '[' && at(p + 1) === ':') {
			const end = pattern.indexOf(']', p + 2)
			if (end === -1) return null
			if (end > p + 2 && at(end - 1) === ':') {
				const known = CLASSES[pattern.slice(p + 2, end - 1)]
				if (known === undefined) return null
				if (known.test(tested) || known.test(upper)) isIn = true
				p = end
				character = ''
			} else if (tested === '[') isIn = true
		} else if (tested === character) isIn = true
		previous = character
		p++
	} while (at(p) !== ']')
	return { isIn: isIn !== negated, end: p }
}

const CLASSES: Record<string, RegExp> = {
	alnum: /[a-z0-9]/i,
	alpha: /[a-z]/i,
	blank: /[ \t]/,
	// Neither printable nor a byte of a longer character.
	cntrl: /[^ -~\x80-\xFF]/,
	digit: /[0-9]/,
	graph: /[!-~]/,
	lower: /[a-z]/,
	print: /[ -~]/,
	punct: /[!-/:-@[-`{-~]/,
	space: /[ \t-\r]/,
	upper: /[A-Z]/,
	xdigit: /[0-9a-f]/i,
}
