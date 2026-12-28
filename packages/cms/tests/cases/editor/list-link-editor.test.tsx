/** @jsxImportSource preact */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { ListLinkEditor } from '../../../src/editor/components/list-link-editor'
import * as signals from '../../../src/editor/signals'
import { STRINGS } from '../../../src/editor/strings'
import { ADDRESS_REFUSED } from '../../../src/link-address'

const mark = (url: string) => encodeURIComponent(`<a href="${url}">`)
let host: HTMLElement
const link = () => document.querySelector<HTMLElement>('#list a')

beforeEach(async () => {
	const list = `<ul id="list" data-cms-id="cms-0"><li><a href="/a" data-cms-list-link="${mark('/a')}">Mill</a></li></ul>`
	document.body.innerHTML = `${list}<div id="host"></div>`
	host = document.querySelector<HTMLElement>('#host')!
	await act(() => {
		signals.listLinkEditor.value = { link: link()!, rect: new DOMRect() }
		render(<ListLinkEditor />, host)
	})
})

afterEach(() => {
	render(null, host)
	signals.resetAllState()
	document.body.innerHTML = ''
})

const apply = (url: string) =>
	act(() => {
		host.querySelector('input')!.value = url
		host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
	})
const said = () => host.querySelector('[role="alert"]')?.textContent

test('an address that cannot be used is refused, and one that can is put on the link', async () => {
	await apply('javascript:x()')
	expect(said()).toBe(ADDRESS_REFUSED)
	expect(link()!.getAttribute('href')).toBe('/a')

	await apply('/b')
	expect(link()!.getAttribute('href')).toBe('/b')
	expect(link()!.getAttribute('data-cms-list-link')).toBe(mark('/b'))
	expect(host.querySelector('form')).toBeNull()
})

test('an address typed while the page replaced the link stays in the field', async () => {
	link()!.replaceWith(link()!.cloneNode(true))
	await apply('/b')
	expect(said()).toBe(STRINGS.editor.linkReplaced)
	expect(host.querySelector('input')!.value).toBe('/b')
	expect(link()!.getAttribute('href')).toBe('/a')
})
