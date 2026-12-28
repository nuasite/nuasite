/** @jsxImportSource preact */
import { afterEach, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { useHideWhenMoved, usePositionTracking } from '../../../src/editor/hooks/utils'
import { sectionsVersion } from '../../../src/editor/section-editing'

const RealResizeObserver = globalThis.ResizeObserver
const observers = new Set<{ targets: Element[]; resized: () => void }>()

class ManualResizeObserver implements ResizeObserver {
	private readonly entry: { targets: Element[]; resized: () => void }
	constructor(callback: ResizeObserverCallback) {
		this.entry = { targets: [], resized: () => callback([], this) }
		observers.add(this.entry)
	}
	observe(target: Element): void {
		this.entry.targets.push(target)
	}
	unobserve(): void {}
	disconnect(): void {
		observers.delete(this.entry)
	}
}

const resize = (target: Element) => {
	for (const { targets, resized } of observers) if (targets.includes(target)) resized()
}

afterEach(() => {
	globalThis.ResizeObserver = RealResizeObserver
	document.body.innerHTML = ''
	observers.clear()
})

test('after an operation on sections, what is over a hovered element goes once the element moved, and a selection follows it', async () => {
	document.body.innerHTML = '<h2>Garden</h2><div></div>'
	const [heading, host] = [document.querySelector('h2')!, document.querySelector('div')!]
	let top = 100
	heading.getBoundingClientRect = () => new DOMRect(0, top, 100, 20)
	const seen: Array<string | number | undefined> = []
	const report = (rect: DOMRect | null) => seen.push(rect?.top)
	const Hovered = () => {
		useHideWhenMoved(heading, new DOMRect(0, 100, 100, 20), () => seen.push('hidden'))
		return null
	}
	const Selected = () => {
		usePositionTracking(heading, report)
		return null
	}

	await act(() => render(<Hovered />, host))
	sectionsVersion.value++
	expect(seen).toEqual([])
	top = 300
	sectionsVersion.value++
	expect(seen).toEqual(['hidden'])
	top = 100
	heading.remove()
	sectionsVersion.value++
	expect(seen).toEqual(['hidden', 'hidden'])

	seen.length = 0
	host.before(heading)
	await act(() => render(<Selected />, host))
	top = 300
	sectionsVersion.value++
	expect(seen).toEqual([300])
	await act(() => render(null, host))
	sectionsVersion.value++
	expect(seen).toEqual([300])
})

test('an element that grows, or moves as the page grows, is measured again without the pointer moving', async () => {
	globalThis.ResizeObserver = ManualResizeObserver
	document.body.innerHTML = '<ul><li>Spade</li></ul><div></div>'
	const [list, host] = [document.querySelector('ul')!, document.querySelector('div')!]
	let height = 20
	const seen: Array<number | undefined> = []
	const report = (rect: DOMRect | null) => seen.push(rect?.height)
	const measure = () => new DOMRect(0, 0, 100, height)
	const Tracker = () => {
		usePositionTracking(list, report, true, measure)
		return null
	}
	await act(() => render(<Tracker />, host))

	height = 40
	resize(list)
	height = 60
	resize(document.body)
	expect(seen).toEqual([40, 60])

	list.remove()
	resize(document.body)
	expect(seen).toEqual([40, 60, undefined])

	await act(() => render(null, host))
	expect(observers.size).toBe(0)
})
