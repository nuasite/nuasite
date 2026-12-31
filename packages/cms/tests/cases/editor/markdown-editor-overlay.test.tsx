/** @jsxImportSource preact */
import { Editor, EditorStatus, editorViewCtx } from '@milkdown/core'
import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { MarkdownEditorOverlay } from '../../../src/editor/components/markdown-editor-overlay'
import * as signals from '../../../src/editor/signals'
import { loadMarkdownDraft, saveMarkdownDraft } from '../../../src/editor/storage'
import type { CollectionDefinition } from '../../../src/types'

const FILE = 'src/content/posts/a.md'
const POSTS: CollectionDefinition = {
	name: 'posts',
	label: 'Post',
	path: 'src/content/posts',
	entryCount: 1,
	fields: [{ name: 'title', type: 'text', required: true }, { name: 'perex', type: 'text', required: false }],
	fileExtension: 'md',
	entries: [{ slug: 'new-post', sourcePath: 'src/content/posts/new-post.md', pathname: '/posts/new-post' }],
}

// The component keeps its editor to itself; watching `Editor.make` is the way to reach it.
const make = spyOn(Editor, 'make')
const builtEditors = (): Editor[] => make.mock.results.flatMap(result => (result.type === 'return' ? [result.value] : []))

let root: HTMLElement
let sent: Array<{ url: string; body: Record<string, unknown> }> = []
let beforeAnswer: () => Promise<void> | void = () => {}
const realFetch = globalThis.fetch

beforeEach(() => {
	sent = []
	beforeAnswer = () => {}
	sessionStorage.clear()
	const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input)
		sent.push({ url, body: JSON.parse(String(init?.body)) })
		await beforeAnswer()
		return Response.json(url.includes('/create') ? { success: true, filePath: 'src/content/posts/new-post.md', slug: 'new-post' } : { success: true })
	}
	globalThis.fetch = Object.assign(respond, { preconnect: () => {} })
	document.body.innerHTML = '<article data-cms-id="cms-0" data-cms-markdown><p>Old</p></article><div id="root"></div>'
	root = document.getElementById('root')!
})

afterEach(async () => {
	await act(() => {
		render(null, root)
		signals.stopRedirectCountdown()
		signals.resetAllState()
	})
	await until(() => builtEditors().every(editor => editor.status === EditorStatus.Destroyed))
	make.mockClear()
	globalThis.fetch = realFetch
	document.body.innerHTML = ''
})

afterAll(() => {
	make.mockRestore()
})

async function until(condition: () => boolean): Promise<void> {
	for (let attempt = 0; !condition(); attempt++) {
		if (attempt === 200) throw new Error('Timed out waiting')
		await act(() => new Promise<void>(resolve => setTimeout(resolve, 10)))
	}
}

async function show(open: () => void): Promise<void> {
	await act(() => {
		open()
		render(<MarkdownEditorOverlay />, root)
	})
	await until(() => builtEditors().at(-1)?.status === EditorStatus.Created)
}

const openEntry = () => {
	signals.setMarkdownPage({ filePath: FILE, slug: 'a', frontmatter: { title: 'A' }, content: 'Old', isDirty: false })
	signals.setMarkdownActiveElement('cms-0')
	signals.setMarkdownEditorOpen(true)
}

/** Types at the end of the body. Milkdown reports it to the component only after a pause. */
function typeBody(text: string): void {
	const view = builtEditors().at(-1)!.ctx.get(editorViewCtx)
	view.dispatch(view.state.tr.insertText(text, view.state.doc.content.size - 1))
}

async function save(): Promise<void> {
	const count = sent.length
	await act(() => {
		root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
	})
	await until(() => sent.length > count && root.querySelector('button[type="submit"]')?.hasAttribute('disabled') !== true)
}

test('a save sends what was typed right before it, shows it on the page and closes the editor', async () => {
	await show(openEntry)
	typeBody(' text')
	saveMarkdownDraft(FILE, { title: 'A' }, 'Old text')
	await save()
	expect(sent.map(({ body }) => body)).toEqual([{ filePath: FILE, content: 'Old text\n', frontmatter: { title: 'A' } }])
	expect(signals.isMarkdownEditorOpen.value).toBe(false)
	expect(document.querySelector('article')!.textContent).toBe('Old text')
	expect(loadMarkdownDraft(FILE)).toBeNull()
})

test('a save names the cleared fields, which JSON would drop without a trace', async () => {
	await show(openEntry)
	await act(() => signals.updateMarkdownFrontmatter({ date: undefined }))
	await save()
	expect(sent.map(({ body }) => body)).toEqual([{ filePath: FILE, content: 'Old', frontmatter: { title: 'A' }, unset: ['date'] }])
})

for (const typed of ['body', 'field'] as const) {
	test(`what is typed into the ${typed} while the entry saves stays in the editor, unsaved`, async () => {
		await show(openEntry)
		typeBody(' text')
		beforeAnswer = () => typed === 'body' ? typeBody(' and more') : signals.updateMarkdownFrontmatter({ title: 'B' })
		await save()
		const content = typed === 'body' ? 'Old text and more\n' : 'Old text\n'
		const frontmatter = { title: typed === 'body' ? 'A' : 'B' }
		expect(signals.isMarkdownEditorOpen.value).toBe(true)
		expect(signals.currentMarkdownPage.value).toMatchObject({ content, frontmatter, isDirty: true })
		// The page shows what the file has, not what is still being typed.
		expect(document.querySelector('article')!.textContent).toBe('Old text')

		beforeAnswer = () => {}
		await save()
		expect(sent.at(-1)?.body).toEqual({ filePath: FILE, content, frontmatter })
		expect(signals.isMarkdownEditorOpen.value).toBe(false)
	})
}

test('a save does not touch an entry opened after its editor was closed', async () => {
	await show(openEntry)
	const other = { filePath: 'src/content/posts/b.md', slug: 'b', frontmatter: {}, content: 'Other', isDirty: true }
	beforeAnswer = () => signals.setMarkdownPage(other)
	await save()
	expect(signals.currentMarkdownPage.value).toEqual(other)
	expect(signals.isMarkdownEditorOpen.value).toBe(true)
})

test('what is typed while an entry is created is saved to the new file, not created again', async () => {
	await show(() => signals.openMarkdownEditorForNewPage('posts', POSTS))
	await act(() => signals.updateMarkdownFrontmatter({ title: 'New post' }))
	typeBody('Text')
	beforeAnswer = () => typeBody(' and more')
	await save()
	expect(sent.map(({ url }) => url.split('/').at(-1))).toEqual(['create'])
	expect(signals.markdownEditorState.value).toMatchObject({ isOpen: true, mode: 'edit' })
	expect(signals.redirectCountdown.value).toBeNull()

	beforeAnswer = () => {}
	await save()
	// The field nobody filled in stays out of the file, as it does when an entry is created.
	expect(sent.at(-1)).toMatchObject({ body: { filePath: 'src/content/posts/new-post.md', content: 'Text and more\n' } })
	expect(sent.at(-1)?.body.frontmatter).toEqual({ title: 'New post' })
	expect(signals.isMarkdownEditorOpen.value).toBe(false)
})

test('an entry created with nothing typed meanwhile closes the form and offers its page', async () => {
	await show(() => signals.openMarkdownEditorForNewPage('posts', POSTS))
	await act(() => signals.updateMarkdownFrontmatter({ title: 'New post' }))
	await save()
	expect(signals.isMarkdownEditorOpen.value).toBe(false)
	expect(signals.redirectCountdown.value?.url).toBe('/posts/new-post')
})
