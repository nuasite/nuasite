import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { _resetToastThrottles, saveAllChanges, startEditMode, stopEditMode } from '../../../src/editor/editor'
import { clearHistory, performRedo, performUndo } from '../../../src/editor/history'
import {
	deleteAcrossItems,
	editLink,
	getListItemMarks,
	getListItems,
	insertLines,
	moveItem,
	removeLink,
	selectsSeveralItems,
	splitItem,
} from '../../../src/editor/list-editing'
import * as signals from '../../../src/editor/signals'
import { loadEditsFromStorage } from '../../../src/editor/storage'
import { STRINGS } from '../../../src/editor/strings'
import type { CmsConfig, SaveBatchRequest } from '../../../src/editor/types'

/** A list with the selection where `|` stands in `markup`; two of them select what is between. */
function listWith(markup: string): HTMLElement {
	document.body.innerHTML = markup
	const list = document.querySelector('ul')!
	const ends: Array<[Node, number]> = []
	const texts = document.createTreeWalker(list, NodeFilter.SHOW_TEXT)
	while (texts.nextNode()) {
		const text = texts.currentNode
		for (let at = text.nodeValue!.indexOf('|'); at >= 0; at = text.nodeValue!.indexOf('|')) {
			text.nodeValue = text.nodeValue!.replace('|', '')
			ends.push([text, at])
		}
	}
	const [start, end = start] = ends
	if (start && end) {
		const range = document.createRange()
		range.setStart(...start)
		range.setEnd(...end)
		getSelection()!.removeAllRanges()
		getSelection()!.addRange(range)
	}
	return list
}

/** The items with `|` put in where the caret is. */
function shown(list: HTMLElement): string[] {
	const range = getSelection()!.getRangeAt(0)
	const mark = document.createTextNode('|')
	range.cloneRange().insertNode(mark)
	const items = getListItems(list)
	mark.remove()
	return items
}

afterEach(() => {
	document.body.innerHTML = ''
})

describe('typing in a list', () => {
	test('Enter splits the item at the caret and copies what styles it', () => {
		const list = listWith('<ul><li data-astro-cid-x="" id="first">Spade| and hose</li></ul>')
		splitItem(list)
		expect(shown(list)).toEqual(['Spade', '| and hose'])
		expect(list.children[1]!.hasAttribute('data-astro-cid-x')).toBe(true)
		expect(list.children[1]!.id).toBe('')
	})

	test('Enter at the end starts an empty item, and Enter there adds no other', () => {
		const list = listWith('<ul><li>Spade|</li><li>Hose</li></ul>')
		splitItem(list)
		splitItem(list)
		expect(shown(list)).toEqual(['Spade', '|', 'Hose'])
	})

	test('Enter at the start puts the empty item before, and Backspace takes it back: the text stays in its own item', () => {
		const list = listWith('<ul><li id="first">\n\t|Spade</li><li>Hose</li></ul>')
		splitItem(list)
		expect(shown(list)).toEqual(['', '|Spade', 'Hose'])
		expect(list.children[1]!.id).toBe('first')
		deleteAcrossItems(list, 'backward')
		expect(getListItems(list)).toEqual(['Spade', 'Hose'])
		expect(list.children[0]!.id).toBe('first')
	})

	test('Enter inside an element with an id leaves the id on one side', () => {
		const list = listWith('<ul><li><strong id="x">Spa|de</strong></li></ul>')
		splitItem(list)
		expect(getListItems(list)).toEqual(['<strong id="x">Spa</strong>', '<strong>de</strong>'])
	})

	test('Enter inside formatting keeps it on both sides', () => {
		const list = listWith('<ul><li>A <strong>sharp| new</strong> spade</li></ul>')
		splitItem(list)
		expect(getListItems(list)).toEqual(['A <strong>sharp</strong>', '<strong> new</strong> spade'])
	})

	test('Backspace removes an empty item and puts the caret at the end of the one before', () => {
		const list = listWith('<ul><li>Spade|</li><li>Hose</li></ul>')
		splitItem(list)
		expect(deleteAcrossItems(list, 'backward')).toBe(true)
		expect(shown(list)).toEqual(['Spade|', 'Hose'])
	})

	test('Backspace at the start joins the item to the one before, Delete at the end joins the next', () => {
		const back = listWith('<ul><li>Spade</li><li>\n\t|Hose</li></ul>')
		expect(deleteAcrossItems(back, 'backward')).toBe(true)
		expect(getListItems(back).map(item => item.replace(/\s+/g, ' '))).toEqual(['Spade Hose'])

		const forward = listWith('<ul><li>Spade|</li><li>Hose</li></ul>')
		expect(deleteAcrossItems(forward, 'forward')).toBe(true)
		expect(shown(forward)).toEqual(['Spade|Hose'])
	})

	test('inside an item the browser deletes, and at the ends of the list nothing leaves it', () => {
		expect(deleteAcrossItems(listWith('<ul><li>Sp|ade</li></ul>'), 'backward')).toBe(false)
		const list = listWith('<ul><li>|Spade</li></ul>')
		expect(deleteAcrossItems(list, 'backward')).toBe(true)
		expect(shown(list)).toEqual(['|Spade'])
	})

	test('deleting a selection over several items joins its ends', () => {
		const list = listWith('<ul><li>Spa|de</li><li>Rake</li><li>Ho|se</li><li>Pot</li></ul>')
		expect(selectsSeveralItems(list)).toBe(true)
		deleteAcrossItems(list, 'backward')
		expect(shown(list)).toEqual(['Spa|se', 'Pot'])
	})

	test('a selection that ends at the start of the next item leaves that item alone', () => {
		const list = listWith('<ul><li>|Spade</li><li>|Rake</li><li>Hose</li></ul>')
		expect(selectsSeveralItems(list)).toBe(false)
		expect(splitItem(list)).toBe(true)
		expect(shown(list)).toEqual(['|', 'Rake', 'Hose'])
	})

	test('with only the gap between two items selected, deleting joins them', () => {
		const list = listWith('<ul><li>Spade|\n</li><li>\n\t|Rake</li><li>Hose</li></ul>')
		expect(selectsSeveralItems(list)).toBe(true)
		expect(deleteAcrossItems(list, 'backward')).toBe(true)
		expect(shown(list)).toEqual(['Spade|Rake', 'Hose'])
	})

	test('deleting everything leaves one empty item to type in', () => {
		const list = listWith('<ul><li>Spade</li><li>Hose</li></ul>')
		const all = document.createRange()
		all.selectNodeContents(list)
		getSelection()!.removeAllRanges()
		getSelection()!.addRange(all)
		deleteAcrossItems(list, 'backward')
		expect(list.children).toHaveLength(1)
		expect(shown(list)).toEqual(['|'])
	})

	test('pasted lines become items without their bullets, a pasted phrase stays in the item', () => {
		const list = listWith('<ul><li>Spade| set</li></ul>')
		insertLines(list, 's\r\n- Rake\n\n2. Hose', null)
		expect(shown(list)).toEqual(['Spades', 'Rake', 'Hose| set'])

		const phrase = listWith('<ul><li>A <strong>new|</strong> spade</li></ul>')
		insertLines(phrase, ' - sharp', null)
		expect(getListItems(phrase)).toEqual(['A <strong>new - sharp</strong> spade'])
	})

	test('lines pasted at the start of an item leave its text in the item, with what belongs to it only', () => {
		const list = listWith('<ul><li id="hose" class="last" aria-label="The hose">|Hose</li></ul>')
		insertLines(list, 'Alpha\nBeta\nGamma ', null)
		expect(shown(list)).toEqual(['Alpha', 'Beta', 'Gamma|Hose'])
		expect([...list.children].map(item => [item.id, item.className, item.getAttribute('aria-label')])).toEqual([
			['', 'last', null],
			['', 'last', null],
			['hose', 'last', 'The hose'],
		])
	})

	test('an item moves up and down with its caret, and stops at the ends', () => {
		const list = listWith('<ul><li>Spade</li><li>Ra|ke</li><li>Hose</li></ul>')
		expect(moveItem(list, 'up')).toBe(true)
		expect(shown(list)).toEqual(['Ra|ke', 'Spade', 'Hose'])
		expect(moveItem(list, 'up')).toBe(false)
		moveItem(list, 'down')
		moveItem(list, 'down')
		expect(shown(list)).toEqual(['Spade', 'Hose', 'Ra|ke'])
	})

	describe('with a link in an item', () => {
		const link = (text: string) => `<a href="/a" id="x" data-cms-list-link="M">${text}</a>`
		const M = '<a data-cms-list-link="M">'
		const typed = (list: HTMLElement, text: string | null) => editLink(list, getSelection()!.getRangeAt(0), text)

		test('Enter at an end of the link starts a plain item, inside it both parts stay links and Backspace makes them one', () => {
			const end = listWith(`<ul><li>${link('Mill|')}</li></ul>`)
			splitItem(end)
			expect(shown(end)).toEqual([`${M}Mill</a>`, '|'])

			const start = listWith(`<ul><li>See ${link('|Mill')} now</li></ul>`)
			splitItem(start)
			expect(getListItems(start)).toEqual(['See', `${M}Mill</a> now`])

			const inside = listWith(`<ul><li>${link('Mi|ll')}: linen</li></ul>`)
			splitItem(inside)
			expect(getListItems(inside)).toEqual([`${M}Mi</a>`, '<a data-cms-list-link="+M">ll</a>: linen'])
			expect(inside.querySelectorAll('#x')).toHaveLength(1)
			deleteAcrossItems(inside, 'backward')
			expect(shown(inside)).toEqual([`${M}Mi|ll</a>: linen`])
			expect(inside.querySelectorAll('a')).toHaveLength(1)
		})

		test('its text can be typed over as a whole, and the link goes only with a deletion after its text', () => {
			const over = listWith(`<ul><li>${link('|<b>Mi</b>ll|')}: linen</li></ul>`)
			expect(typed(over, 'L')).toBe(true)
			expect(typed(over, 'oom')).toBe(true)
			expect(getListItems(over)[0]).toContain('Loom')
			expect(over.querySelector('a')!.textContent).toBe('Loom')

			const emptied = listWith(`<ul><li>${link('|Mill|')}</li><li>Hose</li></ul>`)
			expect(typed(emptied, null)).toBe(true)
			expect(getListItems(emptied)).toEqual(['', 'Hose'])
			expect(emptied.querySelectorAll('a')).toHaveLength(1)
			expect(typed(emptied, 'New')).toBe(true)
			expect(shown(emptied)).toEqual([`${M}New|</a>`, 'Hose'])

			// A browser moves the caret out of a link without a text.
			for (const markup of [`A |${link('')}`, `${link('')}|<br>`, `|${link('')}<br>`]) {
				const beside = listWith(`<ul><li>${markup}</li></ul>`)
				expect(typed(beside, 'New')).toBe(true)
				expect(beside.querySelector('a')!.textContent).toBe('New')
			}
			expect(typed(listWith(`<ul><li>|A ${link('')}</li></ul>`), 'New')).toBe(false)

			const gone = listWith(`<ul><li>A ${link('|Mill|')}</li></ul>`)
			typed(gone, null)
			expect(typed(gone, null)).toBe(true)
			expect(gone.querySelector('a')).toBeNull()
			expect(typed(gone, null)).toBe(false)
		})

		test('typing at its end goes on in it, except for a space after a link that ends a sentence', () => {
			const cases = [
				[`${link('Mill|')}: linen`, ' s', `${M}Mill s</a>: linen`],
				[link('Mill|'), ' s', `${M}Mill s</a>`],
				[`See ${link('Mill|')}`, 's', `See ${M}Mills</a>`],
				[`See ${link('Mill|')}`, ', s', `See ${M}Mill</a>, s`],
				[`See ${link('|Mill')}`, 'the ', `See ${M}the Mill</a>`],
				[`See ${link('Mi|ll|')} now`, 'x', `See ${M}Mix</a> now`],
			]
			for (const [markup, text, expected] of cases) {
				const list = listWith(`<ul><li>${markup}</li></ul>`)
				expect(typed(list, text!)).toBe(true)
				expect(getListItems(list)).toEqual([expected!])
			}
			expect(typed(listWith(`<ul><li>|See ${link('Mill')}</li></ul>`), 'x')).toBe(false)
			expect(typed(listWith(`<ul><li>${link('Mi|ll')}</li></ul>`), null)).toBe(false)
		})

		test('an icon in a link, or in other formatting, stays with its text when the item is split beside it', () => {
			const icon = '<i class="arrow"></i>'
			const cases = [
				[link(`More |${icon}`), [`${M}More ${icon}</a>`, '']],
				[`See ${link(`${icon}|Mill`)}`, ['See', `${M}${icon}Mill</a>`]],
				[`<strong>More|${icon}</strong> now`, [`<strong>More${icon}</strong>`, 'now']],
				[`See ${link(`<b>Mill|${icon}</b>`)}: linen`, [`See ${M}<b>Mill${icon}</b></a>`, ': linen']],
			] as const
			for (const [markup, items] of cases) {
				const list = listWith(`<ul><li>${markup}</li></ul>`)
				splitItem(list)
				expect(getListItems(list)).toEqual([...items])
			}
		})

		test('what is pasted where its text was deleted is its new text', () => {
			const list = listWith(`<ul><li>${link('|Mill|')}</li></ul>`)
			typed(list, null)
			insertLines(list, 'Loom', null)
			expect(shown(list)).toEqual([`${M}Loom|</a>`])
		})

		test('typing over it leaves no empty formatting in it', () => {
			const list = listWith(`<ul><li>${link('|Mi<b>l<i class="dot"></i></b><b>l</b>|')}</li></ul>`)
			typed(list, 'Loom')
			expect(getListItems(list)).toEqual([`${M}Loom<b><i class="dot"></i></b></a>`])
		})

		test('a phrase pasted over its text is its new text, and removing the link leaves the text', () => {
			const list = listWith(`<ul><li>${link('|Mill|')}: linen</li></ul>`)
			insertLines(list, 'Loom', null)
			expect(shown(list)).toEqual([`${M}Loom|</a>: linen`])
			removeLink(list.querySelector('a')!)
			expect(getListItems(list)).toEqual(['Loom: linen'])
		})
	})

	test('what is saved leaves out what rendering and editing added', () => {
		const list = listWith(
			'<ul><li>Spade\u00a0<br></li><li><strong data-astro-cid-x="" class="astro-abcd1234">Hose</strong>'
				+ ' <span class="font-bold" data-cms-styled="true" style="font-weight:700">reel</span></li></ul>',
		)
		expect(getListItems(list)).toEqual(['Spade', '<strong>Hose</strong> <span class="font-bold">reel</span>'])
	})
})

describe('a list in edit mode', () => {
	const config: CmsConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }
	const manifest = {
		entries: {
			'cms-0': {
				id: 'cms-0',
				tag: 'ul',
				text: 'Spade\nHose',
				isList: true,
				sourcePath: 'src/pages/index.astro',
				sourceLine: 1,
				sourceSnippet: '<ul><li>Spade</li><li>Hose</li></ul>',
			},
		},
		components: {},
		componentDefinitions: {},
	}
	const realFetch = globalThis.fetch
	let saved: SaveBatchRequest[] = []

	beforeEach(() => {
		saved = []
		sessionStorage.clear()
		clearHistory()
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes('.json')) return Response.json(manifest)
			if (init?.method === 'POST') {
				saved.push(JSON.parse(String(init.body)))
				return Response.json({ updated: 1 })
			}
			return new Response('Not found', { status: 404 })
		}) as typeof fetch
	})

	afterEach(() => {
		stopEditMode()
		signals.pendingChanges.value = new Map()
		globalThis.fetch = realFetch
	})

	function type(list: HTMLElement, inputType: string): boolean {
		const event = new Event('beforeinput', { bubbles: true, cancelable: true })
		Object.defineProperty(event, 'inputType', { value: inputType })
		return list.dispatchEvent(event)
	}

	test('an unsaved edit is dropped when the list has other items than it was made on', async () => {
		/** Load the page anew with this list and turn edit mode on: only the stored edit is left of what was there. */
		const load = async (items: string): Promise<HTMLElement> => {
			stopEditMode()
			signals.resetAllState()
			const list = listWith(`<ul data-cms-id="cms-0">${items}</ul>`)
			await startEditMode(config)
			return list
		}
		const edit = (list: HTMLElement) => {
			signals.setCurrentEditingId('cms-0')
			list.children[1]!.textContent = 'Rake'
			list.dispatchEvent(new Event('input', { bubbles: true }))
		}
		const items = '<li>Spade</li><li>Hose</li>'

		edit(await load(items))
		expect(getListItems(await load(items))).toEqual(['Spade', 'Rake'])
		expect(signals.getPendingChange('cms-0')).toMatchObject({ isDirty: true, originalText: 'Spade\nHose' })

		// The last two read the same as a whole: others are only the items, and the formatting of one the edit left alone.
		for (const other of ['<li>Spade</li><li>Hose</li><li>Pot</li>', '<li>Spade Hose</li>', '<li><strong>Spade</strong></li><li>Hose</li>']) {
			edit(await load(items))
			const list = await load(other)
			expect(list.innerHTML).toBe(other)
			expect(signals.getPendingChange('cms-0')!.isDirty).toBe(false)
			expect(signals.toasts.value.map(toast => toast.message)).toEqual([STRINGS.editor.unsavedEditDropped])
			expect(loadEditsFromStorage()).toEqual({})
		}
	})

	test('a keyboard event that cannot be cancelled is left to the browser', async () => {
		const list = listWith('<ul data-cms-id="cms-0"><li>Spade|</li><li>Hose</li></ul>')
		await startEditMode(config)
		const event = new Event('beforeinput', { bubbles: true, cancelable: false })
		Object.defineProperty(event, 'inputType', { value: 'insertParagraph' })
		list.dispatchEvent(event)
		expect(getListItems(list)).toEqual(['Spade', 'Hose'])
	})

	test('sends which item of the source each one is, a new one by the item it was made from, through undo and redo', async () => {
		const list = listWith(
			'<ul data-cms-id="cms-0"><li id="a" class="a" data-cms-list-item="0-x">Spade|</li><li data-cms-list-item="1-x">Hose</li></ul>',
		)
		await startEditMode(config)
		signals.setCurrentEditingId('cms-0')
		type(list, 'insertParagraph')
		list.children[1]!.textContent = 'Rake'
		list.dispatchEvent(new Event('input', { bubbles: true }))
		performUndo()
		expect(getListItemMarks(list)).toEqual(['0-x', '1-x'])
		performRedo()
		expect([...list.children].map(item => [item.id, item.className])).toEqual([['a', 'a'], ['', 'a'], ['', '']])

		await saveAllChanges(config)
		expect(saved[0]!.changes[0]).toMatchObject({ listItems: ['Spade', 'Rake', 'Hose'], listItemMarks: ['0-x', '+0-x', '1-x'] })
	})

	test('Enter in an item edited on its own says why it adds none, and says nothing outside of such a list', async () => {
		const entry = { ...manifest.entries['cms-0'], tag: 'li', text: 'Spade', isList: undefined }
		globalThis.fetch = (async () => Response.json({ ...manifest, entries: { 'cms-0': entry } })) as unknown as typeof fetch
		const enter = async (markup: string) => {
			stopEditMode()
			signals.resetAllState()
			_resetToastThrottles()
			document.body.innerHTML = markup
			await startEditMode(config)
			const el = document.querySelector<HTMLElement>('[data-cms-id]')!
			expect(el.contentEditable).toBe('true')
			expect(type(el, 'insertParagraph')).toBe(false)
			return signals.toasts.value.map(toast => toast.message)
		}
		for (const [reason, message] of Object.entries(STRINGS.editor.splitList)) {
			expect(await enter(`<ul data-cms-split-list="${reason}"><li data-cms-id="cms-0">Spade</li></ul>`)).toEqual([message])
		}
		expect(await enter('<ul data-cms-split-list="constructor"><li data-cms-id="cms-0">Spade</li></ul>')).toEqual([])
		expect(await enter('<ul data-cms-split-list="link"></ul><p data-cms-id="cms-0">Spade</p>')).toEqual([])
	})

	test('is one editable element whose items are saved together, and undo takes a new item back', async () => {
		const list = listWith('<ul data-cms-id="cms-0"><li>Spade|</li><li>Hose</li></ul>')
		await startEditMode(config)
		expect(list.contentEditable).toBe('true')
		signals.setCurrentEditingId('cms-0')

		expect(type(list, 'insertParagraph')).toBe(false)
		list.children[1]!.textContent = 'Rake'
		list.dispatchEvent(new Event('input', { bubbles: true }))
		expect(signals.getPendingChange('cms-0')).toMatchObject({ isDirty: true, newText: 'Spade\nRake\nHose' })

		performUndo()
		expect(getListItems(list)).toEqual(['Spade', 'Hose'])
		expect(signals.getPendingChange('cms-0')!.isDirty).toBe(false)
		performRedo()
		expect(getListItems(list)).toEqual(['Spade', 'Rake', 'Hose'])

		expect(await saveAllChanges(config)).toEqual({ success: true, updated: 1 })
		expect(saved[0]!.changes).toHaveLength(1)
		expect(saved[0]!.changes[0]).toMatchObject({
			originalValue: 'Spade\nHose',
			listItems: ['Spade', 'Rake', 'Hose'],
			originalListItems: ['Spade', 'Hose'],
		})
	})
})
