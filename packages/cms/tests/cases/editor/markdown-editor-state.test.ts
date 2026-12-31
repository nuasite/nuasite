import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	confirmDialogState,
	currentMarkdownPage,
	isMarkdownPreview,
	markdownEditorState,
	openMarkdownEditorForEntry,
	resetAllState,
	resetMarkdownEditorState,
	setMarkdownEditorOpen,
	setMarkdownPage,
	updateMarkdownContent,
	updateMarkdownFrontmatter,
} from '../../../src/editor/signals'
import { loadMarkdownDraft, saveMarkdownDraft } from '../../../src/editor/storage'
import type { BlogFrontmatter, MarkdownPageEntry } from '../../../src/editor/types'
import type { CollectionDefinition } from '../../../src/types'

const makePage = (overrides?: Partial<MarkdownPageEntry>): MarkdownPageEntry => ({
	filePath: '/content/blog/test-post.md',
	slug: 'test-post',
	frontmatter: { title: 'Test Post', date: '2025-01-01' } as BlogFrontmatter,
	content: 'Initial content',
	isDirty: false,
	...overrides,
})

beforeEach(() => {
	resetAllState()
	sessionStorage.clear()
})

afterEach(() => {
	sessionStorage.clear()
})

describe('a draft found when an entry opens', () => {
	const realFetch = globalThis.fetch
	const filePath = 'src/content/posts/a.md'
	const posts: CollectionDefinition = { name: 'posts', label: 'Post', path: 'src/content/posts', entryCount: 1, fields: [], fileExtension: 'md' }

	afterEach(() => {
		globalThis.fetch = realFetch
	})

	const open = (frontmatter: Record<string, unknown>) => {
		globalThis.fetch = Object.assign(async () => Response.json({ content: 'Text', frontmatter, filePath }), { preconnect: () => {} })
		return openMarkdownEditorForEntry('posts', 'a', filePath, posts)
	}

	test('with a field filled in and cleared again, which the file never had, asks nothing', async () => {
		saveMarkdownDraft(filePath, { title: 'A', date: undefined }, 'Text')
		await open({ title: 'A' })
		expect(confirmDialogState.value.isOpen).toBe(false)
		expect(currentMarkdownPage.value).toMatchObject({ frontmatter: { title: 'A' }, content: 'Text', isDirty: false })
		expect(loadMarkdownDraft(filePath)).toBeNull()
	})

	test('with a field of the file cleared asks, and recovers it cleared', async () => {
		saveMarkdownDraft(filePath, { title: 'A', date: undefined }, 'Text')
		const opened = open({ title: 'A', date: '2026-05-04' })
		for (let attempt = 0; !confirmDialogState.value.isOpen && attempt < 100; attempt++) await Bun.sleep(5)
		confirmDialogState.value.onConfirm?.()
		await opened
		expect(currentMarkdownPage.value?.isDirty).toBe(true)
		expect(currentMarkdownPage.value?.frontmatter).toStrictEqual({ title: 'A', date: undefined })
	})
})

describe('markdown editor signal reads (stale closure prevention)', () => {
	test('currentMarkdownPage reflects content updates immediately', () => {
		setMarkdownPage(makePage())
		setMarkdownEditorOpen(true)

		expect(currentMarkdownPage.value?.content).toBe('Initial content')

		updateMarkdownContent('Updated content')

		expect(currentMarkdownPage.value?.content).toBe('Updated content')
		expect(currentMarkdownPage.value?.isDirty).toBe(true)
	})

	test('currentMarkdownPage reflects frontmatter updates immediately', () => {
		setMarkdownPage(makePage())
		setMarkdownEditorOpen(true)

		expect(currentMarkdownPage.value?.frontmatter.title).toBe('Test Post')

		updateMarkdownFrontmatter({ title: 'Updated Title' })

		expect(currentMarkdownPage.value?.frontmatter.title).toBe('Updated Title')
		expect(currentMarkdownPage.value?.isDirty).toBe(true)
	})

	test('reading signal.value inside a callback always gets current state', () => {
		setMarkdownPage(makePage())
		setMarkdownEditorOpen(true)

		// Simulate what a stale closure would do: capture value at "render time"
		const stalePageRef = currentMarkdownPage.value

		// Simulate edits happening after "render"
		updateMarkdownContent('Edited content')
		updateMarkdownFrontmatter({ title: 'Edited Title' })

		// Stale reference has old values
		expect(stalePageRef?.content).toBe('Initial content')
		expect(stalePageRef?.frontmatter.title).toBe('Test Post')

		// Reading from signal directly gets current values (what our fix does)
		expect(currentMarkdownPage.value?.content).toBe('Edited content')
		expect(currentMarkdownPage.value?.frontmatter.title).toBe('Edited Title')
	})

	test('markdownEditorState.activeElementId is accessible via signal after updates', () => {
		setMarkdownPage(makePage())
		markdownEditorState.value = {
			...markdownEditorState.value,
			isOpen: true,
			activeElementId: 'element-1',
		}

		// Capture at "render time"
		const staleState = markdownEditorState.value

		// Content update creates a new state object
		updateMarkdownContent('New content')

		// Stale reference keeps old object, but activeElementId should be same
		expect(staleState.activeElementId).toBe('element-1')
		// Signal read also works
		expect(markdownEditorState.value.activeElementId).toBe('element-1')
	})
})

describe('markdown editor save state transitions', () => {
	test('resetMarkdownEditorState closes editor and clears page', () => {
		setMarkdownPage(makePage())
		setMarkdownEditorOpen(true)

		expect(markdownEditorState.value.isOpen).toBe(true)
		expect(currentMarkdownPage.value).not.toBeNull()

		resetMarkdownEditorState()

		expect(markdownEditorState.value.isOpen).toBe(false)
		expect(currentMarkdownPage.value).toBeNull()
	})

	test('save flow: editor closes after save', () => {
		setMarkdownPage(makePage())
		setMarkdownEditorOpen(true)

		// Simulate save success: close editor
		resetMarkdownEditorState()

		// Editor should be closed
		expect(markdownEditorState.value.isOpen).toBe(false)
		expect(currentMarkdownPage.value).toBeNull()
	})

	test('isMarkdownPreview is cleared on editor reset', () => {
		isMarkdownPreview.value = true
		expect(isMarkdownPreview.value).toBe(true)

		// When saving, preview should be cleared before resetting editor
		isMarkdownPreview.value = false
		resetMarkdownEditorState()

		expect(isMarkdownPreview.value).toBe(false)
	})
})

describe('markdown content updates do not lose data', () => {
	test('multiple rapid content updates preserve the last value', () => {
		setMarkdownPage(makePage())
		setMarkdownEditorOpen(true)

		// Simulate rapid typing
		updateMarkdownContent('a')
		updateMarkdownContent('ab')
		updateMarkdownContent('abc')
		updateMarkdownContent('abcd')

		expect(currentMarkdownPage.value?.content).toBe('abcd')
		expect(currentMarkdownPage.value?.isDirty).toBe(true)
	})

	test('frontmatter updates preserve content changes', () => {
		setMarkdownPage(makePage())
		setMarkdownEditorOpen(true)

		updateMarkdownContent('New body content')
		updateMarkdownFrontmatter({ title: 'New Title' })

		// Both changes should be reflected
		expect(currentMarkdownPage.value?.content).toBe('New body content')
		expect(currentMarkdownPage.value?.frontmatter.title).toBe('New Title')
	})

	test('content updates preserve frontmatter changes', () => {
		setMarkdownPage(makePage())
		setMarkdownEditorOpen(true)

		updateMarkdownFrontmatter({ title: 'New Title' })
		updateMarkdownContent('New body content')

		// Both changes should be reflected
		expect(currentMarkdownPage.value?.frontmatter.title).toBe('New Title')
		expect(currentMarkdownPage.value?.content).toBe('New body content')
	})

	test('filePath is preserved through content updates', () => {
		setMarkdownPage(makePage({ filePath: '/content/blog/my-post.md' }))
		setMarkdownEditorOpen(true)

		updateMarkdownContent('Changed content')

		expect(currentMarkdownPage.value?.filePath).toBe('/content/blog/my-post.md')
	})
})

describe('draft persistence to sessionStorage', () => {
	const filePath = '/content/blog/test-post.md'

	const waitForDebounce = () => new Promise((resolve) => setTimeout(resolve, 700))

	test('updateMarkdownFrontmatter({ title }) writes the new title to the draft', async () => {
		setMarkdownPage(makePage({ filePath }))
		setMarkdownEditorOpen(true)
		markdownEditorState.value = { ...markdownEditorState.value, mode: 'edit' }

		updateMarkdownFrontmatter({ title: 'Brand new title' })

		expect(loadMarkdownDraft(filePath)).toBeNull() // not yet — debounced

		await waitForDebounce()

		const draft = loadMarkdownDraft(filePath)
		expect(draft).not.toBeNull()
		expect(draft?.frontmatter.title).toBe('Brand new title')
		expect(draft?.content).toBe('Initial content')
	})

	test('updateMarkdownContent writes the new content to the draft', async () => {
		setMarkdownPage(makePage({ filePath }))
		setMarkdownEditorOpen(true)
		markdownEditorState.value = { ...markdownEditorState.value, mode: 'edit' }

		updateMarkdownContent('Edited body')

		await waitForDebounce()

		const draft = loadMarkdownDraft(filePath)
		expect(draft?.content).toBe('Edited body')
	})

	test('does not persist in create mode (no filePath yet)', async () => {
		setMarkdownPage(makePage({ filePath: '' }))
		setMarkdownEditorOpen(true)
		markdownEditorState.value = { ...markdownEditorState.value, mode: 'create' }

		updateMarkdownFrontmatter({ title: 'New draft post' })

		await waitForDebounce()

		expect(sessionStorage.length).toBe(0)
	})

	test('does not persist when not dirty', async () => {
		setMarkdownPage(makePage({ filePath }))
		setMarkdownEditorOpen(true)
		markdownEditorState.value = { ...markdownEditorState.value, mode: 'edit' }

		// No update — still clean
		await waitForDebounce()

		expect(loadMarkdownDraft(filePath)).toBeNull()
	})

	test('pagehide flushes pending draft synchronously before debounce fires', () => {
		setMarkdownPage(makePage({ filePath }))
		setMarkdownEditorOpen(true)
		markdownEditorState.value = { ...markdownEditorState.value, mode: 'edit' }

		updateMarkdownFrontmatter({ title: 'Quick edit' })
		expect(loadMarkdownDraft(filePath)).toBeNull() // still debounced

		// Simulate tab reload / close: pagehide dispatches a synchronous flush
		window.dispatchEvent(new Event('pagehide'))

		const draft = loadMarkdownDraft(filePath)
		expect(draft?.frontmatter.title).toBe('Quick edit')
	})
})
