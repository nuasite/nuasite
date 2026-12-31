/** @jsxImportSource preact */
import type { FieldDefinition } from '@nuasite/cms-types'
import { afterEach, describe, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { FrontmatterField, SchemaFrontmatterField } from '../../../src/editor/components/frontmatter-fields'

// `''` is not a value of these types: an optional date, enum or number in a schema refuses it, and a `0` nobody typed is
// worse still. A cleared field is `undefined`, which a save removes from the file.
describe('a cleared field has no value', () => {
	const host = document.createElement('div')

	afterEach(() => act(() => render(null, host)))

	async function clear(): Promise<void> {
		await act(() => {
			const input = host.querySelector('input')!
			input.value = ''
			// `preact/compat`, which the fields load, listens for it under `onChange` too.
			input.dispatchEvent(new Event('input', { bubbles: true }))
		})
	}

	const cases: Array<[FieldDefinition['type'], unknown]> = [
		['date', '2026-05-04'],
		['date', '2026-05-04T08:35:00Z'],
		['datetime', '2026-05-04T08:35'],
		['time', '08:35'],
		['month', '2026-05'],
		['number', 5],
		['year', 2026],
		['select', 'news'],
		['reference', 'jana'],
	]
	test.each(cases)('%s %p', async (type, value) => {
		const changes: unknown[] = []
		const field: FieldDefinition = { name: 'until', type, required: false, options: type === 'select' ? ['news', 'blog'] : undefined }
		await act(() => render(<SchemaFrontmatterField field={field} value={value} onChange={next => changes.push(next)} />, host))
		await clear()
		// Not `toEqual`, which takes an empty list for `[undefined]`.
		expect(changes).toStrictEqual([undefined])
	})

	test('a date in a field the schema does not know', async () => {
		const changes: unknown[] = []
		await act(() => render(<FrontmatterField fieldKey="until" value="2026-05-04" onChange={next => changes.push(next)} />, host))
		await clear()
		expect(changes).toStrictEqual([undefined])
	})

	test('cleared text stays an empty text', async () => {
		const changes: unknown[] = []
		const field: FieldDefinition = { name: 'perex', type: 'text', required: false }
		await act(() => render(<SchemaFrontmatterField field={field} value="Text" onChange={next => changes.push(next)} />, host))
		await clear()
		expect(changes).toEqual([''])
	})
})
