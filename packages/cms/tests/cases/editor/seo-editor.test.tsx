/** @jsxImportSource preact */
import { afterEach, expect, spyOn, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { SeoEditor } from '../../../src/editor/components/seo-editor'
import * as signals from '../../../src/editor/signals'

let host: HTMLElement | null = null

afterEach(async () => {
	await act(() => {
		if (host) render(null, host)
		signals.resetAllState()
	})
	host = null
	document.body.innerHTML = ''
})

test('what is typed while the SEO editor saves stays in the form, unsaved', async () => {
	let answer = () => {}
	const answered = new Promise<void>(resolve => {
		answer = resolve
	})
	const save = async () => {
		await answered
		return Response.json({ updated: 1 })
	}
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(save, { preconnect: () => {} }))
	try {
		const title = { id: 'cms-seo-0', content: 'Old', sourcePath: 'src/pages/index.astro', sourceLine: 3, sourceSnippet: '<title>Old</title>' }
		const manifest = { entries: {}, components: {}, componentDefinitions: {}, seo: { title } }
		host = document.body.appendChild(document.createElement('div'))
		const root = host
		await act(() => {
			signals.manifest.value = manifest
			signals.openSeoEditor()
			render(<SeoEditor />, root)
		})
		const input = () => [...root.querySelectorAll('input')].find(({ value }) => /^(Old|Sent)/.test(value))!
		const type = (value: string) =>
			act(() => {
				const field = input()
				field.value = value
				field.dispatchEvent(new Event('input', { bubbles: true }))
			})

		await type('Sent')
		await act(() => [...root.querySelectorAll('button')].find(button => button.textContent === 'Save Changes')!.click())
		await type('Sent and more')
		await act(async () => {
			answer()
			await new Promise(resolve => setTimeout(resolve, 10))
		})

		expect(signals.isSeoEditorOpen.value).toBe(true)
		expect(input().value).toBe('Sent and more')
		expect(signals.totalDirtyCount.value).toBe(1)
		// The source has the sent value, so the one before it is a change too.
		await type('Old')
		expect(signals.totalDirtyCount.value).toBe(1)
		await type('Sent')
		expect(signals.totalDirtyCount.value).toBe(0)
	} finally {
		fetchSpy.mockRestore()
	}
})
