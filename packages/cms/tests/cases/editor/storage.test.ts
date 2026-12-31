import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	clearAllEditsFromStorage,
	clearEditsFromStorage,
	clearMarkdownDraft,
	hasAnyMarkdownDraft,
	loadEditsFromStorage,
	loadImageEditsFromStorage,
	loadMarkdownDraft,
	pageKey,
	saveEditsToStorage,
	saveImageEditsToStorage,
	saveMarkdownDraft,
} from '../../../src/editor/storage'
import type { PendingChange } from '../../../src/editor/types'

beforeEach(() => {
	sessionStorage.clear()
})

afterEach(() => {
	sessionStorage.clear()
})

test('saveEditsToStorage saves dirty changes', () => {
	const pendingChanges = new Map<string, PendingChange>()

	const mockElement = document.createElement('div')
	mockElement.innerHTML = 'Test content'

	pendingChanges.set('test-id', {
		element: mockElement,
		originalHTML: 'Original',
		originalText: 'Original',
		newText: 'Modified',
		currentHTML: 'Test content',
		isDirty: true,
	})

	saveEditsToStorage(pendingChanges)

	const stored = sessionStorage.getItem(pageKey('cms-pending-edits'))
	expect(stored).not.toBeNull()

	const parsed = JSON.parse(stored!)
	expect(parsed['test-id']).toBeDefined()
	expect(parsed['test-id'].newText).toBe('Modified')
	expect(parsed['test-id'].originalText).toBe('Original')
})

test('saveEditsToStorage does not save clean changes', () => {
	const pendingChanges = new Map<string, PendingChange>()

	const mockElement = document.createElement('div')
	mockElement.innerHTML = 'Test content'

	pendingChanges.set('test-id', {
		element: mockElement,
		originalHTML: 'Original',
		originalText: 'Original',
		newText: 'Original',
		currentHTML: 'Original',
		isDirty: false,
	})

	saveEditsToStorage(pendingChanges)

	const stored = sessionStorage.getItem(pageKey('cms-pending-edits'))
	expect(stored).not.toBeNull()

	const parsed = JSON.parse(stored!)
	expect(parsed['test-id']).toBeUndefined()
})

test('loadEditsFromStorage returns saved edits', () => {
	const edits = {
		'test-id': {
			originalText: 'Original',
			newText: 'Modified',
			currentHTML: 'Test content',
		},
	}

	sessionStorage.setItem(pageKey('cms-pending-edits'), JSON.stringify(edits))

	const loaded = loadEditsFromStorage()
	expect(loaded['test-id']).toBeDefined()
	expect(loaded['test-id']?.newText).toBe('Modified')
})

test('loadEditsFromStorage returns empty object when no data', () => {
	const loaded = loadEditsFromStorage()
	expect(loaded).toEqual({})
})

test('loadEditsFromStorage handles invalid JSON gracefully', () => {
	sessionStorage.setItem(pageKey('cms-pending-edits'), 'invalid json')

	const loaded = loadEditsFromStorage()
	expect(loaded).toEqual({})
})

test('clearEditsFromStorage removes stored data', () => {
	sessionStorage.setItem(pageKey('cms-pending-edits'), JSON.stringify({ test: 'data' }))

	clearEditsFromStorage()

	const stored = sessionStorage.getItem(pageKey('cms-pending-edits'))
	expect(stored).toBeNull()
})

test('saveEditsToStorage handles multiple changes', () => {
	const pendingChanges = new Map<string, PendingChange>()

	const mockElement1 = document.createElement('div')
	mockElement1.innerHTML = 'Content 1'

	const mockElement2 = document.createElement('div')
	mockElement2.innerHTML = 'Content 2'

	pendingChanges.set('id-1', {
		element: mockElement1,
		originalHTML: 'Original 1',
		originalText: 'Original 1',
		newText: 'Modified 1',
		currentHTML: 'Content 1',
		isDirty: true,
	})

	pendingChanges.set('id-2', {
		element: mockElement2,
		originalHTML: 'Original 2',
		originalText: 'Original 2',
		newText: 'Modified 2',
		currentHTML: 'Content 2',
		isDirty: true,
	})

	saveEditsToStorage(pendingChanges)

	const loaded = loadEditsFromStorage()
	expect(Object.keys(loaded).length).toBe(2)
	expect(loaded['id-1']?.newText).toBe('Modified 1')
	expect(loaded['id-2']?.newText).toBe('Modified 2')
})

test('unsaved edits come back only on the page they were made on', () => {
	const originalLocation = Object.getOwnPropertyDescriptor(window, 'location')
	const openPage = (path: string) =>
		Object.defineProperty(window, 'location', { value: new URL(path, 'http://site.test'), configurable: true, writable: true })
	const element = document.createElement('p')
	try {
		openPage('/about')
		const text = { element, originalHTML: 'About us', originalText: 'About us', newText: 'Edited', currentHTML: 'Edited', isDirty: true }
		saveEditsToStorage(new Map([['cms-2', text]]))
		const image = { originalSrc: '/a.jpg', newSrc: '/b.jpg', originalAlt: '', newAlt: '', originalSrcSet: '', isDirty: true }
		saveImageEditsToStorage(new Map([['cms-3', { element: document.createElement('img'), cmsId: 'cms-3', ...image }]]))

		openPage('/')
		expect(loadEditsFromStorage()).toEqual({})
		expect(loadImageEditsFromStorage()).toEqual({})
		clearAllEditsFromStorage()

		openPage('/about/')
		expect(loadEditsFromStorage()['cms-2']?.newText).toBe('Edited')
		expect(loadImageEditsFromStorage()['cms-3']?.newSrc).toBe('/b.jpg')
	} finally {
		if (originalLocation) Object.defineProperty(window, 'location', originalLocation)
	}
})

describe('markdown drafts', () => {
	const filePath = '/content/blog/test-post.md'

	test('saveMarkdownDraft + loadMarkdownDraft round-trip', () => {
		saveMarkdownDraft(filePath, { title: 'Hello', date: '2026-05-11' }, 'Body content')

		const loaded = loadMarkdownDraft(filePath)
		expect(loaded).not.toBeNull()
		expect(loaded?.content).toBe('Body content')
		expect(loaded?.frontmatter).toEqual({ title: 'Hello', date: '2026-05-11' })
		expect(typeof loaded?.savedAt).toBe('number')
	})

	test('a draft keeps which fields were cleared', () => {
		saveMarkdownDraft(filePath, { title: 'Hello', date: undefined }, 'Body content')

		const frontmatter = loadMarkdownDraft(filePath)?.frontmatter ?? {}
		expect(Object.keys(frontmatter)).toEqual(['title', 'date'])
		expect(frontmatter.date).toBeUndefined()

		const nested = { items: [{ n: 1 }, { n: undefined }], seo: { weight: undefined } }
		saveMarkdownDraft(filePath, nested, 'Body content')
		expect(loadMarkdownDraft(filePath)?.frontmatter).toStrictEqual(nested)
	})

	test('loadMarkdownDraft returns null when no draft exists', () => {
		expect(loadMarkdownDraft(filePath)).toBeNull()
	})

	test('clearMarkdownDraft removes the draft', () => {
		saveMarkdownDraft(filePath, { title: 'X' }, 'body')
		expect(loadMarkdownDraft(filePath)).not.toBeNull()

		clearMarkdownDraft(filePath)
		expect(loadMarkdownDraft(filePath)).toBeNull()
	})

	test('drafts are keyed per filePath', () => {
		saveMarkdownDraft('/content/blog/a.md', { title: 'A' }, 'body a')
		saveMarkdownDraft('/content/blog/b.md', { title: 'B' }, 'body b')

		expect(loadMarkdownDraft('/content/blog/a.md')?.content).toBe('body a')
		expect(loadMarkdownDraft('/content/blog/b.md')?.content).toBe('body b')

		clearMarkdownDraft('/content/blog/a.md')
		expect(loadMarkdownDraft('/content/blog/a.md')).toBeNull()
		expect(loadMarkdownDraft('/content/blog/b.md')?.content).toBe('body b')
	})

	test('helpers no-op on empty filePath', () => {
		// Doesn't throw and doesn't write a key
		saveMarkdownDraft('', { title: 'X' }, 'body')
		expect(loadMarkdownDraft('')).toBeNull()
		clearMarkdownDraft('')
	})

	test('loadMarkdownDraft handles invalid JSON gracefully', () => {
		sessionStorage.setItem('cms-markdown-draft:/x.md', 'not json')
		expect(loadMarkdownDraft('/x.md')).toBeNull()
	})

	test('hasAnyMarkdownDraft reflects presence of any draft key', () => {
		expect(hasAnyMarkdownDraft()).toBe(false)

		saveMarkdownDraft('/content/blog/x.md', { title: 'X' }, 'body')
		expect(hasAnyMarkdownDraft()).toBe(true)

		clearMarkdownDraft('/content/blog/x.md')
		expect(hasAnyMarkdownDraft()).toBe(false)
	})

	test('hasAnyMarkdownDraft ignores unrelated sessionStorage keys', () => {
		sessionStorage.setItem(pageKey('cms-pending-edits'), '{}')
		sessionStorage.setItem('cms-settings', '{}')
		expect(hasAnyMarkdownDraft()).toBe(false)
	})
})
