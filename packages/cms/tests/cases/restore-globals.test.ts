import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'

// The preload `tests/utils/restore-globals.ts`: each test starts with the globals the one before it found.

const NAMES = ['fetch', 'location', 'XMLHttpRequest'] as const

const get = (name: string): unknown => Reflect.get(globalThis, name)
const read = () => NAMES.map(get)
const replace = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })

const real = read()

describe('what a test replaced', () => {
	test('is replaced during the test', () => {
		for (const name of NAMES) replace(name, 'left behind')
		expect(read()).toEqual(['left behind', 'left behind', 'left behind'])
		expect(window.location).toBe(globalThis.location)
	})

	test('is back in the next one', () => {
		read().forEach((value, at) => expect(value === real[at]).toBe(true))
	})
})

describe('what the cleanup of a file leaves', () => {
	afterEach(() => void replace('fetch', undefined))

	test('is there only after the test', () => expect(globalThis.fetch === real[0]).toBe(true))
	test('does not reach the next one', () => expect(globalThis.fetch === real[0]).toBe(true))
})

describe('what is replaced for all tests of a group', () => {
	beforeAll(() => void replace('fetch', 'for all'))
	afterAll(() => void replace('fetch', real[0]))

	test('is there in the first', () => expect(get('fetch')).toBe('for all'))
	test('and in the second', () => expect(get('fetch')).toBe('for all'))
})
