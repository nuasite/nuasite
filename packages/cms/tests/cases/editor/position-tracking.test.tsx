/** @jsxImportSource preact */
import { afterEach, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { usePositionTracking } from '../../../src/editor/hooks/utils'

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
