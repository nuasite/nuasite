export interface IgnoreRule {
	negated: boolean
	directoryOnly: boolean
	pattern: RegExp
}

/** The rules of one ignore file, which may lie in the site, in a folder above it or in the user's home. */
export interface IgnoreLayer {
	rules: IgnoreRule[]
	/** The path a rule is matched against, for a path relative to the site; null when the file says nothing about it. */
	pathFor(sitePath: string): string | null
}

/** Git compares names without letter case on a Mac and on Windows, where a new repository has `core.ignoreCase` set. */
const IGNORES_CASE = process.platform === 'darwin' || process.platform === 'win32'

/** A .gitignore file as gitignore(5) describes it. */
export function parseIgnoreFile(text: string, ignoreCase: boolean = IGNORES_CASE): IgnoreRule[] {
	const rules: IgnoreRule[] = []
	for (const raw of text.replace(/^\uFEFF/, '').split('\n')) {
		const rule = parseRule(raw.replace(/\r$/, ''), ignoreCase)
		if (rule !== null) rules.push(rule)
	}
	return rules
}

function parseRule(line: string, ignoreCase: boolean): IgnoreRule | null {
	let pattern = withoutTrailingSpaces(line)
	if (pattern === '' || pattern.startsWith('#')) return null
	const negated = pattern.startsWith('!')
	if (negated) pattern = pattern.slice(1)
	const directoryOnly = pattern.endsWith('/')
	if (directoryOnly) pattern = pattern.slice(0, -1)
	// A slash at the start or in the middle ties the pattern to the folder of its file; without one it matches at any depth.
	const anchored = pattern.includes('/')
	if (pattern.startsWith('/')) pattern = pattern.slice(1)
	if (pattern === '') return null
	try {
		return { negated, directoryOnly, pattern: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${toRegExp(pattern)}$`, ignoreCase ? 'isu' : 'su') }
	} catch {
		// A range such as [z-a], which matches nothing in git either.
		return null
	}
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

function toRegExp(pattern: string): string {
	let source = ''
	let index = 0
	while (index < pattern.length) {
		const rest = pattern.slice(index)
		const atSegmentStart = index === 0 || pattern[index - 1] === '/'
		if (atSegmentStart && rest.startsWith('**/')) {
			source += '(?:.*/)?'
			index += 3
		} else if (atSegmentStart && rest === '**') {
			source += '.+'
			index += 2
		} else if (rest.startsWith('*')) {
			source += '[^/]*'
			while (pattern[index] === '*') index++
		} else if (rest.startsWith('?')) {
			source += '[^/]'
			index++
		} else if (rest.startsWith('[')) {
			const set = characterSet(rest)
			source += set?.source ?? '\\['
			index += set?.length ?? 1
		} else {
			if (rest.startsWith('\\') && rest.length > 1) index++
			const character = String.fromCodePoint(pattern.codePointAt(index) ?? 0)
			source += literal(character)
			index += character.length
		}
	}
	return source
}

function characterSet(text: string): { source: string; length: number } | null {
	const match = /^\[([!^]?)(\]?(?:\\.|\[:[a-z]+:\]|[^\]\\])*)\]/su.exec(text)
	if (match === null) return null
	const [whole, negation, body = ''] = match
	const inside = body
		.replace(/\[:([a-z]+):\]|\\(.)|([[\]^])/gsu, (_all, name: string | undefined, escaped: string | undefined, special: string | undefined) => {
			if (name !== undefined) return POSIX_CLASSES[name] ?? ''
			return escaped === undefined ? `\\${special}` : /[\\\]^-]/.test(escaped) ? `\\${escaped}` : escaped
		})
	// Never a slash: a set does not reach into another folder.
	return { source: `(?!/)[${negation === '' ? '' : '^'}${inside}]`, length: whole.length }
}

const POSIX_CLASSES: Record<string, string> = {
	alnum: 'a-zA-Z0-9',
	alpha: 'a-zA-Z',
	digit: '0-9',
	lower: 'a-z',
	upper: 'A-Z',
	space: '\\s',
	xdigit: '0-9a-fA-F',
}

/** Not the hyphen: outside a set a Unicode expression refuses its escape. */
function literal(character: string): string {
	return /[\\^$.*+?()[\]{}|/]/.test(character) ? `\\${character}` : character
}

/**
 * Whether git would leave the path out. `layers` go from the weakest to the strongest: the user's own file first, then the
 * .gitignore files from the top folder down. The last rule that matches decides. The caller does not go into a folder that
 * is left out, so nothing below one can be brought back, as in git.
 */
export function isIgnored(layers: readonly IgnoreLayer[], sitePath: string, isDirectory: boolean): boolean {
	for (const layer of layers.toReversed()) {
		const path = layer.pathFor(sitePath)
		if (path === null) continue
		const rule = layer.rules.findLast(({ directoryOnly, pattern }) => (isDirectory || !directoryOnly) && pattern.test(path))
		if (rule !== undefined) return !rule.negated
	}
	return false
}
