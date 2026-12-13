import { editable, type FieldRef, fieldsOf, isListRef, itemAddress, type ListRef, parseFieldAddress } from '@nuasite/cms/fields'
import { describe, expect, test } from 'bun:test'

interface Site {
	name: string
	tagline?: string
	logo: { src: string; width: number; height: number; format: string }
	author: { collection: string; id: string }
	links: Array<{ label: string; href: string }>
	tags: string[]
	seo?: { title?: string; description?: string }
}

const site: Site = {
	name: 'Example',
	logo: { src: '/logo.png', width: 10, height: 10, format: 'png' },
	author: { collection: 'team', id: 'jana' },
	links: [{ label: 'Home', href: '/' }, { label: 'Contact', href: '/contact' }],
	tags: ['a', 'b'],
}

describe('fieldsOf — the tree mirrors the entry', () => {
	const f = fieldsOf({ collection: 'site', id: 'site', data: site })

	test('a leaf carries its value and the address it is written to', () => {
		expect(f.name.value).toBe('Example')
		expect(f.name.address).toBe('site/site#name')
		expect(f.name.path).toBe('name')
		expect(f.name.collection).toBe('site')
		expect(f.name.id).toBe('site')
		expect(f.name.fallbackFrom).toBeUndefined()
	})

	test('an image and a reference are one value each, not groups of fields', () => {
		expect(f.logo.value).toEqual(site.logo)
		expect(f.logo.address).toBe('site/site#logo')
		expect(f.author.value).toEqual({ collection: 'team', id: 'jana' })
	})

	test('a list carries its own address and a tree per item, numbered from 0', () => {
		expect(isListRef(f.links)).toBe(true)
		expect(f.links.address).toBe('site/site#links')
		expect(f.links.items).toHaveLength(2)
		expect(f.links.items[1]?.label.value).toBe('Contact')
		expect(f.links.items[1]?.label.address).toBe('site/site#links.1.label')
		expect(itemAddress(f.links, 1)).toBe('site/site#links.1')
		expect(f.tags.items.map(tag => tag.address)).toEqual(['site/site#tags.0', 'site/site#tags.1'])
	})

	test('a value the entry leaves out reads as undefined at the address it would take', () => {
		expect(f.tagline.value).toBeUndefined()
		expect(f.tagline.address).toBe('site/site#tagline')
		// Under an absent object, too: no throw.
		expect(f.seo.title.value).toBeUndefined()
		expect(f.seo.title.address).toBe('site/site#seo.title')
		// It is not taken for a list.
		expect(isListRef(f.seo.title)).toBe(false)
	})

	test('an id with a slash keeps it; the collection is what precedes the first slash', () => {
		const page = fieldsOf({ collection: 'pages', id: 'en/about', data: { title: 'About' } })
		expect(page.title.address).toBe('pages/en/about#title')
		expect(parseFieldAddress(page.title.address)).toEqual({ collection: 'pages', id: 'en/about', path: 'title' })
	})

	test('the tree can be awaited and serialized like data', async () => {
		expect(await Promise.resolve(f)).toBe(f)
		expect(JSON.parse(JSON.stringify(f.name))).toEqual({ value: 'Example', address: 'site/site#name', collection: 'site', id: 'site', path: 'name' })
	})
})

describe('fieldsOf — locales under `translations`', () => {
	interface Member {
		photo: string
		phone?: string
		title?: string
		translations: Partial<Record<'cs' | 'en', { title: string; bio?: string; skills?: string[] }>>
	}
	const jana: Member = {
		photo: '/jana.jpg',
		title: 'shared title',
		translations: {
			cs: { title: 'Ředitelka', bio: 'Vede tým.', skills: ['vedení'] },
			en: { title: 'Director' },
		},
	}
	const entry = { collection: 'team', id: 'jana', data: jana }

	test('shared fields stay on top and the locale is lifted next to them', () => {
		const f = fieldsOf(entry, { locale: 'en' })
		expect(f.photo.address).toBe('team/jana#photo')
		expect(f.title.value).toBe('Director')
		expect(f.title.address).toBe('team/jana#translations.en.title')
		expect('translations' in f).toBe(false)
	})

	test('a key both shared and translated reads the translation', () => {
		expect(fieldsOf(entry, { locale: 'cs' }).title.value).toBe('Ředitelka')
	})

	test('without a fallback, a missing translation reads as undefined at the requested locale', () => {
		const f = fieldsOf(entry, { locale: 'en' })
		expect(f.bio.value).toBeUndefined()
		expect(f.bio.address).toBe('team/jana#translations.en.bio')
		expect(f.bio.fallbackFrom).toBeUndefined()
	})

	test("a fallback shows the other locale's value and keeps the requested locale's address", () => {
		const f = fieldsOf(entry, { locale: 'en', fallbackLocale: 'cs' })
		expect(f.bio.value).toBe('Vede tým.')
		expect(f.bio.address).toBe('team/jana#translations.en.bio')
		expect(f.bio.fallbackFrom).toBe('cs')
		expect(f.skills.items[0]?.address).toBe('team/jana#translations.en.skills.0')
		expect(f.skills.items[0]?.fallbackFrom).toBe('cs')
		// A value the requested locale has is its own.
		expect(f.title.fallbackFrom).toBeUndefined()
		expect(editable(f.bio)).toEqual({ 'data-nua-field': 'team/jana#translations.en.bio', 'data-nua-fallback': 'cs' })
	})

	test('a locale with no translation at all falls back whole', () => {
		const f = fieldsOf({ ...entry, data: { ...jana, translations: { cs: jana.translations.cs } } }, { locale: 'en', fallbackLocale: 'cs' })
		expect(f.title.value).toBe('Ředitelka')
		expect(f.title.address).toBe('team/jana#translations.en.title')
		expect(f.title.fallbackFrom).toBe('cs')
	})

	test('on an entry with translations, a key it holds nowhere is taken as translated', () => {
		const f = fieldsOf({ ...entry, data: { photo: '/x.jpg', translations: { cs: {}, en: {} } } as unknown as Member }, { locale: 'en' })
		expect(f.title.address).toBe('team/jana#translations.en.title')
		expect(f.photo.address).toBe('team/jana#photo')
	})

	test('the fallback fills in below an object the locale holds, at the path of the requested locale', () => {
		interface Translation {
			seo: { title: string; description?: string }
			skills: string[]
		}
		const data: { photo: string; translations: Record<'cs' | 'en', Translation> } = {
			photo: '',
			translations: {
				cs: { seo: { title: 'Titulek', description: 'Popis' }, skills: ['a', 'b'] },
				en: { seo: { title: 'Title' }, skills: ['x'] },
			},
		}
		const f = fieldsOf({ collection: 'team', id: 'jana', data }, { locale: 'en', fallbackLocale: 'cs' })
		expect(f.seo.title.value).toBe('Title')
		expect(f.seo.title.fallbackFrom).toBeUndefined()
		expect(f.seo.description.value).toBe('Popis')
		expect(f.seo.description.address).toBe('team/jana#translations.en.seo.description')
		expect(f.seo.description.fallbackFrom).toBe('cs')
		// A list is one value: the locale's own, whole, not padded with the fallback's items.
		expect(f.skills.items.map(skill => skill.value)).toEqual(['x'])
		expect(f.skills.fallbackFrom).toBeUndefined()
	})

	test('without a locale, or on an entry with no translations, the tree mirrors the data', () => {
		expect(fieldsOf(entry).translations.en.title.address).toBe('team/jana#translations.en.title')
		expect(fieldsOf({ collection: 'site', id: 'site', data: site }, { locale: 'en' }).name.address).toBe('site/site#name')
	})
})

describe('editable', () => {
	const f = fieldsOf({ collection: 'site', id: 'site', data: site })

	test('marks a field with its address and a list with data-nua-list', () => {
		expect(editable(f.name)).toEqual({ 'data-nua-field': 'site/site#name' })
		expect(editable(f.links)).toEqual({ 'data-nua-list': 'site/site#links' })
		expect(editable(f.links.items[0]!.label)).toEqual({ 'data-nua-field': 'site/site#links.0.label' })
	})
})

describe('parseFieldAddress', () => {
	test('refuses what is not an address', () => {
		for (const bad of ['site#name', '/site#name', 'site/#name', 'site/site#', 'site/site', 'site/site#a..b', 'a#b/c']) {
			expect(parseFieldAddress(bad)).toBeNull()
		}
		expect(parseFieldAddress('site/site#links.0.label')).toEqual({ collection: 'site', id: 'site', path: 'links.0.label' })
	})
})

// Compile-time: the tree is typed from the entry's data, so a wrong path is a type error.
describe('fieldsOf — types', () => {
	test('paths the data does not have do not compile', () => {
		const f = fieldsOf({ collection: 'site', id: 'site', data: site })
		const name: FieldRef<string> = f.name
		const links: ListRef<{ label: string; href: string }> = f.links
		const label: string | undefined = f.links.items[0]?.label.value
		// @ts-expect-error not a field of Site
		void f.nmae
		// @ts-expect-error a link has no `title`
		void f.links.items[0]?.title
		// @ts-expect-error a leaf has no fields
		void f.name.length
		const t = fieldsOf(
			{ collection: 'team', id: 'jana', data: { photo: '', translations: { cs: { title: '' }, en: { title: '' } } } },
			{ locale: 'en' },
		)
		const title: string | undefined = t.title.value
		// @ts-expect-error `translations` is not read under a locale
		void t.translations
		expect([name, links, label, title]).toHaveLength(4)
	})
})
