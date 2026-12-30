import { expect, test } from 'bun:test'
import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { createDevMiddleware } from '../../src/dev-middleware'
import { ManifestWriter } from '../../src/manifest-writer'
import { withTempDir } from '../utils'
import { defaultMockConfig } from '../utils/mocks'

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void

withTempDir('dev middleware with two requests for a page at once', () => {
	test('the one that started first leaves the manifest of the other, though the site answers it last', async () => {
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

		/** Starts a request; the returned function is the site answering it, and resolves once the response is sent. */
		const request = () => {
			const req = new IncomingMessage(new Socket())
			req.url = '/'
			const res = new ServerResponse(req)
			const sent = Promise.withResolvers<void>()
			res.end = (() => {
				sent.resolve()
				return res
			}) as ServerResponse['end']
			htmlMiddleware(req, res, () => {})
			return (heading: string) => {
				res.setHeader('content-type', 'text/html')
				res.end(`<html><body><h1>${heading}</h1></body></html>`)
				return sent.promise
			}
		}

		const answerFirst = request()
		const answerSecond = request()
		await answerSecond('Hello again')
		await answerFirst('Hello world')

		const texts = Object.values(manifestWriter.getPageManifest('/')?.entries ?? {}).map(entry => entry.text)
		expect(texts).toEqual(['Hello again'])
	})
})
