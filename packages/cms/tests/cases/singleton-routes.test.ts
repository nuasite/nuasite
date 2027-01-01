import { createCmsCore, createNodeFs } from '@nuasite/cms-core'
import { expect, test } from 'bun:test'
import { resetProjectRoot, setProjectRoot } from '../../src/config'
import { expectedDeletions } from '../../src/expected-deletions'
import { handleCmsApiRequest } from '../../src/handlers/api-routes'
import { ManifestWriter } from '../../src/manifest-writer'
import { withTempDir } from '../utils'

const CONFIG = `import { defineCmsSingleton, n } from '@nuasite/cms'
import { glob } from 'astro/loaders'
const home = defineCmsSingleton({
	loader: glob({ pattern: 'home.json', base: './src/content/pages' }),
	schema: n.object({ title: n.text() }),
})
export const collections = { home }
`
const FILE = 'src/content/pages/home.json'

// The routes of the in-page editor name a file, and take its folder (`pages`) for the collection (`home`).
withTempDir('the entry of a singleton in the editor API', (getCtx) => {
	async function post(route: string, body: unknown): Promise<{ success: boolean; error?: string }> {
		const root = getCtx().tempDir
		const fs = createNodeFs(root)
		setProjectRoot(root)
		try {
			const request = new Request(`http://localhost/_nua/cms/${route}`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
			})
			const response = await handleCmsApiRequest(route, request, {
				manifestWriter: new ManifestWriter('cms-manifest.json'),
				core: createCmsCore(fs),
				fs,
				projectRoot: root,
				contentDir: 'src/content',
				maxUploadSize: 1024,
			})
			return await response.json()
		} finally {
			resetProjectRoot()
		}
	}

	test('is not deleted, renamed or joined by a second one', async () => {
		const ctx = getCtx()
		await ctx.writeFile('src/content.config.ts', CONFIG)
		await ctx.writeFile(FILE, '{ "title": "Home" }')
		const pending = expectedDeletions.size

		const answers = [
			await post('markdown/delete', { filePath: FILE }),
			await post('markdown/rename', { filePath: FILE, newSlug: 'start' }),
			await post('markdown/create', { collection: 'home', title: 'Copy', slug: 'copy', frontmatter: { title: 'Copy' }, fileExtension: 'json' }),
		]

		for (const answer of answers) expect(answer).toEqual({ success: false, error: expect.stringContaining('"home"') })
		expect(await createNodeFs(ctx.tempDir).glob('src/content/**/*')).toEqual([FILE])
		// A refused delete does not leave the dev server waiting for the file to go.
		expect(expectedDeletions.size).toBe(pending)
	})
})
