/** @jsxImportSource preact */
import { afterEach, describe, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { itemBarPosition, ListItemToolbar } from '../../../src/editor/components/list-item-toolbar'
import { SECTION_BAR, sectionBarPosition } from '../../../src/editor/components/section-tools'

describe('the controls of a list item', () => {
	const PHONE = 390
	const SIZE = { width: 174, height: 46 }
	const rect = (top: number, height: number, left = 20, width = 350) => new DOMRect(left, top, width, height)

	test('sit above the right corner of the item', () => {
		expect(itemBarPosition(rect(300, 120), null, SIZE, PHONE)).toEqual({ top: 254, left: 196 })
	})

	test('keep below the toolbar of the section, which would cover them', () => {
		// The first item right under the heading, and one scrolled up to where the toolbar of the section stays.
		for (const [item, section] of [[rect(188, 120), rect(140, 460)], [rect(20, 120), rect(-300, 800)]] as const) {
			const sectionBar = sectionBarPosition(section)
			expect(itemBarPosition(item, section, SIZE, PHONE).top).toBeGreaterThanOrEqual(sectionBar.top + SECTION_BAR.height)
		}
		// Further down, and beside it on a wide screen, they are where they are without a section.
		expect(itemBarPosition(rect(400, 120), rect(140, 460), SIZE, PHONE).top).toBe(354)
		expect(itemBarPosition(rect(188, 120, 800, 300), rect(140, 460, 20, 1100), SIZE, 1280).top).toBe(142)
	})

	test('stay on the screen for an item taller or wider than it', () => {
		const { top, left } = itemBarPosition(rect(-200, 1500, 20, 900), null, SIZE, PHONE)
		expect(top).toBeGreaterThanOrEqual(0)
		expect(left + SIZE.width).toBeLessThanOrEqual(PHONE)
	})
})

describe('a touch', () => {
	afterEach(() => {
		const host = document.querySelector('#host')
		if (host) render(null, host)
		document.body.innerHTML = ''
	})

	test('shows the controls of the item, and one beside the list hides them', async () => {
		document.body.innerHTML = `
			<section data-nua-item="home/home#sections.0" data-nua-section="cards">
				<h2>Cards</h2>
				<ul data-nua-list="home/home#sections.0.items"><li data-nua-item="home/home#sections.0.items.0"><p>One</p></li></ul>
			</section><div id="host"></div>`
		const host = document.querySelector('#host')!
		await act(() => render(<ListItemToolbar visible apiBase="/_nua/cms" />, host))
		// A phone may give a touch on plain text no mouse event.
		const touch = (selector: string) =>
			act(() => {
				document.querySelector(selector)!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, composed: true }))
			})

		await touch('li p')
		expect([...host.querySelectorAll('button')].map(button => button.title)).toEqual(['Move up', 'Move down', 'Duplicate', 'Remove'])
		// The controls themselves do not count as a place beside it.
		await touch('#host button')
		expect(host.querySelector('button')).not.toBeNull()
		await touch('h2')
		expect(host.querySelector('button')).toBeNull()
	})
})
