import { expect, test } from 'bun:test'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { createDevMiddleware } from '../../src/dev-middleware'
import { ManifestWriter } from '../../src/manifest-writer'
import { withTempDir } from '../utils'
import { defaultMockConfig } from '../utils/mocks'

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void

/** The middleware of the pages, with the requests it gets and the texts in the manifest it records. */
function devServer() {
	const middlewares: Middleware[] = []
	const manifestWriter = new ManifestWriter('cms-manifest.json')
	createDevMiddleware(
		{ middlewares: { use: middleware => middlewares.push(middleware) }, transformIndexHtml: async (_url, html) => html },
		{ ...defaultMockConfig, manifestFile: 'cms-manifest.json', seo: {} },
		manifestWriter,
		{},
		{ value: 0 },
		{ maxUploadSize: 1024 },
	)
	const htmlMiddleware = middlewares.at(-1)
	if (!htmlMiddleware) throw new Error('No middleware was added')

	/** Starts a request; the returned function is the site answering it, and resolves with the body sent to the browser. */
	const request = (url = '/') => {
		const req = new IncomingMessage(new Socket())
		req.url = url
		const res = new ServerResponse(req)
		const sent = Promise.withResolvers<string>()
		res.end = ((body: unknown) => {
			sent.resolve(String(body))
			return res
		}) as ServerResponse['end']
		htmlMiddleware(req, res, () => {})
		return (heading: string, status = 200) => {
			res.statusCode = status
			res.setHeader('content-type', 'text/html')
			// In two parts, as Astro writes a page.
			res.write('<html><body>')
			res.end(`<h1>${heading}</h1></body></html>`)
			return sent.promise
		}
	}
	const recorded = (page = '/') => Object.values(manifestWriter.getPageManifest(page)?.entries ?? {}).map(entry => entry.text)
	return { request, recorded }
}

withTempDir('dev middleware with two requests for a page at once', () => {
	test('the one that started first leaves the manifest of the other, though the site answers it last', async () => {
		const { request, recorded } = devServer()
		const answerFirst = request()
		const answerSecond = request()
		await answerSecond('Hello again')
		await answerFirst('Hello world')
		expect(recorded()).toEqual(['Hello again'])
	})

	test('one that fails leaves the manifest to the other, whichever is answered first', async () => {
		for (const isFailureFirst of [true, false]) {
			const { request, recorded } = devServer()
			const answerFirst = request()
			const answerSecond = request()
			const fail = async () => {
				expect(await answerSecond('Failed', 500)).toBe('<html><body><h1>Failed</h1></body></html>')
			}
			if (isFailureFirst) await fail()
			expect(await answerFirst('Hello world')).toContain('data-cms-id')
			if (!isFailureFirst) await fail()
			expect(recorded()).toEqual(['Hello world'])
		}
	})

	test("the site's own error page is recorded, though it is answered as an error", async () => {
		const { request, recorded } = devServer()
		for (const page of ['/500', '/cs/500']) {
			expect(await request(page)('Something broke', 500)).toContain('data-cms-id')
			expect(recorded(page)).toEqual(['Something broke'])
		}
	})
})
