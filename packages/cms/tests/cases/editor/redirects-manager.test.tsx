/** @jsxImportSource preact */
import { afterEach, expect, spyOn, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { RedirectsManager } from '../../../src/editor/components/redirects-manager'
import { closeRedirectsManager, openRedirectsManager } from '../../../src/editor/signals'

let host: HTMLElement | null = null

afterEach(async () => {
	await act(() => {
		if (host) render(null, host)
		closeRedirectsManager()
	})
	host = null
	document.body.innerHTML = ''
})

const settle = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 10)))

test('after a delete, the rule that takes over the line is edited with its own values and sent as the expected one', async () => {
	const rules = [
		{ source: '/a', destination: '/A', statusCode: 307 },
		{ source: '/b', destination: '/B', statusCode: 301 },
	]
	const writes: unknown[] = []
	const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
		if (init?.method !== 'POST') return Response.json({ rules: rules.map((rule, lineIndex) => ({ ...rule, lineIndex })) })
		writes.push(JSON.parse(String(init.body)))
		if (String(input).endsWith('/delete')) rules.shift()
		return Response.json({ success: true })
	}
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(answer, { preconnect: () => {} }))
	try {
		host = document.body.appendChild(document.createElement('div'))
		const root = host
		await act(() => {
			openRedirectsManager()
			render(<RedirectsManager />, root)
		})
		await settle()

		root.querySelector<HTMLElement>('[title="Delete"]')!.click()
		await settle()
		root.querySelector<HTMLElement>('[title="Edit"]')!.click()
		await settle()
		const save = [...root.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Save')!
		save.click()
		await settle()

		expect(writes).toEqual([
			{ lineIndex: 0, expected: { source: '/a', destination: '/A', statusCode: 307 } },
			{ lineIndex: 0, expected: { source: '/b', destination: '/B', statusCode: 301 }, source: '/b', destination: '/B', statusCode: 301 },
		])
	} finally {
		fetchSpy.mockRestore()
	}
})
