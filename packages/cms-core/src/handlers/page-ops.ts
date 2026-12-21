import type { CreatePageRequest, DeletePageRequest, DuplicatePageRequest, LayoutInfo, PageOperationResponse } from '@nuasite/cms-types'
import path from 'node:path'
import type { CmsFileSystem } from '../fs/types.ts'
import { escapeHtml, slugify } from '../shared.ts'

const PAGE_EXTENSIONS = ['.astro', '.md', '.mdx']

export interface PageOpsDeps {
	fs: CmsFileSystem
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

export async function createPage(deps: PageOpsDeps, request: CreatePageRequest): Promise<PageOperationResponse> {
	const { title, slug } = request
	const normalizedSlug = slugify(slug || title)

	if (!normalizedSlug) {
		return { success: false, error: 'Could not generate a valid slug from the provided title/slug' }
	}

	const filePath = `src/pages/${normalizedSlug}.astro`

	const existing = await findPageFile(deps, `/${normalizedSlug}`)
	if (existing) {
		return { success: false, error: `Page already exists: ${existing}` }
	}

	const layoutImport = await resolveLayoutImport(deps, filePath, request.layoutPath)
	const content = generatePageContent(title, layoutImport)

	try {
		await deps.fs.writeFile(filePath, content)
		const url = normalizedSlug === 'index' ? '/' : `/${normalizedSlug}`
		return { success: true, filePath, slug: normalizedSlug, url }
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}
}

export async function duplicatePage(deps: PageOpsDeps, request: DuplicatePageRequest): Promise<PageOperationResponse> {
	const { sourcePagePath, slug, title } = request
	const normalizedSlug = slugify(slug)

	if (!normalizedSlug) {
		return { success: false, error: 'Could not generate a valid slug' }
	}

	const sourceFile = await findPageFile(deps, sourcePagePath)
	if (!sourceFile) {
		return { success: false, error: `Source page not found: ${sourcePagePath}` }
	}

	let content: string
	try {
		content = await deps.fs.readFile(sourceFile)
	} catch {
		return { success: false, error: `Could not read source file: ${sourceFile}` }
	}

	if (title) {
		content = replacePageTitle(content, title)
	}

	const newFilePath = `src/pages/${normalizedSlug}.astro`

	const existing = await findPageFile(deps, `/${normalizedSlug}`)
	if (existing) {
		return { success: false, error: `Page already exists: ${existing}` }
	}

	content = rebaseRelativeImports(content, sourceFile, newFilePath)

	try {
		await deps.fs.writeFile(newFilePath, content)
		const url = normalizedSlug === 'index' ? '/' : `/${normalizedSlug}`
		return { success: true, filePath: newFilePath, slug: normalizedSlug, url }
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}
}

export async function deletePage(deps: PageOpsDeps, request: DeletePageRequest): Promise<PageOperationResponse> {
	const { pagePath } = request

	const pageFile = await findPageFile(deps, pagePath)
	if (!pageFile) {
		return { success: false, error: `Page not found: ${pagePath}` }
	}

	try {
		await deps.fs.remove(pageFile)
		return { success: true, filePath: pageFile, url: pagePath }
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}
}

export async function getLayouts(deps: PageOpsDeps): Promise<LayoutInfo[]> {
	const entries = await deps.fs.list('src/layouts')

	const layouts: LayoutInfo[] = []
	for (const entry of entries) {
		if (!entry.isDirectory && entry.name.endsWith('.astro')) {
			layouts.push({
				name: entry.name.slice(0, -'.astro'.length),
				path: `src/layouts/${entry.name}`,
			})
		}
	}

	return layouts.sort((a, b) => a.name.localeCompare(b.name))
}

export async function checkSlugExists(deps: PageOpsDeps, slug: string): Promise<{ exists: boolean; filePath?: string }> {
	const normalizedSlug = slugify(slug)
	if (!normalizedSlug) return { exists: false }

	const found = await findPageFile(deps, `/${normalizedSlug}`)
	return found ? { exists: true, filePath: found } : { exists: false }
}

// --- Internal helpers ---

/**
 * The page path as a path below `src/pages`, or null when it could step out of it: a `.` or `..` segment,
 * a backslash or a NUL. A browser normalizes `location.pathname` before the editor sends it, so a real page never has one.
 */
function pagePathStem(pagePath: string): string | null {
	if (pagePath.includes('\\') || pagePath.includes('\0')) return null
	const segments = pagePath.split('/').filter(segment => segment !== '')
	if (segments.some(segment => segment === '.' || segment === '..')) return null
	return segments.join('/') || 'index'
}

/** The file serving a page's address: `<path>.astro|.md|.mdx`, or `<path>/index.*`. A new page must not take an address one of them serves. */
async function findPageFile(deps: PageOpsDeps, pagePath: string): Promise<string | null> {
	const normalized = pagePathStem(pagePath)
	if (normalized === null) return null

	for (const ext of PAGE_EXTENSIONS) {
		const direct = `src/pages/${normalized}${ext}`
		if (await deps.fs.exists(direct)) return direct
	}

	for (const ext of PAGE_EXTENSIONS) {
		const indexFile = `src/pages/${normalized}/index${ext}`
		if (await deps.fs.exists(indexFile)) return indexFile
	}

	return null
}

/** The layout import for a new page at `pageFile`, relative to its folder: a page at `src/pages/blog/news.astro` imports `../../layouts/…`. */
async function resolveLayoutImport(
	deps: PageOpsDeps,
	pageFile: string,
	layoutPath?: string | null,
): Promise<{ importPath: string; componentName: string } | null> {
	// `null` asks for no layout; only a left-out layout falls back to the site's first one.
	if (layoutPath === null) return null
	if (layoutPath) {
		const name = layoutPath.replace(/^.*\//, '').replace(/\.astro$/, '')
		const importPath = importSpecifier(pageFile, `src/${layoutPath.replace(/^src\//, '')}`)
		return { importPath, componentName: pascalCase(name) }
	}

	const layouts = await getLayouts(deps)
	if (layouts.length === 0) return null

	const layout = layouts[0]!
	return { importPath: importSpecifier(pageFile, layout.path), componentName: pascalCase(layout.name) }
}

/** A relative import specifier for the project file `target` (`src/layouts/Base.astro`) as written in the file `fromFile`. */
function importSpecifier(fromFile: string, target: string): string {
	const relative = path.posix.relative(path.posix.dirname(fromFile), target)
	return relative.startsWith('../') ? relative : `./${relative}`
}

/** `from '…'`, `import '…'` and `import('…')` with a specifier starting `./` or `../`. */
const RELATIVE_IMPORT = /(\bfrom\s*|\bimport\s*\(?\s*)(['"])(\.\.?\/[^'"\n]+)\2/g
/** `import.meta.glob(` and its first argument: one pattern string or an array of them (a `]` inside a quoted pattern, `[a-z]`, does not end it). */
const GLOB_CALL = /(\bimport\.meta\.glob\s*(?:<[^()]*>)?\s*\(\s*)(\[(?:[^\]'"`]|'[^'\n]*'|"[^"\n]*"|`[^`\n]*`)*\]|(['"`])[^'"`\n]*\3)/g
/** A relative pattern in a glob argument, `!` (exclude) kept. */
const GLOB_PATTERN = /(['"`])(!?)(\.\.?\/[^'"`\n]*)\1/g
/** `new URL('./x', import.meta.url)`. */
const URL_CALL = /(\bnew\s+URL\s*\(\s*)(['"`])(\.\.?\/[^'"`\n]+)\2(?=\s*,\s*import\.meta\.url\s*\))/g
/** `url(…)` and `@import` / `@use` / `@forward` in CSS (and Sass), quoted or not. */
const CSS_URL = /(\burl\(\s*)(['"]?)(\.\.?\/[^'"()\s]+)\2(?=\s*\))/g
const CSS_AT_RULE = /(@(?:import|use|forward)\s+)(['"])(\.\.?\/[^'"\n]+)\2/g
/** Groups: attributes, then for `<script …>…</script>` the open bracket, body and closing tag (none for `<script … />`). */
const SCRIPT_BLOCK = /<script\b([^>]*?)(?:\/>|(>)([\s\S]*?)(<\/script\s*>))/gi
const STYLE_BLOCK = /<style\b([^>]*)>([\s\S]*?)(<\/style\s*>)/gi
const SCRIPT_SRC = /(\bsrc\s*=\s*)(['"])(\.\.?\/[^'"]+)\2/
const ATTRIBUTE_NAME = /([^\s=/]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g

type Rebase = (specifier: string) => string

/** A replacer for the `(lead)(quote)(specifier)` patterns above. */
function rebaseQuoted(rebase: Rebase) {
	return (_match: string, lead: string, quote: string, specifier: string) => `${lead}${quote}${rebase(specifier)}${quote}`
}

/** Module code (frontmatter, a bundled `<script>`): static, dynamic and side-effect imports, `import.meta.glob`, `new URL(…, import.meta.url)`. */
function rebaseModuleCode(code: string, rebase: Rebase): string {
	const globPattern = (_match: string, quote: string, not: string, glob: string) => `${quote}${not}${rebase(glob)}${quote}`
	return code
		.replace(RELATIVE_IMPORT, rebaseQuoted(rebase))
		.replace(GLOB_CALL, (_match, lead: string, argument: string) => lead + argument.replace(GLOB_PATTERN, globPattern))
		.replace(URL_CALL, rebaseQuoted(rebase))
}

function rebaseCss(css: string, rebase: Rebase): string {
	return css.replace(CSS_URL, rebaseQuoted(rebase)).replace(CSS_AT_RULE, rebaseQuoted(rebase))
}

/** Astro bundles a `<script>` with no attribute but `src`; any other attribute leaves it inline, for the browser to resolve against the page URL. */
function isBundledScript(attributes: string): boolean {
	return [...attributes.matchAll(ATTRIBUTE_NAME)].every(([, name]) => name === 'src')
}

/**
 * A copied page keeps its relative references pointing at the same files when it lands in another folder
 * (`about.astro` copied to `blog/about.astro`, or back). Rebased is what Vite resolves against the page file:
 * the frontmatter, `<script>` blocks Astro bundles (their body and a relative `src`), and `<style>` blocks
 * except `is:inline`. Left as written: inline scripts and styles and template attributes such as `<img src>`,
 * which the browser resolves against the page URL, and the body of an MDX page.
 */
function rebaseRelativeImports(content: string, fromFile: string, toFile: string): string {
	const fromDir = path.posix.dirname(fromFile)
	if (fromDir === path.posix.dirname(toFile)) return content
	const rebase: Rebase = specifier => importSpecifier(toFile, path.posix.join(fromDir, specifier))

	const frontmatter = /^\s*---\r?\n[\s\S]*?\r?\n---/.exec(content)?.[0] ?? ''
	const template = content
		.slice(frontmatter.length)
		.replace(SCRIPT_BLOCK, (block, attributes: string, open?: string, body?: string, close?: string) => {
			if (!isBundledScript(attributes)) return block
			const head = `<script${attributes.replace(SCRIPT_SRC, rebaseQuoted(rebase))}`
			return open === undefined ? `${head}/>` : `${head}>${rebaseModuleCode(body ?? '', rebase)}${close}`
		})
		.replace(STYLE_BLOCK, (block, attributes: string, css: string, close: string) => {
			if (/\bis:inline\b/.test(attributes)) return block
			return `<style${attributes}>${rebaseCss(css, rebase)}${close}`
		})
	return rebaseModuleCode(frontmatter, rebase) + template
}

function pascalCase(name: string): string {
	return name.replace(/(^|[-_])(\w)/g, (_, _sep, char) => char.toUpperCase())
}

function generatePageContent(
	title: string,
	layoutImport: { importPath: string; componentName: string } | null,
): string {
	const textTitle = escapeTemplateText(title)

	if (layoutImport) {
		const { importPath, componentName } = layoutImport
		return `---
import ${componentName} from '${importPath}'
---

<${componentName} title=${propValue(title)} description="">
\t<main>
\t\t<h1>${textTitle}</h1>
\t</main>
</${componentName}>
`
	}

	return `---

---

<html lang="en">
\t<head>
\t\t<meta charset="utf-8" />
\t\t<meta name="viewport" content="width=device-width" />
\t\t<title>${textTitle}</title>
\t</head>
\t<body>
\t\t<main>
\t\t\t<h1>${textTitle}</h1>
\t\t</main>
\t</body>
</html>
`
}

function replacePageTitle(content: string, newTitle: string): string {
	// Replacer functions, so a `$` in the title is not read as a replacement pattern.
	const textTitle = escapeTemplateText(newTitle)
	return content
		// Either spelling `propValue` writes: `title="…"`, or `title={"…"}` for a title with a `"`.
		.replace(/title\s*=\s*(?:"[^"]*"|\{"(?:[^"\\]|\\.)*"\})/, () => `title=${propValue(newTitle)}`)
		.replace(/(<title>)[^<]*(<\/title>)/, (_, open: string, close: string) => open + textTitle + close)
		.replace(/(<h1[^>]*>)[^<]*(<\/h1>)/, (_, open: string, close: string) => open + textTitle + close)
}

/**
 * A component prop. Astro's build passes a quoted value on as written, entities
 * included, so only a `"` needs the value spelled as an expression.
 */
function propValue(text: string): string {
	return text.includes('"') ? `{${JSON.stringify(text)}}` : `"${text}"`
}

/**
 * Text for an Astro template: besides the HTML escapes, `{` and `}` open and close
 * an expression there.
 */
function escapeTemplateText(text: string): string {
	return escapeHtml(text).replace(/\{/g, '&#123;').replace(/\}/g, '&#125;')
}
