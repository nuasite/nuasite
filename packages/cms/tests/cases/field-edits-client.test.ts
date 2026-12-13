import { afterEach, describe, expect, test } from 'bun:test'
import { fieldEntryKey, saveFieldEdits } from '../../src/editor/api'

const realFetch = globalThis.fetch

afterEach(() => {
	globalThis.fetch = realFetch
})

/** A field route that answers each write with the next hash, or refuses the address named `refused`. */
function stubFieldRoute(sent: Array<Record<string, unknown>>) {
	let n = 0
	globalThis.fetch = (async (_url: string, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body))
		sent.push(body)
		if (String(body.address).includes('refused')) return Response.json({ success: false, error: 'changed' }, { status: 409 })
		return Response.json({ success: true, sourceHash: `h${++n}` })
	}) as typeof fetch
}

describe('saveFieldEdits', () => {
	test('sends the hash the entry was loaded against, then the one each write left', async () => {
		const sent: Array<Record<string, unknown>> = []
		stubFieldRoute(sent)
		const hashes = new Map([['site/site', 'h0']])

		const result = await saveFieldEdits('/api', [
			{ cmsId: 'cms-0', address: 'site/site#title', value: 'A' },
			{ cmsId: 'cms-1', address: 'site/site#translations.cs.links.0.label', value: 'B', fallbackFrom: 'en' },
		], hashes)

		expect(result).toEqual({ updated: 2 })
		expect(sent.map(body => body.baseHash)).toEqual(['h0', 'h1'])
		expect(sent[1]).toMatchObject({ fallbackFrom: 'en', value: 'B' })
		expect(hashes.get('site/site')).toBe('h2')
	})

	test('a refused edit fails only itself', async () => {
		const sent: Array<Record<string, unknown>> = []
		stubFieldRoute(sent)
		const result = await saveFieldEdits('/api', [
			{ cmsId: 'cms-0', address: 'refused/x#title', value: 'A' },
			{ cmsId: 'cms-1', address: 'site/site#title', value: 'B' },
		], new Map([['refused/x', 'h0'], ['site/site', 'h0']]))
		expect(result).toEqual({ updated: 1, errors: [{ cmsId: 'cms-0', error: 'changed' }] })
	})

	test('an edit of an entry whose hash was never read is not sent', async () => {
		const sent: Array<Record<string, unknown>> = []
		stubFieldRoute(sent)
		const result = await saveFieldEdits('/api', [
			{ cmsId: 'cms-0', address: 'blog/post#title', value: 'A' },
			{ cmsId: 'cms-1', address: 'site/site#title', value: 'B' },
		], new Map([['site/site', 'h0']]))
		expect(sent.map(body => body.address)).toEqual(['site/site#title'])
		expect(result.updated).toBe(1)
		expect(result.errors?.map(error => error.cmsId)).toEqual(['cms-0'])
	})

	test('the entry key is the address up to its path', () => {
		expect(fieldEntryKey('blog/hello-world#translations.en.title')).toBe('blog/hello-world')
	})
})
