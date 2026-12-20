import { describe, expect, test } from 'bun:test'
import { listItemPosition } from '../../../src/editor/editor'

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
