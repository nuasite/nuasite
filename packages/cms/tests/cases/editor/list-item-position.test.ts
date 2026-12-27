import { afterEach, describe, expect, test } from 'bun:test'
import { listItemPosition, loadFieldBaseHashes, runListItemAction } from '../../../src/editor/editor'

// The list item controls act on the item a page marks with `data-nua-item`: its index in the list
// `data-nua-list` names, and how many items that list shows (moving the last one down is refused).

const page = (html: string) => {
	document.body.innerHTML = html
	return (address: string) => document.querySelector<HTMLElement>(`[data-nua-item="${address}"]`)!
}

describe('listItemPosition', () => {
	test('an item knows its list, its index and how many items the list shows', () => {
		const item = page(`
			<ul data-nua-list="home/home#services">
				<li data-nua-item="home/home#services.0"><ul data-nua-list="home/home#services.0.tags"><li data-nua-item="home/home#services.0.tags.0">a</li></ul></li>
				<li data-nua-item="home/home#services.1">b</li>
				<li data-nua-item="home/home#services.2">c</li>
			</ul>`)
		expect(listItemPosition(item('home/home#services.1'))).toMatchObject({ listAddress: 'home/home#services', index: 1, count: 3 })
		// A nested list counts only its own items.
		expect(listItemPosition(item('home/home#services.0.tags.0'))).toMatchObject({ listAddress: 'home/home#services.0.tags', index: 0, count: 1 })
	})

	test('an item outside a list, or one whose address is not under its list, has no position', () => {
		const item = page(`
			<div data-nua-item="home/home#loose.0">x</div>
			<ul data-nua-list="home/home#a"><li data-nua-item="home/home#b.0">y</li></ul>`)
		expect(listItemPosition(item('home/home#loose.0'))).toBeNull()
		expect(listItemPosition(item('home/home#b.0'))).toBeNull()
	})
})

// An action writes under the hash the page was loaded against. After it, the page's item indices
// are stale until the reload, so a second action (or a text save) must not run on them.
describe('runListItemAction', () => {
	const realFetch = globalThis.fetch
	afterEach(() => {
		globalThis.fetch = realFetch
	})

	/** A field API that answers reads with `readStatus` and accepts every write; it records the writes. */
	const serve = (readStatus = 200) => {
		const writes: Array<{ url: string; body: Record<string, unknown> }> = []
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method === 'POST') {
				writes.push({ url: String(input), body: JSON.parse(String(init.body)) })
				return Response.json({ success: true, sourceHash: 'after-write' })
			}
			return Response.json({ sourceHash: 'loaded', value: { title: 'x' } }, { status: readStatus })
		}) as typeof fetch
		return writes
	}

	const noManifest = { entries: {} } as never

	test('a second action on the list before the reload is refused instead of using the old indices', async () => {
		const item = page(`
			<ul data-nua-list="home/home#services">
				<li data-nua-item="home/home#services.0">a</li>
				<li data-nua-item="home/home#services.1">b</li>
				<li data-nua-item="home/home#services.2">c</li>
			</ul>`)
		const writes = serve()
		// The list is the only thing of its entry on the page: its hash is read from the list marker.
		await loadFieldBaseHashes('/_nua/cms', noManifest)

		expect(await runListItemAction('/_nua/cms', item('home/home#services.0'), 'down')).toEqual({ success: true, sourceHash: 'after-write' })
		expect(writes).toEqual([{ url: '/_nua/cms/field/move-item', body: { address: 'home/home#services.0', index: 1, baseHash: 'loaded' } }])

		const second = await runListItemAction('/_nua/cms', item('home/home#services.0'), 'down')
		expect(second.success).toBe(false)
		expect(writes).toHaveLength(1)
	})

	test('without a hash from when the page loaded, nothing is written', async () => {
		const item = page(`
			<ul data-nua-list="about/about#team">
				<li data-nua-item="about/about#team.0">a</li>
				<li data-nua-item="about/about#team.1">b</li>
			</ul>`)
		const writes = serve(500)
		await loadFieldBaseHashes('/_nua/cms', noManifest)

		const result = await runListItemAction('/_nua/cms', item('about/about#team.1'), 'remove')
		expect(result.success).toBe(false)
		expect(writes).toHaveLength(0)
	})
})
