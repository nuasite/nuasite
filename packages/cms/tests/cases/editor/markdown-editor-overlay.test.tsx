/** @jsxImportSource preact */
import { Editor, EditorStatus, editorViewCtx } from '@milkdown/core'
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { render } from 'preact'
import { act } from 'preact/test-utils'
import { MarkdownEditorOverlay } from '../../../src/editor/components/markdown-editor-overlay'
import * as signals from '../../../src/editor/signals'
import { loadMarkdownDraft, saveMarkdownDraft } from '../../../src/editor/storage'
import type { CollectionDefinition, FieldDefinition } from '../../../src/types'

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
/** What the page server answers itself, without the request being a save that is counted in `sent`. */
type Server = (url: string, body: Record<string, unknown>) => Response | undefined
/** From 0.73.0-beta.13 on: a malformed `unset` is refused before the entry is looked for. */
const currentServer: Server = (_, body) =>
	body.unset === undefined || Array.isArray(body.unset)
		? undefined
		: Response.json({ error: '"unset" must be a list of frontmatter keys' }, { status: 400 })
let server = currentServer
const realFetch = globalThis.fetch

beforeEach(() => {
	sent = []
	server = currentServer
	beforeAnswer = () => {}
	sessionStorage.clear()
	const respond = async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input)
		const body = init?.body === undefined ? {} : JSON.parse(String(init.body))
		const answer = server(url, body)
		if (answer) return answer
		sent.push({ url, body })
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

describe('over a page server of 0.72.6 or 0.67.4, which merges the frontmatter and does not know unset', () => {
	let file: Record<string, unknown>
	let updates: Array<Record<string, unknown>>

	beforeEach(() => {
		file = { title: 'A', date: '2026-05-04', order: 5, kind: 'news', author: 'eva' }
		updates = []
		// The two routes as both versions answer them (`markdown/content` and `markdown/update` in their api-routes.ts).
		server = (url, body) => {
			if (url.includes('/markdown/content')) return Response.json({ content: 'Old', frontmatter: file, filePath: FILE })
			if (body.filePath !== FILE) return Response.json({ success: false, error: 'Entry not found: posts/__nua-unset-check__' })
			updates.push(body)
			file = { ...file, ...Object(body.frontmatter) }
			return Response.json({ success: true })
		}
	})

	const openFile = () => {
		openEntry()
		signals.setMarkdownPage({ filePath: FILE, slug: 'a', frontmatter: { ...file }, content: 'Old', isDirty: false })
	}
	const submit = () => act(() => void root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
	const messages = () => signals.toasts.value.map(({ type, message }) => [type, message])

	test('clearing a date, number, select or reference is refused by name, and the other changes can be saved', async () => {
		await show(openFile)
		await act(() => signals.updateMarkdownFrontmatter({ title: 'B', date: undefined, order: undefined, kind: undefined, author: undefined }))
		await submit()
		await until(() => signals.toasts.value.length > 0)
		expect(updates).toEqual([])
		expect(messages()).toEqual([[
			'error',
			'Cannot be cleared on this site: "Date", "Order", "Kind", "Author". '
			+ 'The old value is back and nothing was saved. Save again to keep your other changes.',
		]])
		expect(signals.isMarkdownEditorOpen.value).toBe(true)
		expect(signals.currentMarkdownPage.value).toMatchObject({ frontmatter: { ...file, title: 'B' }, isDirty: true })

		await submit()
		await until(() => !signals.isMarkdownEditorOpen.value)
		expect(file).toEqual({ title: 'B', date: '2026-05-04', order: 5, kind: 'news', author: 'eva' })
		expect(messages().at(-1)).toEqual(['success', 'Content saved'])
	})

	/** Runs `change` while the server is being asked for the values of the file. */
	const whileAsked = (change: () => void) => {
		const answer = server
		server = (url, body) => {
			if (url.includes('/markdown/content')) change()
			return answer(url, body)
		}
	}

	test('a field filled in again while the server is asked keeps what was typed', async () => {
		whileAsked(() => signals.updateMarkdownFrontmatter({ date: '2027-01-01' }))
		await show(openFile)
		await act(() => signals.updateMarkdownFrontmatter({ date: undefined, order: undefined }))
		await submit()
		await until(() => signals.toasts.value.length > 0)
		expect(signals.currentMarkdownPage.value?.frontmatter).toEqual({ ...file, date: '2027-01-01' })
		expect(messages()[0]?.[1]).toStartWith('Cannot be cleared on this site: "Order". The old value is back')

		await submit()
		await until(() => !signals.isMarkdownEditorOpen.value)
		expect(file).toMatchObject({ date: '2027-01-01', order: 5 })
	})

	test('the message does not say that the old value is back when every field was filled in again', async () => {
		whileAsked(() => signals.updateMarkdownFrontmatter({ date: '2027-01-01' }))
		await show(openFile)
		await act(() => signals.updateMarkdownFrontmatter({ date: undefined }))
		await submit()
		await until(() => signals.toasts.value.length > 0)
		expect(updates).toEqual([])
		expect(signals.currentMarkdownPage.value?.frontmatter.date).toBe('2027-01-01')
		expect(messages()).toEqual([['error', 'Cannot be cleared on this site: "Date". Nothing was saved. Save again to keep your changes.']])
	})

	test('a field the file has as an empty text is no obstacle, and stays so', async () => {
		file.date = ''
		await show(openFile)
		await act(() => signals.updateMarkdownFrontmatter({ title: 'B', date: undefined }))
		await submit()
		await until(() => !signals.isMarkdownEditorOpen.value)
		expect(file).toMatchObject({ title: 'B', date: '' })
		expect(messages()).toEqual([['success', 'Content saved']])
	})

	test('a field filled in and cleared again, which the file never had, is no obstacle', async () => {
		await show(openFile)
		await act(() => signals.updateMarkdownFrontmatter({ title: 'B', until: undefined }))
		await submit()
		await until(() => !signals.isMarkdownEditorOpen.value)
		expect(file.title).toBe('B')
		expect(messages()).toEqual([['success', 'Content saved']])
	})

	test('a field cleared inside an object is removed, as the object is sent whole', async () => {
		file.seo = { weight: 5, until: '2026-05-04' }
		await show(openFile)
		await act(() => signals.updateMarkdownFrontmatter({ seo: { weight: 5, until: undefined } }))
		await submit()
		await until(() => !signals.isMarkdownEditorOpen.value)
		expect(file.seo).toEqual({ weight: 5 })
	})

	test('when the server does not say whether it can clear a field, nothing is saved', async () => {
		server = () => new Response('Down', { status: 502 })
		await show(openFile)
		await act(() => signals.updateMarkdownFrontmatter({ date: undefined }))
		await submit()
		await until(() => signals.toasts.value.length > 0)
		expect(messages()).toEqual([['error', 'Save failed: Could not find out whether a field can be cleared (502)']])
		expect(signals.isMarkdownEditorOpen.value).toBe(true)
	})
})

const nestedWith = (weight: FieldDefinition): CollectionDefinition => ({
	...POSTS,
	fields: [
		{ name: 'title', type: 'text', required: true },
		{ name: 'seo', type: 'object', required: false, fields: [weight, { name: 'until', type: 'date', required: false }] },
		{ name: 'items', type: 'array', itemType: 'object', required: false, fields: [weight] },
	],
})
const NESTED = nestedWith({ name: 'weight', type: 'number', required: true, requiredDeclared: true })
/** As the scan gives it for a collection with no config: `required` says only that every entry has it. */
const INFERRED = nestedWith({ name: 'weight', type: 'number', required: true })
const nestedCases = [
	{ frontmatter: { seo: { weight: 5 } }, label: 'Seo > Weight' },
	{ frontmatter: { items: [{ weight: 5 }] }, label: 'Items > 1 > Weight' },
]
for (const { frontmatter, label } of nestedCases) {
	test(`a required number cleared inside an entry is refused by name: ${label}`, async () => {
		await show(() => {
			openEntry()
			signals.markdownEditorState.value = { ...signals.markdownEditorState.value, collectionDefinition: NESTED }
			signals.updateMarkdownFrontmatter(frontmatter)
		})
		if (!root.querySelector('input[type="number"]')) {
			await act(() => [...root.querySelectorAll('button')].find(button => /metadata/i.test(button.textContent + button.title))!.click())
		}
		const type = (value: string) =>
			act(() => {
				// The object is shown even when the entry has none; the items come after it.
				const input = [...root.querySelectorAll<HTMLInputElement>('input[type="number"]')].at(-1)!
				input.value = value
				input.dispatchEvent(new Event('input', { bubbles: true }))
			})
		const submit = () => act(() => void root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
		await type('')
		await submit()
		expect(sent).toEqual([])
		expect(signals.toasts.value.map(({ message }) => message)).toEqual([`Field "${label}" is required`])

		await type('7')
		await save()
		expect(sent).toHaveLength(1)
	})
}

test('a number no schema declares required can be cleared inside an object and a list item', async () => {
	await show(() => {
		openEntry()
		signals.markdownEditorState.value = { ...signals.markdownEditorState.value, collectionDefinition: INFERRED }
		signals.updateMarkdownFrontmatter({ seo: { weight: undefined }, items: [{ weight: undefined }] })
	})
	await save()
	expect(sent[0]?.body.frontmatter).toEqual({ title: 'A', seo: {}, items: [{}] })
})

test('an optional date cleared inside an object is saved without it', async () => {
	await show(() => {
		openEntry()
		signals.markdownEditorState.value = { ...signals.markdownEditorState.value, collectionDefinition: NESTED }
		signals.updateMarkdownFrontmatter({ seo: { weight: 5, until: undefined } })
	})
	await save()
	expect(sent[0]?.body.frontmatter).toEqual({ title: 'A', seo: { weight: 5 } })
})

test('a required number cleared in a list item of a new entry is refused', async () => {
	await show(() => signals.openMarkdownEditorForNewPage('posts', NESTED))
	await act(() => signals.updateMarkdownFrontmatter({ title: 'New post', items: [{ weight: undefined }] }))
	await act(() => void root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
	expect(sent).toEqual([])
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
