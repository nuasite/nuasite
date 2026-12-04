import { describe, expect, test } from 'bun:test'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createDevMiddleware } from '../../src/dev-middleware'
import { ManifestWriter } from '../../src/manifest-writer'
import type { CmsMarkerOptions } from '../../src/types'
import { defaultMockConfig } from '../utils/mocks'

/** The wire name a host sends; spelled out, since a host in another repository sends it literally. */
const READ_ONLY = 'x-nua-read-only'

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void | Promise<void>

const config: Required<CmsMarkerOptions> = {
	...defaultMockConfig,
	manifestFile: 'cms-manifest.json',
	seo: {},
}

interface Outcome {
	/** The request went past every CMS middleware, on to the site (Vite, Astro). */
	passedOn: boolean
	status: number
	body: string
}

function setUp() {
	const middlewares: Middleware[] = []
	const server = {
		middlewares: { use: (middleware: Middleware) => void middlewares.push(middleware) },
		transformIndexHtml: async (_url: string, html: string) => html,
	}
	const manifestWriter = new ManifestWriter('cms-manifest.json')
	manifestWriter.addPage('/about', {}, {})
	createDevMiddleware(server, config, manifestWriter, {}, { value: 0 }, { maxUploadSize: 1024 })

	return async function request(url: string, headers: Record<string, string> = {}): Promise<Outcome> {
		const req = Object.assign(Object.create(null), { url, method: 'GET', headers })
		const outcome: Outcome = { passedOn: false, status: 200, body: '' }
		let done!: () => void
		const finished = new Promise<void>(resolve => {
			done = resolve
		})
		const res = {
			statusCode: 200,
			headersSent: false,
			setHeader: () => res,
			getHeader: () => undefined,
			removeHeader: () => undefined,
			write: () => true,
			end: (chunk?: string) => {
				outcome.status = res.statusCode
				outcome.body = chunk ?? ''
				done()
				return res
			},
		}
		const run = (index: number): void => {
			const middleware = middlewares[index]
			if (middleware === undefined) {
				outcome.passedOn = true
				done()
				return
			}
			void middleware(req, res as unknown as ServerResponse, () => run(index + 1))
		}
		run(0)
		await finished
		return outcome
	}
}

describe('dev middleware: a read-only request', () => {
	test('an editor gets the page manifest', async () => {
		const request = setUp()
		const outcome = await request('/about.json')
		expect(outcome.passedOn).toBe(false)
		expect(JSON.parse(outcome.body).page).toBe('/about')
	})

	test('a read-only request does not get the page manifest; the path goes on to the site', async () => {
		const request = setUp()
		const outcome = await request('/about.json', { [READ_ONLY]: '1' })
		expect(outcome.passedOn).toBe(true)
	})

	test('a read-only request does not get the global CMS manifest', async () => {
		const request = setUp()
		expect((await request('/cms-manifest.json')).passedOn).toBe(false)
		expect((await request('/cms-manifest.json', { [READ_ONLY]: '1' })).passedOn).toBe(true)
	})

	test('a read-only request is refused a /@fs/ source read', async () => {
		const request = setUp()
		for (
			const url of [
				'/@fs/project/src/pages/index.astro',
				'/@fs/project/astro.config.mjs?import',
				'/./@fs/project/src/env.ts',
				'//@fs/project/package.json',
			]
		) {
			const outcome = await request(url, { [READ_ONLY]: '1' })
			expect({ url, passedOn: outcome.passedOn, status: outcome.status }).toEqual({ url, passedOn: false, status: 403 })
		}
	})

	test('an imported image under /@fs/ still loads for a read-only request: Astro dev renders `.src` of one there', async () => {
		const request = setUp()
		const outcome = await request('/@fs/project/src/assets/hero.jpg?origWidth=800&origHeight=600&origFormat=jpg', { [READ_ONLY]: '1' })
		expect(outcome.passedOn).toBe(true)
	})

	test('an editor reads /@fs/', async () => {
		const request = setUp()
		expect((await request('/@fs/project/src/pages/index.astro')).passedOn).toBe(true)
	})
})
