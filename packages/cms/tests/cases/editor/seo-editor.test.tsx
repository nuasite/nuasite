/** @jsxImportSource preact */
import { afterEach, expect, spyOn, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { SeoEditor } from '../../../src/editor/components/seo-editor'
import { canUndo } from '../../../src/editor/history'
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

test('what is typed while the SEO editor saves stays in the form, unsaved, and is saved to where the source has it', async () => {
	let answer = () => {}
	const answered = new Promise<void>(resolve => {
		answer = resolve
	})
	const sent: Array<{ changes: unknown[] }> = []
	const save = async (_url: unknown, init?: RequestInit) => {
		sent.push(JSON.parse(String(init?.body)))
		await answered
		return Response.json({ updated: 1 })
	}
	const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(save, { preconnect: () => {} }))
	try {
		const manifestWith = (content: string) => {
			const source = { sourcePath: 'src/pages/index.astro', sourceLine: 3, sourceSnippet: `<title>${content}</title>` }
			// The manifest trims the title.
			const title = { id: 'cms-seo-0', content: content.trim(), ...source }
			return { entries: {}, components: {}, componentDefinitions: {}, seo: { title } }
		}
		const manifest = manifestWith('Old')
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

		await type('Sent ')
		const clickSave = () => act(() => [...root.querySelectorAll('button')].find(button => button.textContent === 'Save Changes')!.click())
		await clickSave()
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
		await type('Sent ')
		expect(signals.totalDirtyCount.value).toBe(0)

		// Typed before the manifest has the saved value, saved after.
		await type('Sent again')
		await act(() => {
			signals.setManifest(manifestWith('Sent '))
		})
		await clickSave()
		await act(() => new Promise(resolve => setTimeout(resolve, 10)))
		expect(sent.at(-1)?.changes).toMatchObject([{ newValue: 'Sent again', originalValue: 'Sent', sourceSnippet: '<title>Sent </title>' }])
		expect(signals.isSeoEditorOpen.value).toBe(false)
		// Nothing is left to undo into a value that would pass for the saved one.
		expect(canUndo.value).toBe(false)
	} finally {
		fetchSpy.mockRestore()
	}
})
