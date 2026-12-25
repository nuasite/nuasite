import { projectFiles } from '../project/context.ts'
import type { Attribute, ManifestEntry } from '../types.ts'
import { generateSourceHash, resolveSourcePath } from '../utils.ts'

/** Note in each entry the hash of the file its line counts in, so a save can tell whether that file is still the same. */
export async function withSourceFileHashes(entries: Record<string, ManifestEntry>): Promise<Record<string, ManifestEntry>> {
	const placesOf = ({ attributes, colorClasses }: ManifestEntry) => [...Object.values(attributes ?? {}), ...Object.values(colorClasses ?? {})]
	const paths = new Set(
		Object.values(entries).flatMap(entry => [entry, ...placesOf(entry)]).flatMap(({ sourcePath }) => sourcePath ? [sourcePath] : []),
	)
	const hashes = new Map<string, string>()
	await Promise.all([...paths].map(async sourcePath => {
		const content = await projectFiles().readFile(resolveSourcePath(sourcePath)).catch(() => undefined)
		if (content !== undefined) hashes.set(sourcePath, generateSourceHash(content))
	}))
	// A class or an attribute can be in another file than the text.
	const hashed = <T extends { sourcePath?: string }>(place: T): T => {
		const sourceFileHash = place.sourcePath && hashes.get(place.sourcePath)
		return sourceFileHash ? { ...place, sourceFileHash } : place
	}
	const allHashed = (places: Record<string, Attribute>) => Object.fromEntries(Object.entries(places).map(([name, place]) => [name, hashed(place)]))
	return Object.fromEntries(
		Object.entries(entries).map(([id, entry]) => [id, {
			...hashed(entry),
			...(entry.attributes ? { attributes: allHashed(entry.attributes) } : {}),
			...(entry.colorClasses ? { colorClasses: allHashed(entry.colorClasses) } : {}),
		}]),
	)
}
