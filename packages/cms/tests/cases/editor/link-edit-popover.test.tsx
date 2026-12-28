/** @jsxImportSource preact */
import { ADDRESS_REFUSED } from '@nuasite/cms-types'
import { afterEach, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { LinkEditPopover } from '../../../src/editor/components/link-edit-popover'

let host: HTMLElement

afterEach(() => {
	render(null, host)
	document.body.innerHTML = ''
})

test('an address the server refuses is not put on a link, one the link has is', async () => {
	document.body.innerHTML = '<div id="host"></div>'
	host = document.querySelector<HTMLElement>('#host')!
	const applied: string[] = []
	await act(() => render(<LinkEditPopover initialUrl="data:old" onApply={url => applied.push(url)} onClose={() => {}} />, host))
	const apply = (url: string) =>
		act(() => {
			host.querySelector('input')!.value = url
			host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
		})

	await apply('data:new')
	expect(host.querySelector('[role="alert"]')?.textContent).toBe(ADDRESS_REFUSED)
	expect(applied).toEqual([])

	await apply('data:old')
	await apply('/page')
	expect(host.querySelector('[role="alert"]')).toBeNull()
	expect(applied).toEqual(['data:old', '/page'])
})
