/** @jsxImportSource preact */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { itemBarPosition, ListItemToolbar } from '../../../src/editor/components/list-item-toolbar'
import * as signals from '../../../src/editor/signals'

describe('the controls of a list item', () => {
	const PHONE = { width: 390, height: 844 }
	const DESKTOP = { width: 1280, height: 800 }
	const TOUCH = { width: 174, height: 46 }
	const MOUSE = { width: 126, height: 30 }
	const box = (top: number, height: number, left = 20, width = 350) => ({ top, left, right: left + width, bottom: top + height })

	test('are directly above the right corner of the item', () => {
		expect(itemBarPosition(box(300, 120), [], TOUCH, PHONE)).toEqual({ top: 254, left: 196 })
	})

	test('are directly below it where the controls of the section are in the way, or the screen ends', () => {
		const sectionBar = box(148, 50, 28, 348)
		expect(itemBarPosition(box(188, 120), [sectionBar], TOUCH, PHONE).top).toBe(308)
		expect(itemBarPosition(box(20, 120), [], TOUCH, PHONE).top).toBe(140)
		// Further down, and beside it on a wide screen, nothing is in the way.
		expect(itemBarPosition(box(400, 120), [sectionBar], TOUCH, PHONE).top).toBe(354)
		expect(itemBarPosition(box(188, 120, 800, 300), [sectionBar], MOUSE, DESKTOP).top).toBe(158)
	})

	test('are clear of the toolbar of the section for a row shorter than they are, and touch one of the two', () => {
		for (const [screen, size] of [[PHONE, TOUCH], [DESKTOP, MOUSE]] as const) {
			for (let barTop = 100; barTop <= 300; barTop += 4) {
				const row = box(200, 24)
				const sectionBar = box(barTop, 50, 28, 348)
				const { top } = itemBarPosition(row, [sectionBar], size, screen)
				const touches = (one: typeof row) => top <= one.bottom && top + size.height >= one.top
				expect(top >= sectionBar.bottom || top + size.height <= sectionBar.top).toBe(true)
				expect(touches(row) || touches(sectionBar)).toBe(true)
			}
		}
		// Behind it with no side free: at its nearer edge.
		expect(itemBarPosition(box(224, 24), [box(208, 48, 28, 348)], TOUCH, PHONE).top).toBe(256)
	})

	test('are inside the item only when neither side is free, clear of the toolbar of the section', () => {
		const sectionBar = box(8, 50, 28, 348)
		const { top, left } = itemBarPosition(box(-200, 1500, 20, 900), [sectionBar], TOUCH, PHONE)
		expect(top).toBeGreaterThanOrEqual(sectionBar.bottom)
		expect(top + TOUCH.height).toBeLessThanOrEqual(PHONE.height)
		expect(left + TOUCH.width).toBeLessThanOrEqual(PHONE.width)
	})

	test('leave the button that adds a section free', () => {
		const taken = [box(148, 50, 28, 348), box(300, 36, 140, 110)]
		const { top } = itemBarPosition(box(188, 120), taken, TOUCH, PHONE)
		expect(taken.every(one => top >= one.bottom || top + TOUCH.height <= one.top)).toBe(true)
	})
})

describe('a touch', () => {
	let host: Element
	let toast: ReturnType<typeof spyOn<typeof signals, 'showToast'>>

	beforeEach(async () => {
		document.body.innerHTML = `
			<section data-nua-item="home/home#sections.0" data-nua-section="cards">
				<h2>Cards</h2>
				<ul data-nua-list="home/home#sections.0.items"><li data-nua-item="home/home#sections.0.items.0"><p>One</p></li></ul>
			</section><div id="host"></div>`
		host = document.querySelector('#host')!
		toast = spyOn(signals, 'showToast').mockImplementation(() => '')
		await act(() => render(<ListItemToolbar visible apiBase="/_nua/cms" />, host))
	})

	afterEach(() => {
		render(null, host)
		document.body.innerHTML = ''
		toast.mockRestore()
	})

	const send = (selector: string, event: Event) =>
		act(() => {
			document.querySelector(selector)!.dispatchEvent(event)
		})
	// A phone may give a touch on plain text no mouse event.
	const touch = (selector: string) => send(selector, new PointerEvent('pointerdown', { bubbles: true, composed: true }))
	const buttons = () => [...host.querySelectorAll('button')].map(button => button.title)

	test('shows the controls of the item, and one beside the list hides them', async () => {
		await touch('li p')
		expect(buttons()).toEqual(['Move up', 'Move down', 'Duplicate', 'Remove'])
		// The controls themselves do not count as a place beside it.
		await touch('#host button')
		expect(buttons()).toHaveLength(4)
		// Nor does the toolbar of the section, which appears under the finger over the first items.
		document.querySelector('h2')!.insertAdjacentHTML('afterend', '<div id="editor"></div>')
		document.querySelector('#editor')!.attachShadow({ mode: 'open' })
		await touch('#editor')
		expect(buttons()).toHaveLength(4)
		await touch('h2')
		expect(buttons()).toEqual([])
	})

	test('runs an action only when it started on the controls, and a keyboard runs it too', async () => {
		const confirm = spyOn(signals, 'showConfirmDialog').mockResolvedValue(false)
		const REMOVE = '#host button[title=Remove]'
		const click = (detail: number) => send(REMOVE, new MouseEvent('click', { bubbles: true, composed: true, detail }))
		try {
			// The controls appear under the finger that selected the item, and its click lands on them.
			await touch('li p')
			await click(1)
			expect(confirm).not.toHaveBeenCalled()
			await touch(REMOVE)
			await click(1)
			expect(confirm).toHaveBeenCalledTimes(1)
			await touch('li p')
			await click(0)
			expect(confirm).toHaveBeenCalledTimes(2)
		} finally {
			confirm.mockRestore()
		}
	})

	test('typing in the item puts the controls out of the way', async () => {
		await touch('li p')
		await send('li p', new InputEvent('input', { bubbles: true }))
		expect(buttons()).toEqual([])
	})
})
