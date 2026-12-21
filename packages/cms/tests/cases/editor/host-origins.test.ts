import { describe, expect, test } from 'bun:test'
import { resolveHostOrigins, scriptHostOrigins, showsToolbar } from '../../../src/editor/post-message'
import { parseHostOriginsEnv } from '../../../src/host-origins'

// The editor talks to a host only on the origins the site lists: without the list it takes and
// sends no messages, and nothing in the list may widen it to any origin.

const SELF = 'http://127.0.0.1:4610'

describe('resolveHostOrigins', () => {
	test('keeps exact http(s) origins and turns self into the site origin', () => {
		expect(resolveHostOrigins(['https://dashboard.example', 'http://localhost:5173/', 'self'], SELF))
			.toEqual(['https://dashboard.example', 'http://localhost:5173', SELF])
	})

	test('fails closed: nothing set, a wildcard, a path, another scheme or a non-string give no origin', () => {
		expect(resolveHostOrigins(undefined, SELF)).toEqual([])
		expect(resolveHostOrigins(['*', 'https://dashboard.example/app', 'javascript:alert(1)', 'dashboard.example', 42, null], SELF)).toEqual([])
	})
})

describe('showsToolbar', () => {
	test('only a host that spoke from a listed origin can hide the toolbar', () => {
		// Not framed, no origin listed, or no host spoke in time: the toolbar shows, even with toolbar: false.
		expect(showsToolbar('none', false)).toBe(true)
		expect(showsToolbar('none', undefined)).toBe(true)
		// A confirmed host decides.
		expect(showsToolbar('confirmed', false)).toBe(false)
		expect(showsToolbar('confirmed', true)).toBe(true)
		expect(showsToolbar('confirmed', undefined)).toBe(true)
		// Waiting for the host: nothing yet, so a toolbar it hides does not flash.
		expect(showsToolbar('pending', true)).toBe(false)
	})
})

describe('scriptHostOrigins', () => {
	test('reads the list a platform put on the editor script URL', () => {
		expect(scriptHostOrigins('https://cdn.example/script/1.0.0/cms-editor.js?hostOrigins=https%3A%2F%2Fdash.example,%20self'))
			.toEqual(['https://dash.example', 'self'])
		expect(scriptHostOrigins('https://cdn.example/script/1.0.0/cms-editor.js')).toEqual([])
		expect(scriptHostOrigins('not a url')).toEqual([])
	})
})

describe('parseHostOriginsEnv', () => {
	test('reads a comma-separated list and treats an empty one as unset', () => {
		expect(parseHostOriginsEnv(' https://a.example , https://b.example ,')).toEqual(['https://a.example', 'https://b.example'])
		expect(parseHostOriginsEnv('')).toBeUndefined()
		expect(parseHostOriginsEnv(undefined)).toBeUndefined()
	})
})
