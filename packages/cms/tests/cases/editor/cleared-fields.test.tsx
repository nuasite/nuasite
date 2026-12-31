/** @jsxImportSource preact */
import type { FieldDefinition } from '@nuasite/cms-types'
import { afterEach, describe, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { FrontmatterField, SchemaFrontmatterField } from '../../../src/editor/components/frontmatter-fields'
import { PropEditor } from '../../../src/editor/components/prop-editor'
import * as signals from '../../../src/editor/signals'

// `''` is not a value of these types: an optional date, enum or number in a schema refuses it, and a `0` nobody typed is
// worse still. A cleared field is `undefined`, which a save removes from the file.
describe('a cleared field has no value', () => {
	const host = document.createElement('div')

	afterEach(async () => {
		await act(() => render(null, host))
		signals.resetAllState()
		signals.toasts.value = []
	})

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

	test('a new entry made from a reference is refused with a required number cleared inside an object', async () => {
		const seo: FieldDefinition = {
			name: 'seo',
			type: 'object',
			required: false,
			fields: [{ name: 'weight', type: 'number', required: true, requiredDeclared: true }],
		}
		const people = { name: 'people', label: 'Person', path: 'src/content/people', entryCount: 0, fields: [seo], fileExtension: 'json' as const }
		signals.manifest.value = { entries: {}, components: {}, componentDefinitions: {}, collectionDefinitions: { people } }
		const chosen: string[] = []
		const prop = { name: 'author', type: "Reference<'people'>", required: false }
		await act(() => render(<PropEditor prop={prop} value="" onChange={next => chosen.push(next)} />, host))
		await act(() => void host.querySelector('input')!.dispatchEvent(new Event('input', { bubbles: true })))
		const button = (text: string) => [...host.querySelectorAll('button')].find(one => one.textContent!.trim().startsWith(text))!
		await act(() => button('Create new').click())
		const type = (selector: string, value: string) =>
			act(() => {
				const input = host.querySelector<HTMLInputElement>(selector)!
				input.value = value
				input.dispatchEvent(new Event('input', { bubbles: true }))
			})
		const submit = () => act(() => void host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
		await type('input[placeholder="Enter name..."]', 'Jana')
		await type('input[type="number"]', '5')
		await type('input[type="number"]', '')
		await submit()
		expect(chosen).toEqual([])
		expect(signals.toasts.value.map(({ message }) => message)).toEqual(['Field "Seo > Weight" is required'])
		await type('input[type="number"]', '7')
		await submit()
		expect(chosen).toEqual(['jana'])
	})

	test('cleared text stays an empty text', async () => {
		const changes: unknown[] = []
		const field: FieldDefinition = { name: 'perex', type: 'text', required: false }
		await act(() => render(<SchemaFrontmatterField field={field} value="Text" onChange={next => changes.push(next)} />, host))
		await clear()
		expect(changes).toEqual([''])
	})
})
