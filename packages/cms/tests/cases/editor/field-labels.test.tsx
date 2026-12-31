/** @jsxImportSource preact */
import type { FieldDefinition } from '@nuasite/cms-types'
import { afterEach, describe, expect, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { formatFieldLabel, SchemaFrontmatterField } from '../../../src/editor/components/frontmatter-fields'

describe('formatFieldLabel', () => {
	test.each([
		['růžová', 'Růžová'],
		['žlutá', 'Žlutá'],
		['světle-růžová', 'Světle Růžová'],
		['růžová'.normalize('NFD'), 'Růžová'.normalize('NFD')],
		['coverImage', 'Cover Image'],
		['hlavníČlánek', 'Hlavní Článek'],
		['cover_image', 'Cover Image'],
		['column2', 'Column2'],
		['2nd', '2nd'],
		["editor's pick", "Editor's Pick"],
	])('%s → %s', (name, label) => {
		expect(formatFieldLabel(name)).toBe(label)
	})
})

describe('labels in a form', () => {
	const host = document.createElement('div')

	afterEach(() => act(() => render(null, host)))

	async function labels(field: FieldDefinition, value: unknown): Promise<string[]> {
		await act(() => render(<SchemaFrontmatterField field={field} value={value} onChange={() => {}} />, host))
		return [...host.querySelectorAll('label')].map(label => label.textContent!.trim())
	}

	const fields: FieldDefinition[] = [
		{ name: 'icon', type: 'text', required: false, label: 'Ikona' },
		{ name: 'title', type: 'text', required: true, label: 'Nadpis' },
		{ name: 'linkText', type: 'text', required: false },
	]

	test('a list and the fields of its items show what they declare, else their name', async () => {
		const list: FieldDefinition = { name: 'benefits', type: 'array', itemType: 'object', required: false, fields }
		const value = [{ icon: 'star', title: 'Fast' }]
		expect(await labels({ ...list, label: 'Výhody' }, value)).toEqual(['Výhody', 'Ikona', 'Nadpis *', 'Link Text'])
		expect(await labels(list, value)).toEqual(['Benefits', 'Ikona', 'Nadpis *', 'Link Text'])
	})

	test('a sentence keeps a declared label as written, and has a name made from the key in lower case', async () => {
		const placeholder = () => host.querySelector('input')?.placeholder
		const text: FieldDefinition = { name: 'leadText', type: 'text', required: true }
		await labels({ ...text, label: 'Text VIP' }, '')
		expect(placeholder()).toBe('Enter Text VIP...')
		await labels(text, '')
		expect(placeholder()).toBe('Enter lead text...')

		const tags: FieldDefinition = { name: 'tagList', type: 'array', itemType: 'text', required: true }
		await labels({ ...tags, label: 'Štítky VIP' }, [])
		expect(placeholder()).toBe('Enter Štítky VIP separated by commas')
		await labels(tags, [])
		expect(placeholder()).toBe('Enter tag list separated by commas')

		await labels({ name: 'cover', type: 'image', required: false, label: 'Fotka VIP' }, '/a.png')
		expect(host.querySelector('a')?.getAttribute('aria-label')).toBe('Open Fotka VIP in new tab')

		const addButton = () => host.querySelector('button')?.textContent?.trim()
		const list: FieldDefinition = { name: 'mainPerks', type: 'array', itemType: 'object', required: true, fields }
		await labels({ ...list, label: 'Výhody VIP' }, [])
		expect(addButton()).toBe('+ Add Výhody VIP')
		await labels(list, [])
		expect(addButton()).toBe('+ Add main perks')
	})

	test('a group and the fields in it show what they declare, else their name', async () => {
		const group: FieldDefinition = { name: 'seo', type: 'object', required: false, fields }
		expect(await labels({ ...group, label: 'Vyhledávače' }, {})).toEqual(['Vyhledávače', 'Ikona', 'Nadpis *', 'Link Text'])
		expect(await labels(group, {})).toEqual(['Seo', 'Ikona', 'Nadpis *', 'Link Text'])
	})
})
