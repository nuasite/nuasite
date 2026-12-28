import { ADDRESS_REFUSED } from '@nuasite/cms-types'
import { afterEach, expect, test } from 'bun:test'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { LinkPopover } from '../src/link-popover'

declare global {
	var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
let applied: string[]

async function open(initialUrl: string): Promise<void> {
	applied = []
	host = document.createElement('div')
	document.body.append(host)
	root = createRoot(host)
	await act(async () => root.render(<LinkPopover initialUrl={initialUrl} isEdit onApply={url => applied.push(url)} onClose={() => {}} />))
	await act(async () => host.querySelector('button')!.click())
}

afterEach(async () => {
	await act(async () => root.unmount())
	host.remove()
})

const said = () => host.querySelector('[role="alert"]')?.textContent

test('an address the link has already, or a usual one, is applied', async () => {
	await open('data:old')
	expect(applied).toEqual(['data:old'])
	expect(said()).toBeUndefined()
})

test('an address the server refuses is not applied', async () => {
	await open('/page')
	const input = host.querySelector('input')!
	await act(async () => {
		// React sees a value only when it is set past its own setter.
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, 'data:new')
		input.dispatchEvent(new Event('input', { bubbles: true }))
	})
	await act(async () => host.querySelector('button')!.click())
	expect(applied).toEqual(['/page'])
	expect(said()).toBe(ADDRESS_REFUSED)
})
