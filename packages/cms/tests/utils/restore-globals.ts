/**
 * Test preload: keep what one test file does to the window from the others. All of them share one.
 *
 * A `fetch` that answers 404 or a `location` without `reload()` left by one file reached work still running in
 * another, and failed the run between two tests.
 */
import { afterEach, beforeEach } from 'bun:test'

const NAMES = ['fetch', 'location', 'XMLHttpRequest'] as const

let found: [name: string, descriptor: PropertyDescriptor | undefined][] = []

// Read before each test, not once: some files take the DOM away for their own tests, and what a file replaces for
// all of its tests in `beforeAll` has to last until its `afterAll`.
beforeEach(() => {
	found = NAMES.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
})

afterEach(() => {
	for (const [name, descriptor] of found) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor)
		else Reflect.deleteProperty(globalThis, name)
	}
})
