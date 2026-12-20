import { describe, expect, test } from 'bun:test'
import { fieldTextValue } from '../../../src/editor/editor'
import { getMarkedFieldType } from '../../../src/editor/manifest'
import type { CmsManifest, ManifestEntry } from '../../../src/types'

// A marked field declared `n.textarea()` takes line breaks in the inline editor and saves them
// as `\n`; every other marked field stays one line. The type comes from the scanned schema.

const manifest = {
	entries: {},
	components: {},
	componentDefinitions: {},
	collectionDefinitions: {
		site: {
			name: 'site',
			label: 'Site',
			path: 'src/content/site',
			type: 'data',
			entryCount: 1,
			fields: [
				{ name: 'name', type: 'text', required: true },
				{ name: 'footer', type: 'object', required: true, fields: [{ name: 'address', type: 'textarea', required: true }] },
				{ name: 'notes', type: 'array', itemType: 'textarea', required: true },
				{ name: 'rows', type: 'array', itemType: 'object', required: true, fields: [{ name: 'time', type: 'text', required: true }] },
			],
		},
	},
} as unknown as CmsManifest

const marked = (path: string): ManifestEntry => ({
	id: 'cms-1',
	tag: 'p',
	text: '',
	sourcePath: 'src/content/site/site.json',
	collectionName: 'site',
	collectionSlug: 'site',
	fieldPath: path,
	fieldAddress: `site/site#${path}`,
})

describe('getMarkedFieldType', () => {
	test('a nested field, an item of a list of values, a field of a list item', () => {
		expect(getMarkedFieldType(manifest, marked('footer.address'))).toBe('textarea')
		expect(getMarkedFieldType(manifest, marked('notes.1'))).toBe('textarea')
		expect(getMarkedFieldType(manifest, marked('rows.0.time'))).toBe('text')
		expect(getMarkedFieldType(manifest, marked('name'))).toBe('text')
	})

	test('nothing for an unmarked element or a path the schema does not declare', () => {
		expect(getMarkedFieldType(manifest, { id: 'cms-2', tag: 'p', text: '' })).toBeUndefined()
		expect(getMarkedFieldType(manifest, marked('footer.phone'))).toBeUndefined()
		expect(getMarkedFieldType(manifest, undefined)).toBeUndefined()
	})
})

describe('fieldTextValue', () => {
	test('a line break is saved as a newline, not as markup', () => {
		expect(fieldTextValue('12 Harbor Street\nPortside<br>Back door')).toBe('12 Harbor Street\nPortside\nBack door')
		expect(fieldTextValue('a<br/>b<BR>c')).toBe('a\nb\nc')
	})

	test('the break a browser needs to show an empty last line is dropped', () => {
		expect(fieldTextValue('Portside<br><br>')).toBe('Portside')
	})
})
