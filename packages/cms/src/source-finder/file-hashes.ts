import { projectFiles } from '../project/context.ts'
import type { ManifestEntry } from '../types.ts'
import { generateSourceHash, resolveSourcePath } from '../utils.ts'

/** Note in each entry the hash of the file its line counts in, so a save can tell whether that file is still the same. */
export async function withSourceFileHashes(entries: Record<string, ManifestEntry>): Promise<Record<string, ManifestEntry>> {
	const paths = new Set(Object.values(entries).flatMap(({ sourcePath }) => sourcePath ? [sourcePath] : []))
	const hashes = new Map<string, string>()
	await Promise.all([...paths].map(async sourcePath => {
		const content = await projectFiles().readFile(resolveSourcePath(sourcePath)).catch(() => undefined)
		if (content !== undefined) hashes.set(sourcePath, generateSourceHash(content))
	}))
	return Object.fromEntries(
		Object.entries(entries).map(([id, entry]) => {
			const sourceFileHash = entry.sourcePath && hashes.get(entry.sourcePath)
			return [id, sourceFileHash ? { ...entry, sourceFileHash } : entry]
		}),
	)
}
