/** @jsxImportSource preact */
import { afterEach, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { Toast } from '../../../src/editor/components/toast/toast'
import { STRINGS } from '../../../src/editor/strings'

const realClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')

afterEach(async () => {
	await act(() => render(null, document.body))
	if (realClipboard) Object.defineProperty(navigator, 'clipboard', realClipboard)
	else Reflect.deleteProperty(navigator, 'clipboard')
})

test('a toast with a lost text shows it, copies it and can be dismissed', async () => {
	const copied: string[] = []
	Object.defineProperty(navigator, 'clipboard', {
		value: {
			writeText: async (text: string) => {
				copied.push(text)
			},
		},
		configurable: true,
	})
	await act(() => render(<Toast id="toast-1" type="info" message="Dropped" copyText={'Dig\nSow'} onRemove={() => {}} />, document.body))
	expect(document.body.textContent).toContain('Dig\nSow')
	expect(document.querySelector('[aria-label="Dismiss"]')).not.toBeNull()

	const button = [...document.querySelectorAll('button')].find(({ textContent }) => textContent === STRINGS.editor.copyText)
	await act(async () => button?.click())
	expect(copied).toEqual(['Dig\nSow'])
	expect(button?.textContent).toBe(STRINGS.editor.textCopied)
})
