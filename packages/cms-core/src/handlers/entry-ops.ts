import { type CollectionEntryInfo, type ComponentDefinition, isAllowedAddress, type MutationResult, refusalOfAddresses } from '@nuasite/cms-types'
import path from 'node:path'
import yaml from 'yaml'
import { assetBaseDir, resolveAssetCandidates } from '../asset-paths.ts'
import { normalizeBasePath } from '../base-path.ts'
import { isIndexStyleGlobPattern, isPrivateEntryPath, portRunsLoaderPattern, scanCollections } from '../collection-scanner.ts'
import { type ParseCache, parseContentConfig, type ParsedField } from '../content-config-ast.ts'
import {
	blankRequiredFields,
	ENTRY_SLUG_FIELD,
	isBlankFieldValue,
	newRepeaterItem,
	normalizeCreateWrite,
	type RepeaterItemField,
	withEntrySlug,
	withoutBlankArrayItems,
	withRenamedEntrySlug,
} from '../editor-write-model.ts'
import { addressesInFields, addressesInMarkdown } from '../entry-addresses.ts'
import { globToRegExp } from '../fs/glob.ts'
import { digestBytes } from '../fs/staged.ts'
import type { CmsFileSystem } from '../fs/types.ts'
import { mimeFromExt } from '../media/mime.ts'
import { computeDerivedFieldUpdates, isPlainRecord, relativeImportPath, slugify } from '../shared.ts'
import { editYamlSource, stringifyJsonLike } from './edit-in-place.ts'
import { refusalOfSingletonAddition, refusalOfSingletonLoss, type SingletonGuardDeps } from './singleton-guard.ts'

/** Frontmatter file extensions that hold markdown content (vs. pure data files). */
const MARKDOWN_EXTENSIONS = ['md', 'mdx'] as const

export interface GetEntryResult {
	/** Markdown body (empty string for data collections). */
	content: string
	/** Parsed frontmatter / data object. */
	frontmatter: Record<string, unknown>
	/** Source file path, root-relative. */
	sourcePath: string
	/** Hash of the bytes this result was parsed from: the version a later write is checked against. */
	sourceHash: string
}

/** Keeps a byte order mark, as a text read of the file does, so the parse sees what it always saw. */
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })

export interface EntryOpsDeps extends SingletonGuardDeps {
	/** Directories to scan for Astro components when resolving MDX imports. */
	componentDirs: string[]
	/** Resolve component definitions internally (MDX import injection). */
	resolveComponentDefinitions: () => Promise<Record<string, ComponentDefinition>>
	/** Addresses that cannot be used and that edits of sections took out of an entry, by its file: an undo may bring them back. */
	removedAddresses?: Map<string, Set<string>>
}

// ============================================================================
// Path / slug resolution
// ============================================================================

function fileExtension(filePath: string): string {
	const idx = filePath.lastIndexOf('.')
	return idx >= 0 ? filePath.slice(idx + 1).toLowerCase() : ''
}

function isDataFile(filePath: string): boolean {
	const ext = fileExtension(filePath)
	return ext === 'json' || ext === 'yaml' || ext === 'yml'
}

/**
 * Resolve the root-relative base directory that holds a collection's source files.
 *
 * Honors a glob loader's `base` from the content config — e.g.
 * `glob({ base: './content/blog' })` points outside `contentDir`, and the
 * collection name (`o-virivkach`) need not match the directory. Falls back to the
 * default `<contentDir>/<collection>` layout for collections without a custom
 * loader base. The base goes through the scanner's own `normalizeBasePath`, so the
 * mutation/read path resolves entries in the very same place the listing scan does,
 * the project root (`base: './'`) included.
 */
async function resolveCollectionDir(deps: EntryOpsDeps, collection: string): Promise<string> {
	const parsed = await parseContentConfig(deps.fs, deps.parseCache)
	const loaderBase = parsed.get(collection)?.loaderBase
	if (loaderBase) return normalizeBasePath(loaderBase)
	return `${deps.contentDir}/${collection}`
}

/**
 * Resolve a `{collection, slug}` pair to an existing entry's source path.
 *
 * Tries the flat layout first (`<collection>/<slug>.<ext>`) for every supported
 * extension, then the index layout (`<collection>/<slug>/index.{md,mdx}`).
 * Returns `null` when no matching file exists.
 */
async function resolveEntryPath(deps: EntryOpsDeps, collection: string, slug: string): Promise<string | null> {
	const base = await resolveCollectionDir(deps, collection)
	const flatExts = ['md', 'mdx', 'json', 'yaml', 'yml']
	for (const ext of flatExts) {
		const candidate = path.posix.join(base, `${slug}.${ext}`)
		if (await deps.fs.exists(candidate)) return candidate
	}
	for (const ext of MARKDOWN_EXTENSIONS) {
		const candidate = path.posix.join(base, slug, `index.${ext}`)
		if (await deps.fs.exists(candidate)) return candidate
	}
	return null
}

/** First existing candidate read as bytes + content type, or `null` when none exist. */
async function readAsset(deps: EntryOpsDeps, candidates: string[]): Promise<EntryAsset | null> {
	for (const candidate of candidates) {
		if (await deps.fs.exists(candidate)) {
			return { bytes: await deps.fs.readBytes(candidate), contentType: mimeFromExt(extOf(candidate)) }
		}
	}
	return null
}

/** Lowercased file extension including the leading dot (e.g. `.webp`), or `''`. */
function extOf(filePath: string): string {
	const idx = filePath.lastIndexOf('.')
	return idx >= 0 ? filePath.slice(idx).toLowerCase() : ''
}

/** Raw bytes of an entry-relative asset plus a best-effort content type. */
export interface EntryAsset {
	bytes: Uint8Array
	contentType: string
}

/**
 * Read an asset referenced by an entry (an `image`/`file` field value). A
 * root-relative value (`/assets/x.jpeg`) resolves against the project root/`public/`
 * and needs no entry; a relative value (`../../src/assets/x.webp`) resolves against
 * the entry's source directory. Returns the raw bytes plus a content type inferred
 * from the extension, or `null` when the entry or asset does not exist (or the path
 * escapes the project root).
 */
export async function getEntryAsset(deps: EntryOpsDeps, collection: string, slug: string, assetPath: string): Promise<EntryAsset | null> {
	// Root-relative values don't need the entry — resolve directly so they also
	// preview before the entry exists (and survive a missing/renamed source).
	if (assetPath.startsWith('/')) return readAsset(deps, resolveAssetCandidates(undefined, assetPath))
	const sourcePath = await resolveEntryPath(deps, collection, slug)
	if (!sourcePath) return null
	return readAsset(deps, resolveAssetCandidates(assetBaseDir(sourcePath), assetPath))
}

/**
 * Read a project asset by its runtime path (`/assets/x.jpeg`, `/uploads/x.webp`)
 * with no owning entry — for previewing a root-relative value while creating an
 * entry (no slug yet). Only leading-`/` paths resolve; relative paths need an entry.
 */
export async function getProjectAsset(deps: EntryOpsDeps, assetPath: string): Promise<EntryAsset | null> {
	return readAsset(deps, resolveAssetCandidates(undefined, assetPath))
}

// ============================================================================
// Frontmatter parse / serialize (ported from @nuasite/cms markdown-ops)
// ============================================================================

export function parseFrontmatter(raw: string): { frontmatter: Record<string, unknown>; content: string } {
	const trimmed = raw.trimStart()
	if (!trimmed.startsWith('---')) {
		return { frontmatter: {}, content: raw }
	}

	const lines = trimmed.split('\n')
	let endLineIndex = -1
	for (let i = 1; i < lines.length; i++) {
		if (lines[i]!.trimEnd() === '---') {
			endLineIndex = i
			break
		}
	}
	if (endLineIndex === -1) {
		return { frontmatter: {}, content: raw }
	}

	const yamlStr = lines.slice(1, endLineIndex).join('\n').trim()
	const content = lines.slice(endLineIndex + 1).join('\n').replace(/^\r?\n/, '')

	let frontmatter: Record<string, unknown> = {}
	try {
		const parsed: unknown = yaml.parse(yamlStr)
		if (isPlainRecord(parsed)) {
			frontmatter = parsed
		}
	} catch {
		// Invalid YAML, return empty frontmatter
	}

	return { frontmatter, content }
}

/** Pattern for strings that YAML auto-parses as Date objects */
const YAML_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}/

export function serializeFrontmatter(frontmatter: Record<string, unknown>, content: string): string {
	const doc = new yaml.Document(frontmatter)
	yaml.visit(doc, {
		Scalar(_key, node) {
			if (typeof node.value === 'string' && YAML_DATE_PATTERN.test(node.value)) {
				node.type = yaml.Scalar.QUOTE_SINGLE
			}
		},
	})
	const yamlStr = doc.toString().trim()
	return `---\n${yamlStr}\n---\n${content}`
}

/**
 * The entry file with `frontmatter` and `content`, editing the file's own frontmatter block in
 * place so keys the save left alone keep their comments and layout. A file whose block does not
 * parse (or has none) is serialized afresh, as before.
 */
function withFrontmatterEdited(
	raw: string,
	frontmatter: Record<string, unknown>,
	content: string,
	bodyChanged: boolean,
	keepListItems = false,
): string {
	const lines = raw.trimStart().split('\n')
	const end = lines[0]?.trimEnd() === '---' ? lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---') : -1
	const edited = end === -1 ? null : editYamlSource(lines.slice(1, end).join('\n'), frontmatter, keepListItems)
	if (edited === null) return serializeFrontmatter(frontmatter, content)
	// A body the save did not change is kept byte for byte, with the blank line `parseFrontmatter`
	// takes off it; a new body goes right after the block, as `serializeFrontmatter` writes it.
	const body = bodyChanged ? content : lines.slice(end + 1).join('\n')
	const block = edited.trim()
	return block === '' ? `---\n---\n${body}` : `---\n${block}\n---\n${body}`
}

/**
 * Ensure MDX content has import statements for all components used in the body.
 * Scans for `<ComponentName` tags, checks for existing imports, and prepends missing ones.
 *
 * `filePath` and the component `def.file` are both root-relative, forward-slash paths.
 */
export function ensureMdxImports(
	content: string,
	filePath: string,
	componentDefinitions: Record<string, ComponentDefinition>,
): string {
	const usedComponents = new Set<string>()
	const tagRegex = /<([A-Z][A-Za-z0-9]*)\b/g
	let match
	while ((match = tagRegex.exec(content)) !== null) {
		if (match[1]) usedComponents.add(match[1])
	}
	if (usedComponents.size === 0) return content

	const importedNames = new Set<string>()
	const importLineRegex = /^import\s+(.+)\s+from\s+/gm
	let lastImportEnd = -1
	while ((match = importLineRegex.exec(content)) !== null) {
		lastImportEnd = match.index + match[0].length
		const fromRest = content.slice(lastImportEnd)
		const lineEnd = fromRest.indexOf('\n')
		if (lineEnd >= 0) lastImportEnd += lineEnd
		else lastImportEnd = content.length

		const clause = match[1]!
		const braceMatch = clause.match(/\{([^}]+)\}/)
		if (braceMatch?.[1]) {
			for (const name of braceMatch[1].split(',')) {
				const parts = name.trim().split(/\s+as\s+/)
				const imported = (parts[1] ?? parts[0])?.trim()
				if (imported) importedNames.add(imported)
			}
		}
		const withoutBraces = clause.replace(/\{[^}]*\}/, '').replace(/,/g, ' ').trim()
		for (const token of withoutBraces.split(/\s+/)) {
			if (token === '*' || token === 'as' || token === '') continue
			importedNames.add(token)
		}
	}

	const missingImports: string[] = []

	for (const name of usedComponents) {
		if (importedNames.has(name)) continue
		const def = componentDefinitions[name]
		if (!def) continue

		const rel = relativeImportPath(filePath, def.file)
		missingImports.push(`import ${name} from '${rel}'`)
	}

	if (missingImports.length === 0) return content

	const importBlock = missingImports.join('\n')

	if (lastImportEnd >= 0) {
		return content.slice(0, lastImportEnd) + '\n' + importBlock + content.slice(lastImportEnd)
	}

	return importBlock + '\n\n' + content
}

// ============================================================================
// Collection markdown layout detection (ported from markdown-ops)
// ============================================================================

type MarkdownCollectionLayout = 'flat' | 'index'

async function detectCollectionMarkdownLayout(deps: EntryOpsDeps, collection: string): Promise<MarkdownCollectionLayout> {
	const existingLayout = await inferLayoutFromExistingEntries(deps, collection)
	if (existingLayout) return existingLayout

	const configLayout = await inferLayoutFromContentConfig(deps, collection)
	if (configLayout) return configLayout

	return 'flat'
}

async function inferLayoutFromExistingEntries(deps: EntryOpsDeps, collection: string): Promise<MarkdownCollectionLayout | null> {
	const collectionPath = await resolveCollectionDir(deps, collection)

	const dirEntries = await deps.fs.list(collectionPath)
	if (dirEntries.length === 0) return null
	const loads = await loaderPatternTest(deps, collection)

	let flatCount = 0
	const flatSlugs = new Set<string>()

	for (const entry of dirEntries) {
		if (entry.isDirectory) continue
		const match = entry.name.match(/^(.+)\.(md|mdx)$/)
		if (!match || !loads(entry.name)) continue
		flatCount++
		flatSlugs.add(match[1]!)
	}

	const subdirs = dirEntries.filter(entry => entry.isDirectory && !entry.name.startsWith('_') && !entry.name.startsWith('.'))
	const indexLookups = await Promise.all(subdirs.map(async dir => {
		if (flatSlugs.has(dir.name)) return false
		for (const ext of MARKDOWN_EXTENSIONS) {
			const relPath = path.posix.join(dir.name, `index.${ext}`)
			if (loads(relPath) && await deps.fs.exists(path.posix.join(collectionPath, relPath))) return true
		}
		return false
	}))
	const indexCount = indexLookups.filter(Boolean).length

	if (indexCount > flatCount) return 'index'
	if (flatCount > 0) return 'flat'
	return null
}

/**
 * Whether the collection's loader loads a file, by its path relative to the loader base. Files
 * it does not load (a sibling collection's on a shared base, a README) or the scan skips
 * (`_index.md`) must not set the layout. Every file counts when the port cannot run the pattern.
 */
async function loaderPatternTest(deps: EntryOpsDeps, collection: string): Promise<(relPath: string) => boolean> {
	const pattern = (await parseContentConfig(deps.fs, deps.parseCache)).get(collection)?.loaderPattern
	if (!pattern || !portRunsLoaderPattern(pattern)) return () => true
	const matcher = globToRegExp(path.posix.normalize(pattern))
	return relPath => !isPrivateEntryPath(relPath) && matcher.test(relPath)
}

async function inferLayoutFromContentConfig(deps: EntryOpsDeps, collection: string): Promise<MarkdownCollectionLayout | null> {
	const parsed = await parseContentConfig(deps.fs, deps.parseCache)
	const pattern = parsed.get(collection)?.loaderPattern
	if (!pattern) return null
	return isIndexStyleGlobPattern(pattern) ? 'index' : 'flat'
}

// ============================================================================
// Derived-field recompute
// ============================================================================

/**
 * Recompute the collection's **declared** derived fields from `frontmatter`, returning the
 * frontmatter that should actually be written.
 *
 * This lives here — under every write path — on purpose. The recompute used to exist only in
 * the preview editor's form state (`computeDerivedUpdates` in `@nuasite/cms`), so anything
 * writing through the sidecar, the dash or an agent left derived fields holding whatever the
 * previous value was. The editor keeps its copy for instant in-form feedback; this one is
 * authoritative.
 *
 * Rules, all shared with `missingRequiredFields` and enforced by running *before* it:
 *
 * - The input is the **merged** frontmatter (what lands on disk), never the incoming patch —
 *   so an update touching only the source field still refreshes the derived one.
 * - A missing, non-string or blank source leaves the derived value untouched; see
 *   `computeDerivedFieldUpdates`.
 * - Only `derivedFrom` **declared in the content config** is recomputed. The scanner's
 *   `detectDerivedHrefFields` guess deliberately stays out of the write path: it is a
 *   heuristic over at most three sampled values, and letting it overwrite files would turn a
 *   coincidence into data loss. Declaring the field opts into the recompute.
 * - Only **top-level** fields derive. A `derivedFrom` on a nested field is dropped at parse
 *   time (with a warning) — see `content-config-ast.ts` — so nothing here has to guess what
 *   a source name would mean inside an object.
 * - `patch` is the incoming update, and its absence means "this is a create". On an update
 *   only the fields `shouldRecomputeOnUpdate` accepts are touched; on a create everything
 *   declared is computed, because the file does not exist yet and has no authored value to
 *   preserve.
 *
 * Reads the config the same way `missingRequiredFields` does (`parseContentConfig` +
 * `deps.parseCache`), so no new dependency enters `EntryOpsDeps`.
 */
async function applyDerivedFields(
	deps: EntryOpsDeps,
	collection: string,
	frontmatter: Record<string, unknown>,
	patch?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const parsed = await parseContentConfig(deps.fs, deps.parseCache)
	const parsedCollection = parsed.get(collection)
	if (!parsedCollection) return frontmatter

	const updates = computeDerivedFieldUpdates(
		parsedCollection.fields
			.filter(field => patch === undefined || shouldRecomputeOnUpdate(field, frontmatter, patch))
			.map(field => ({
				name: field.name,
				derivedFrom: field.layout?.derivedFrom,
				derivedTransform: field.layout?.derivedTransform,
			})),
		frontmatter,
	)
	if (Object.keys(updates).length === 0) return frontmatter
	return { ...frontmatter, ...updates }
}

/**
 * Fill a declared `slug` field from the file slug the create is about to write at.
 *
 * The rule itself is `withEntrySlug` in `cms-types`, shared with the create forms so the one they
 * preview is the one that lands. This wrapper only supplies the collection's declared fields, read
 * the same way `applyDerivedFields` and `missingRequiredFields` read them (`parseContentConfig` +
 * `deps.parseCache`), so no new dependency enters `EntryOpsDeps`.
 *
 * Deliberately reads the *config*, not the scan: `scanCollections` infers a field from the entries
 * that exist, and a collection whose first entry is being created has none to infer from.
 */
async function applyEntrySlugField(
	deps: EntryOpsDeps,
	collection: string,
	frontmatter: Record<string, unknown>,
	slug: string,
): Promise<Record<string, unknown>> {
	const parsed = await parseContentConfig(deps.fs, deps.parseCache)
	const parsedCollection = parsed.get(collection)
	if (!parsedCollection) return frontmatter
	return withEntrySlug(parsedCollection.fields, frontmatter, slug)
}

/**
 * Whether an **update** should recompute this derived field, given the patch it carries and
 * the merged frontmatter that would land on disk.
 *
 * Two cases, and nothing else:
 *
 * 1. The patch carries the source field. The derivation is what the source means, so a write
 *    that moves the source moves the derived value with it — even when the patch never names
 *    it. (`updateEntry({ frontmatter: { category } })` refreshing `categoryHref` is the whole
 *    point of the feature.)
 * 2. The entry holds no derived value yet. Filling a hole is not an edit anybody has to
 *    notice, and it is what a create would have written.
 *
 * Everything else is left alone. An update that touches only the body, or only an unrelated
 * field, must not rewrite a value the author put there by hand: `categoryHref:
 * /kategorie/lide` overridden into `/lide` is a diff nobody asked for, produced by a save
 * that had nothing to do with it. `createEntry` skips this check entirely — a new file has no
 * hand-authored value to protect.
 */
function shouldRecomputeOnUpdate(field: ParsedField, frontmatter: Record<string, unknown>, patch: Record<string, unknown>): boolean {
	const source = field.layout?.derivedFrom
	if (source === undefined) return false
	if (Object.hasOwn(patch, source)) return true
	return isBlankFieldValue(frontmatter[field.name])
}

// ============================================================================
// Required-field validation
// ============================================================================

/**
 * Names of the collection's **schema-declared** required fields left empty by `frontmatter`.
 *
 * The predicate itself lives in `editor-write-model.ts`, shared with the content check —
 * see there for which fields the guard deliberately does not cover.
 *
 * Note on where `required` comes from — this reads the content config, never the
 * scanner, and that is the whole point. `scanCollections` *infers* `required` as
 * "the field is present in every scanned entry" (`mergeFieldObservations` in
 * `collection-scanner.ts`), so a collection holding a single entry marks everything
 * that entry happens to carry as required. Enforcing that as a hard invariant would
 * make such a collection impossible to extend — a second entry with a different set
 * of fields could never be written. Schema `required` has no such problem:
 * `applyParsedConfig` filters the scanned fields down to the schema's names and
 * `applyParsedFieldOverrides` then assigns `field.required = pf.required`
 * unconditionally, so `.optional()` → `false` and everything else → `true`.
 *
 * A collection absent from `content.config.ts` therefore yields `[]` — nobody declared
 * anything required there, so there is nothing to enforce and the write goes through.
 *
 * The rule itself lives in `blankRequiredFields` (`@nuasite/cms-types`), shared with every
 * collections UI — including which fields are exempt, and why.
 */
async function missingRequiredFields(deps: EntryOpsDeps, collection: string, frontmatter: Record<string, unknown>): Promise<string[]> {
	const parsed = await parseContentConfig(deps.fs, deps.parseCache)
	const parsedCollection = parsed.get(collection)
	if (!parsedCollection) return []

	return blankRequiredFields(parsedCollection.fields, frontmatter)
}

/** Name the offending fields — the text reaches the UI verbatim, where "validation failed" would be useless. */
function missingRequiredMessage(missing: string[]): string {
	return missing.length === 1
		? `Field "${missing[0]}" is required`
		: `Required fields are empty: ${missing.join(', ')}`
}

// ============================================================================
// Address check
// ============================================================================

/** How many removed addresses are remembered for a file, the latest ones. It counts addresses, not steps of undo: one step can remove several. */
const MAX_REMOVED_ADDRESSES = 30

/** The parts of an entry that can hold an address. A body is given only when it is written. */
interface EntryAddressSource {
	frontmatter: Record<string, unknown>
	body?: string
}

/**
 * Why a write is refused: it brings the entry an address that cannot be used, which it does not have yet. A write to
 * a list of sections can take one out and bring it back: that is how a removed section comes back with an undo.
 */
async function refusalOfWrite(
	deps: EntryOpsDeps,
	collection: string,
	sourcePath: string,
	written: EntryAddressSource,
	existing?: EntryAddressSource,
	isOfSections = false,
): Promise<string | null> {
	const fields = (await parseContentConfig(deps.fs, deps.parseCache)).get(collection)?.fields ?? []
	const addressesOf = ({ frontmatter, body = '' }: EntryAddressSource) => [
		...addressesInFields(frontmatter, fields),
		...addressesInMarkdown(body, sourcePath.endsWith('.mdx')),
	]
	const removed = (isOfSections && deps.removedAddresses?.get(sourcePath)) || new Set<string>()
	const refusal = refusalOfAddresses(addressesOf(written), () => existing ? [...addressesOf(existing), ...removed] : [])
	if (refusal || !isOfSections || !existing) return refusal

	const kept = new Set(addressesInFields(written.frontmatter, fields).map(({ address }) => address))
	// Only what was in the file gets here, so an edit cannot name an address and have it let through.
	for (const { address } of addressesInFields(existing.frontmatter, fields)) {
		if (kept.has(address) || isAllowedAddress(address)) continue
		// Added anew, it is the latest one.
		removed.delete(address)
		removed.add(address)
	}
	for (const oldest of [...removed].slice(0, -MAX_REMOVED_ADDRESSES)) removed.delete(oldest)
	if (removed.size > 0) deps.removedAddresses?.set(sourcePath, removed)
	return null
}

// ============================================================================
// Entry CRUD
// ============================================================================

export interface CreateEntryInput {
	collection: string
	slug: string
	frontmatter: Record<string, unknown>
	body?: string
	/** File extension override for data collections (e.g. 'json', 'yaml'). Defaults to 'md'. */
	fileExtension?: string
}

export interface UpdateEntryInput {
	collection: string
	slug: string
	/** Keys to merge into the entry. A key that is left out stays as it is. */
	frontmatter?: Record<string, unknown>
	/** Top-level keys to remove from the entry: JSON has no `undefined`, so a cleared value cannot travel in `frontmatter`. */
	unset?: string[]
	body?: string
	/** Find the items of a changed list again and leave the text of those that stayed, for a list of sections of a page. */
	keepListItems?: boolean
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

export async function getEntry(deps: EntryOpsDeps, collection: string, slug: string): Promise<GetEntryResult | null> {
	const sourcePath = await resolveEntryPath(deps, collection, slug)
	if (!sourcePath) return null

	// One read for both the parse and the hash: two reads could straddle someone else's write.
	const bytes = await deps.fs.readBytes(sourcePath)
	const raw = UTF8.decode(bytes)
	const sourceHash = digestBytes(bytes)

	if (isDataFile(sourcePath)) {
		const data = sourcePath.endsWith('.json') ? JSON.parse(raw) : yaml.parse(raw)
		return {
			content: '',
			frontmatter: (data && typeof data === 'object') ? data : {},
			sourcePath,
			sourceHash,
		}
	}

	const { frontmatter, content } = parseFrontmatter(raw)
	return { content, frontmatter, sourcePath, sourceHash }
}

export async function createEntry(deps: EntryOpsDeps, input: CreateEntryInput): Promise<MutationResult> {
	const { collection, slug, body = '' } = input
	// Before anything reads it: what the form left untouched is not written, and a list may not
	// carry a blank item. See `normalizeCreateWrite` and `withoutBlankArrayItems` — an untouched
	// optional object seeded as `{}`, or an unfilled row appended by "+ Add", fails the whole site build.
	const declared = (await parseContentConfig(deps.fs, deps.parseCache)).get(collection)?.fields ?? []
	const frontmatter = withoutBlankArrayItems(normalizeCreateWrite(declared, input.frontmatter))

	const normalizedSlug = slugify(slug)
	if (!normalizedSlug) {
		return { success: false, error: 'Could not generate a valid slug from the provided slug' }
	}

	const allowedExtensions = ['md', 'mdx', 'json', 'yaml', 'yml']
	const ext = input.fileExtension ?? 'md'
	if (!allowedExtensions.includes(ext)) {
		return { success: false, error: `Invalid file extension "${ext}". Allowed: ${allowedExtensions.join(', ')}` }
	}

	const isData = ext === 'json' || ext === 'yaml' || ext === 'yml'
	const layout = isData ? 'flat' : await detectCollectionMarkdownLayout(deps, collection)
	const collectionDir = await resolveCollectionDir(deps, collection)
	const sourcePath = layout === 'index'
		? path.posix.join(collectionDir, normalizedSlug, `index.${ext}`)
		: path.posix.join(collectionDir, `${normalizedSlug}.${ext}`)

	// Ahead of the required fields: nobody should fill in a form only to learn that there can be no second entry.
	const secondEntry = await refusalOfSingletonAddition(deps, sourcePath, collection)
	if (secondEntry) return { success: false, error: secondEntry }

	// The frontmatter copy of the slug first: this is the only place that knows the file name
	// the entry is about to get, and `withEntrySlug` explains why a create is the only write
	// allowed to fill it. Ahead of the derive on purpose — a field declared
	// `derivedFrom: 'slug'` then computes off the address being written instead of the hole the
	// caller left, which is the case that sent entries out with an empty `url_path`.
	const seeded = await applyEntrySlugField(deps, collection, frontmatter, normalizedSlug)

	// Derived fields next: a required-but-visible derived field must be judged on the value
	// it is about to be given, not on the hole the caller left. `resolved` is what both
	// branches below serialize, so the markdown and the data file agree by construction.
	const resolved = await applyDerivedFields(deps, collection, seeded)

	// Hard invariant, ahead of every path that could touch the disk — the markdown and
	// the data branch below both write exactly `{ ...resolved }`, so one check covers
	// `.md`/`.mdx` frontmatter and `.json`/`.yaml`/`.yml` data files alike.
	const missing = await missingRequiredFields(deps, collection, resolved)
	if (missing.length > 0) {
		return { success: false, error: missingRequiredMessage(missing) }
	}

	const refusal = await refusalOfWrite(deps, collection, sourcePath, { frontmatter: resolved, body: isData ? '' : body })
	if (refusal) return { success: false, error: refusal }

	let fileContent: string
	if (isData) {
		fileContent = ext === 'json'
			? JSON.stringify({ ...resolved }, null, 2) + '\n'
			: yaml.stringify({ ...resolved })
	} else {
		fileContent = serializeFrontmatter({ ...resolved }, body)
	}

	if (await deps.fs.exists(sourcePath)) {
		return { success: false, error: `File already exists: ${sourcePath}` }
	}

	try {
		await deps.fs.writeFile(sourcePath, fileContent)
		// The file before it may have been deleted outside the editor.
		deps.removedAddresses?.delete(sourcePath)
		return { success: true, sourcePath }
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}
}

export async function updateEntry(deps: EntryOpsDeps, input: UpdateEntryInput): Promise<MutationResult> {
	const sourcePath = await resolveEntryPath(deps, input.collection, input.slug)
	if (!sourcePath) {
		return { success: false, error: `Entry not found: ${input.collection}/${input.slug}` }
	}

	// The incoming patch only — never the merged record. Cleaning what is already on disk would
	// rewrite lists this edit never touched, and a save must change what the editor changed.
	// A removed key goes on as `undefined`: the required check then sees it as blank, and no writer below writes it.
	const patch = {
		...withoutBlankArrayItems(input.frontmatter ?? {}),
		...Object.fromEntries((input.unset ?? []).map(key => [key, undefined])),
	}

	try {
		if (isDataFile(sourcePath)) {
			const raw = await deps.fs.readFile(sourcePath)
			const existing = sourcePath.endsWith('.json') ? JSON.parse(raw) : yaml.parse(raw)
			const merged: Record<string, unknown> = { ...(existing ?? {}), ...patch }

			// Recompute from the merged result, so a patch that carries only the source field
			// still refreshes the derived one. Ahead of the required check for the same reason
			// as in `createEntry`. The patch goes along so a write that never touches a source
			// leaves the value the author put there alone — see `shouldRecomputeOnUpdate`.
			const resolved = await applyDerivedFields(deps, input.collection, merged, patch)

			// Validate the merged result, not the incoming patch: a patch that omits a
			// required field is fine when the file already carries it, and a patch that
			// blanks one must be rejected even though the field itself is present.
			const missing = await missingRequiredFields(deps, input.collection, resolved)
			if (missing.length > 0) {
				return { success: false, error: missingRequiredMessage(missing) }
			}

			const present = { frontmatter: existing ?? {} }
			const refusal = await refusalOfWrite(deps, input.collection, sourcePath, { frontmatter: resolved }, present, input.keepListItems)
			if (refusal) return { success: false, error: refusal }

			// Only what changed is rewritten: the file keeps its comments, quoting and indentation.
			const output = sourcePath.endsWith('.json')
				? stringifyJsonLike(raw, resolved)
				: editYamlSource(raw, resolved, input.keepListItems) ?? yaml.stringify(resolved)
			await deps.fs.writeFile(sourcePath, output)
		} else {
			const raw = await deps.fs.readFile(sourcePath)
			const existing = parseFrontmatter(raw)

			const mergedFrontmatter: Record<string, unknown> = {
				...existing.frontmatter,
				...patch,
			}

			// Same rule as the data branch: recompute the derived fields off the merged
			// frontmatter — bounded by the patch, so a body-only save rewrites nothing — then
			// validate what is actually going to disk.
			const resolvedFrontmatter = await applyDerivedFields(deps, input.collection, mergedFrontmatter, patch)

			const missing = await missingRequiredFields(deps, input.collection, resolvedFrontmatter)
			if (missing.length > 0) {
				return { success: false, error: missingRequiredMessage(missing) }
			}

			const written = { frontmatter: resolvedFrontmatter, body: input.body }
			const present = { frontmatter: existing.frontmatter, body: existing.content }
			const refusal = await refusalOfWrite(deps, input.collection, sourcePath, written, present, input.keepListItems)
			if (refusal) return { success: false, error: refusal }

			let finalContent = input.body ?? existing.content

			if (sourcePath.endsWith('.mdx')) {
				// Resolve component definitions internally (no manifest needed): scan the
				// component directories so MDX imports can be injected for used components.
				const componentDefinitions = await deps.resolveComponentDefinitions()
				finalContent = ensureMdxImports(finalContent, sourcePath, componentDefinitions)
			}

			const bodyChanged = finalContent !== existing.content
			await deps.fs.writeFile(sourcePath, withFrontmatterEdited(raw, resolvedFrontmatter, finalContent, bodyChanged, input.keepListItems))
		}

		return { success: true, sourcePath }
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}
}

export async function deleteEntry(deps: EntryOpsDeps, collection: string, slug: string): Promise<MutationResult> {
	const sourcePath = await resolveEntryPath(deps, collection, slug)
	if (!sourcePath) {
		return { success: false, error: `Entry not found: ${collection}/${slug}` }
	}

	const refusal = await refusalOfSingletonLoss(deps, collection, sourcePath, 'deleted')
	if (refusal) return { success: false, error: refusal }

	try {
		await deps.fs.remove(sourcePath)
		// Another entry at this path never had them.
		deps.removedAddresses?.delete(sourcePath)
		return { success: true, sourcePath }
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}
}

export async function renameEntry(deps: EntryOpsDeps, collection: string, from: string, to: string): Promise<MutationResult> {
	const sourcePath = await resolveEntryPath(deps, collection, from)
	if (!sourcePath) {
		return { success: false, error: `Entry not found: ${collection}/${from}` }
	}

	const normalizedSlug = slugify(to)
	if (!normalizedSlug) {
		return { success: false, error: 'Invalid slug' }
	}

	// Read before anything moves: the version a rename reports is the one it moved, and this read is
	// how the filesystem it runs over learns it (a staged commit also holds the file to it).
	try {
		await deps.fs.readBytes(sourcePath)
	} catch {
		return { success: false, error: `Entry not found: ${collection}/${from}` }
	}

	const { moveFrom, moveTo, previousSlug, newSourcePath } = renameTarget(sourcePath, from, normalizedSlug)

	if (moveFrom === moveTo) {
		return { success: true, sourcePath: newSourcePath }
	}

	const refusal = await refusalOfSingletonLoss(deps, collection, sourcePath, 'renamed', moveFrom)
		?? await refusalOfSingletonAddition(deps, newSourcePath)
	if (refusal) return { success: false, error: refusal }

	if (await deps.fs.exists(moveTo)) {
		return { success: false, error: `Already exists: ${normalizedSlug}` }
	}

	try {
		await deps.fs.rename(moveFrom, moveTo)
		deps.removedAddresses?.delete(sourcePath)
		deps.removedAddresses?.delete(newSourcePath)
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}

	// Outside the try above, and deliberately: the file has moved, so the rename the caller asked
	// for happened. Reporting `success: false` because the frontmatter touch-up hit something
	// would leave the editor showing "rename failed" while pointing at a slug that no longer
	// resolves. `syncRenamedEntrySlug` answers for itself instead — it never throws, and it
	// declines rather than writing a file it did not fully understand.
	await syncRenamedEntrySlug(deps, collection, newSourcePath, previousSlug, normalizedSlug)
	return { success: true, sourcePath: newSourcePath }
}

/** What a rename moves, where to, and what the entry's slug was before it. */
interface RenameTarget {
	/** The path to move. The entry file in a flat layout; the folder that carries the slug otherwise. */
	moveFrom: string
	moveTo: string
	/** Where the entry file itself ends up — what the caller reports and the slug sync patches. */
	newSourcePath: string
	previousSlug: string
}

/**
 * Resolve a rename against the entry's layout.
 *
 * Two markdown layouts to answer for, and `createEntry` writes both (see
 * `detectCollectionMarkdownLayout`): a flat `<slug>.md`, and a folder layout where the *directory*
 * carries the slug and the file inside it is always `index.md`.
 *
 * The folder layout is identified the way `resolveEntryPath` found the file to begin with — an
 * `index` file whose parent directory is named for the entry — and not by the file name alone. A
 * flat entry may perfectly well be called `index.md` (a collection's own landing page usually is),
 * `resolveEntryPath` checks the flat candidate first so that is what it resolves to, and reading
 * `'index'` as "this is a folder layout" then treated the *collection* directory as the entry's:
 * renaming it moved the file out of the collection entirely and left a stray directory at the
 * content root.
 *
 * Where it is the folder layout, the folder is what moves. Colocating assets is the reason to use
 * it, and `image()` and relative frontmatter paths resolve against the entry file — moving
 * `index.md` alone would leave `cover: ./cover.jpg` pointing at a file that is no longer beside
 * it, which fails the build rather than the rename.
 */
function renameTarget(sourcePath: string, from: string, normalizedSlug: string): RenameTarget {
	const lastSlash = sourcePath.lastIndexOf('/')
	const dir = lastSlash >= 0 ? sourcePath.slice(0, lastSlash) : ''
	const fileName = lastSlash >= 0 ? sourcePath.slice(lastSlash + 1) : sourcePath
	const ext = fileExtension(fileName)
	const baseName = fileName.slice(0, fileName.length - ext.length - 1)

	const parentSlash = dir.lastIndexOf('/')
	const dirName = parentSlash >= 0 ? dir.slice(parentSlash + 1) : dir
	if (baseName !== 'index' || dir === '' || dirName !== from) {
		const newSourcePath = dir ? `${dir}/${normalizedSlug}.${ext}` : `${normalizedSlug}.${ext}`
		return { moveFrom: sourcePath, moveTo: newSourcePath, newSourcePath, previousSlug: baseName }
	}

	const parentDir = parentSlash >= 0 ? dir.slice(0, parentSlash) : ''
	const newDir = parentDir ? `${parentDir}/${normalizedSlug}` : normalizedSlug
	return { moveFrom: dir, moveTo: newDir, newSourcePath: `${newDir}/index.${ext}`, previousSlug: dirName }
}

/**
 * Move the frontmatter copy of the slug along with the file, and recompute what derives from it.
 *
 * `createEntry` seeds a declared `slug` field from the file name, which makes a rename the one
 * operation that can leave the two copies disagreeing: the file becomes `vecirek-2026.md` while
 * the frontmatter still says `vecirek-ve-vile`, and a `pathname` spec or a `derivedFrom: 'slug'`
 * field goes on resolving the old URL. `withRenamedEntrySlug` decides whether the copy is the
 * file's to move (see it for the cases it declines), and the derive runs with the new slug as its
 * patch so it takes the same path an `updateEntry` that moved the source field would.
 *
 * Runs after the rename and writes through the new path, so nothing here depends on the entry
 * being resolvable under its new slug yet. It touches the file only when something changed, and a
 * collection with no declared `slug` field never reaches the write at all.
 */
async function syncRenamedEntrySlug(
	deps: EntryOpsDeps,
	collection: string,
	sourcePath: string,
	previousSlug: string,
	nextSlug: string,
): Promise<void> {
	try {
		const parsed = await parseContentConfig(deps.fs, deps.parseCache)
		const parsedCollection = parsed.get(collection)
		// No declared `slug` field, no copy to move — and the file is never opened, so a rename in
		// every other collection stays the pure move it has always been.
		if (!parsedCollection?.fields.some(field => field.name === ENTRY_SLUG_FIELD)) return

		const document = openEntryDocument(sourcePath, await deps.fs.readFile(sourcePath))
		if (!document) return

		const moved = withRenamedEntrySlug(parsedCollection.fields, document.record, previousSlug, nextSlug)
		if (moved === document.record) return

		const resolved = await applyDerivedFields(deps, collection, moved, { [ENTRY_SLUG_FIELD]: nextSlug })
		const updates = changedTextKeys(document.record, resolved)
		if (Object.keys(updates).length === 0) return

		await deps.fs.writeFile(sourcePath, document.withKeys(updates))
	} catch {
		// The rename itself is done and correct; this is the copy catching up. Leaving it stale is
		// the state every entry was in before the rule existed, and it is the only outcome here
		// that cannot make things worse — so a failure to read or write is swallowed rather than
		// turned into a half-applied entry or a rename reported as failed.
	}
}

/** The string-valued keys `after` changed, which is all this write path ever produces. */
function changedTextKeys(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, string> {
	const updates: Record<string, string> = {}
	for (const [key, value] of Object.entries(after)) {
		if (typeof value === 'string' && value !== before[key]) updates[key] = value
	}
	return updates
}

/** An entry's frontmatter, readable as a value and editable without rewriting the rest of the file. */
interface EntryDocument {
	/** The frontmatter as a plain record, for the rules that reason over it. */
	record: Record<string, unknown>
	/** The whole file with `updates` applied and everything else — comments included — left alone. */
	withKeys(updates: Record<string, string>): string
}

/**
 * Open an entry for a *targeted* frontmatter edit, or decline.
 *
 * Two reasons this exists rather than `parseFrontmatter` → `serializeFrontmatter`, and both are
 * about a rename being a move, not an edit:
 *
 * - **Comments survive.** `serializeFrontmatter` builds a fresh `yaml.Document` from a plain
 *   object, which drops every comment in the block — including the `@position` and `@group`
 *   directives `parseFieldDirectives` reads back as layout. A rename that silently restyled the
 *   author's frontmatter would be a worse bug than the stale slug it set out to fix.
 * - **An unparseable file is left alone.** `parseFrontmatter` reports invalid YAML as `{}`, and a
 *   writer that believes it rewrites the entry down to the one key it just filled in. `null` here
 *   means "not understood", and nothing downstream may write.
 */
function openEntryDocument(sourcePath: string, raw: string): EntryDocument | null {
	if (sourcePath.endsWith('.json')) {
		let parsed: unknown
		try {
			parsed = JSON.parse(raw)
		} catch {
			return null
		}
		if (!isPlainRecord(parsed)) return null
		const record = parsed
		return { record, withKeys: updates => JSON.stringify({ ...record, ...updates }, null, 2) + '\n' }
	}

	if (isDataFile(sourcePath)) return openYamlDocument(raw, block => block)

	const leading = raw.length - raw.trimStart().length
	const lines = raw.slice(leading).split('\n')
	if (lines[0]?.trimEnd() !== '---') return null
	const endLineIndex = lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---')
	if (endLineIndex === -1) return null

	const body = lines.slice(endLineIndex + 1).join('\n')
	return openYamlDocument(lines.slice(1, endLineIndex).join('\n'), block => `---\n${block.trimEnd()}\n---\n${body}`)
}

/** A YAML source and the file it sits in, edited key by key so the document's own formatting stays. */
function openYamlDocument(source: string, reassemble: (block: string) => string): EntryDocument | null {
	const doc = yaml.parseDocument(source)
	if (doc.errors.length > 0) return null
	const parsed: unknown = doc.toJS()
	// An empty block parses to `null` and is a map waiting to happen — `doc.set` creates it. A
	// block that parses to a list or a scalar is something else entirely, and not ours to edit.
	if (parsed !== null && !isPlainRecord(parsed)) return null

	return {
		record: parsed ?? {},
		withKeys(updates) {
			for (const [key, value] of Object.entries(updates)) {
				const scalar = new yaml.Scalar(value)
				// The quoting `serializeFrontmatter` applies, for the same reason: an unquoted
				// `2026-01-01` reads back as a Date, and a slug is a string.
				if (YAML_DATE_PATTERN.test(value)) scalar.type = yaml.Scalar.QUOTE_SINGLE
				doc.set(key, scalar)
			}
			return reassemble(doc.toString())
		},
	}
}

// ============================================================================
// Entry-frontmatter array ops
// ============================================================================

export interface AddArrayItemInput {
	collection: string
	slug: string
	field: string
	value: unknown
	index?: number
}

export interface RemoveArrayItemInput {
	collection: string
	slug: string
	field: string
	index: number
}

/**
 * Read the entry's frontmatter/data object as a plain object, plus the markdown
 * body (empty for data files). Returns the resolved source path so callers can
 * write back through the same representation.
 */
async function loadEntryFrontmatter(
	deps: EntryOpsDeps,
	collection: string,
	slug: string,
): Promise<{ sourcePath: string; frontmatter: Record<string, unknown>; body: string; data: boolean } | null> {
	const sourcePath = await resolveEntryPath(deps, collection, slug)
	if (!sourcePath) return null

	const raw = await deps.fs.readFile(sourcePath)
	if (isDataFile(sourcePath)) {
		const parsed = sourcePath.endsWith('.json') ? JSON.parse(raw) : yaml.parse(raw)
		return { sourcePath, frontmatter: (parsed && typeof parsed === 'object') ? parsed : {}, body: '', data: true }
	}
	const { frontmatter, content } = parseFrontmatter(raw)
	return { sourcePath, frontmatter, body: content, data: false }
}

async function writeEntryFrontmatter(
	deps: EntryOpsDeps,
	loaded: { sourcePath: string; frontmatter: Record<string, unknown>; body: string; data: boolean },
): Promise<void> {
	if (loaded.data) {
		const output = loaded.sourcePath.endsWith('.json')
			? JSON.stringify(loaded.frontmatter, null, 2) + '\n'
			: yaml.stringify(loaded.frontmatter)
		await deps.fs.writeFile(loaded.sourcePath, output)
		return
	}
	await deps.fs.writeFile(loaded.sourcePath, serializeFrontmatter(loaded.frontmatter, loaded.body))
}

/**
 * The item fields a repeater declares in `content.config.ts`, or `[]` when it declares none.
 *
 * Only top-level repeaters are resolved, which is the only shape `addArrayItem` is called for.
 */
async function repeaterItemFields(deps: EntryOpsDeps, collection: string, field: string): Promise<RepeaterItemField[]> {
	const parsed = await parseContentConfig(deps.fs, deps.parseCache)
	const declared = parsed.get(collection)?.fields.find(candidate => candidate.name === field)
	if (!declared || declared.type !== 'array' || declared.itemType !== 'object') return []
	return (declared.fields ?? []).map(item => ({
		name: item.name,
		type: item.type,
		required: item.required,
		hidden: item.layout?.hidden,
	}))
}

/**
 * Seed the required keys a client left out of an appended item.
 *
 * The backstop for the "+ Add" hole. Both first-party editors now send a seeded item, but this
 * path is reachable by any client — an older editor, a script, the HTTP API directly — and an
 * item missing a required key is frontmatter the next build refuses. Whatever the client did
 * send wins: this only adds keys, never rewrites a value someone chose.
 */
function seedItem(value: unknown, fields: RepeaterItemField[]): unknown {
	if (fields.length === 0 || typeof value !== 'object' || value === null || Array.isArray(value)) return value
	const item: Record<string, unknown> = { ...value }
	for (const [key, seeded] of Object.entries(newRepeaterItem(fields))) {
		if (!Object.hasOwn(item, key) || item[key] === undefined) item[key] = seeded
	}
	return item
}

export async function addArrayItem(deps: EntryOpsDeps, input: AddArrayItemInput): Promise<MutationResult> {
	const loaded = await loadEntryFrontmatter(deps, input.collection, input.slug)
	if (!loaded) {
		return { success: false, error: `Entry not found: ${input.collection}/${input.slug}` }
	}

	const current = loaded.frontmatter[input.field]
	const array = Array.isArray(current) ? current.slice() : current === undefined ? [] : null
	if (array === null) {
		return { success: false, error: `Field "${input.field}" is not an array` }
	}

	// A field may be absent; an item in a list may not, so a blank one is frontmatter the next
	// build refuses. Refused rather than dropped: a client that asked for an append should not
	// be told it happened when nothing was written.
	if (isBlankFieldValue(input.value)) {
		return { success: false, error: `Refusing to append an empty item to "${input.field}" — fill it in, or leave the list alone` }
	}

	const index = input.index ?? array.length
	const clamped = Math.max(0, Math.min(index, array.length))
	array.splice(clamped, 0, seedItem(input.value, await repeaterItemFields(deps, input.collection, input.field)))
	const written = { ...loaded.frontmatter, [input.field]: array }
	const refusal = await refusalOfWrite(deps, input.collection, loaded.sourcePath, { frontmatter: written }, { frontmatter: loaded.frontmatter })
	if (refusal) return { success: false, error: refusal }
	loaded.frontmatter = written

	try {
		await writeEntryFrontmatter(deps, loaded)
		return { success: true, sourcePath: loaded.sourcePath }
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}
}

export async function removeArrayItem(deps: EntryOpsDeps, input: RemoveArrayItemInput): Promise<MutationResult> {
	const loaded = await loadEntryFrontmatter(deps, input.collection, input.slug)
	if (!loaded) {
		return { success: false, error: `Entry not found: ${input.collection}/${input.slug}` }
	}

	const current = loaded.frontmatter[input.field]
	if (!Array.isArray(current)) {
		return { success: false, error: `Field "${input.field}" is not an array` }
	}
	if (input.index < 0 || input.index >= current.length) {
		return { success: false, error: `Index out of bounds: ${input.index}` }
	}

	const array = current.slice()
	array.splice(input.index, 1)
	loaded.frontmatter[input.field] = array

	try {
		await writeEntryFrontmatter(deps, loaded)
		return { success: true, sourcePath: loaded.sourcePath }
	} catch (error) {
		return { success: false, error: errorMessage(error) }
	}
}

/** Re-export for tests / parity consumers needing the collection's entry list. */
export async function listCollectionEntries(deps: EntryOpsDeps, collection: string): Promise<CollectionEntryInfo[]> {
	const collections = await scanCollections(deps.fs, deps.contentDir, deps.parseCache)
	return collections[collection]?.entries ?? []
}
