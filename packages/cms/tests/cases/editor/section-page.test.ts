import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
	arrange,
	copyOf,
	findList,
	isSameRender,
	liveSections,
	matchShown,
	type PageChange,
	type PageRender,
	ReloadNeeded,
	sectionsOf,
	shapeOf,
	showRender,
	showsOperations,
} from '../../../src/editor/section-page'

// The live page after an operation: what the server renders otherwise is put in, everything else stays.

const LIST = 'home/home#sections'

/** A section with one text: `[type, text, more HTML]`. */
type Section = [type: string, text: string, more?: string]

/** A page as the server sends it: its CMS elements are numbered from the top. */
function render(sections: Section[], { around = 'Menu', head = '' } = {}): PageRender {
	const html = sections.map(([type, text, more = ''], index) =>
		`<div data-nua-item="${LIST}.${index}" data-nua-section="${type}">`
		+ `<p data-cms-id="cms-${index + 1}" data-nua-field="${LIST}.${index}.title">${text}</p>${more}</div>`
	).join('')
	const doc = new DOMParser().parseFromString(
		`<html><head><title>Home</title>${head}</head><body><p data-cms-id="cms-0">${around}</p>`
			+ `<main data-nua-sections data-nua-list="${LIST}">${html}</main></body></html>`,
		'text/html',
	)
	return { body: doc.body, head: doc.head, title: doc.title, revision: null }
}

/** Load the page anew. */
function load(first: PageRender) {
	document.body.innerHTML = first.body.innerHTML
	return matchShown(first, liveSections())!
}

const list = () => findList(LIST)!
const live = () => sectionsOf(list())
const texts = () => live().map(section => section.querySelector('p')!.textContent)
const marks = () => live().map(section => ['data-cms-id', 'data-nua-field'].map(name => section.querySelector('p')!.getAttribute(name)))

async function show(shown: ReturnType<typeof load>, next: PageRender): Promise<PageChange> {
	let change: PageChange | undefined
	expect(await showRender(shown, next, () => true, done => void (change = done))).toBe(true)
	return change!
}

// Its scripts are only put in the page here, not loaded.
const settings = Reflect.get(window, 'happyDOM').settings
const handled = settings.handleDisabledFileLoadingAsSuccess

beforeEach(() => {
	settings.handleDisabledFileLoadingAsSuccess = true
})

afterEach(() => {
	settings.handleDisabledFileLoadingAsSuccess = handled
	document.body.innerHTML = ''
	document.head.innerHTML = ''
})

describe('an operation on the live page', () => {
	test('orders the sections and points what they mark at their new places', () => {
		load(render([['hero', 'A'], ['cards', 'B'], ['hero', 'C']]))
		const [a, b, c] = live()
		arrange(list(), [b!, c!, a!])
		expect(live()).toEqual([b!, c!, a!])
		expect(shapeOf(list())).toBe('cards hero hero')
		expect(marks().map(([, field]) => field)).toEqual([0, 1, 2].map(at => `${LIST}.${at}.title`))
		expect(a!.getAttribute('data-nua-item')).toBe(`${LIST}.2`)
	})

	test('does not mix up places of which one is the start of another', () => {
		load(render(Array.from({ length: 12 }, (_, index): Section => ['hero', `${index}`])))
		const sections = live()
		arrange(list(), [...sections.slice(1), sections[0]!])
		expect(marks().map(([, field]) => field)).toEqual(sections.map((_, at) => `${LIST}.${at}.title`))
	})

	test('a copy is not taken for the element it was made of', () => {
		load(render([['hero', 'A']]))
		live()[0]!.querySelector('p')!.setAttribute('contenteditable', 'true')
		const copy = copyOf(live()[0]!)
		expect(copy.outerHTML).not.toContain('data-cms-id')
		expect(copy.outerHTML).not.toContain('contenteditable')
	})
})

describe('a new render of the page', () => {
	test('replaces the section that differs, and leaves the others with their state and new numbers', async () => {
		const shown = load(render([['hero', 'A'], ['cards', 'B'], ['hero', 'C']]))
		const [a, b, c] = live()
		a!.querySelector('p')!.textContent = 'Being typed'
		const { ids, replaced } = await show(shown, render([['cards', 'B, changed'], ['hero', 'C'], ['hero', 'A']]))
		expect(live().slice(1)).toEqual([c!, a!])
		expect(live()[0]).not.toBe(b!)
		expect(texts()).toEqual(['B, changed', 'C', 'Being typed'])
		expect(marks()).toEqual([1, 2, 3].map(id => [`cms-${id}`, `${LIST}.${id - 1}.title`]))
		expect([...ids]).toEqual([['cms-0', 'cms-0'], ['cms-3', 'cms-2'], ['cms-1', 'cms-3']])
		expect([...replaced.values()].every(element => element.isConnected)).toBe(true)
	})

	test('is compared with the render before it, so what the page or the editor changed is no difference', async () => {
		const shown = load(render([['hero', 'A']]))
		const [a] = live()
		a!.classList.add('is-visible')
		a!.querySelector('p')!.setAttribute('contenteditable', 'true')
		const change = await show(shown, render([['hero', 'A'], ['cards', 'B']]))
		expect(live()[0]).toBe(a!)
		expect(a!.className).toBe('is-visible')
		// And the next one with this one.
		await show(change.shown, render([['cards', 'B'], ['hero', 'A']]))
		expect(live()[1]).toBe(a!)
	})

	test('hides and shows a section without replacing it', async () => {
		const shown = load(render([['hero', 'A']]))
		const [a] = live()
		const next = render([['hero', 'A']])
		sectionsOf(next.body.querySelector('main')!)[0]!.setAttribute('data-nua-section-hidden', 'true')
		await show(shown, next)
		expect(live()).toEqual([a!])
		expect(a!.hasAttribute('hidden')).toBe(true)
	})

	test('is not put in once it is not wanted any more', async () => {
		const shown = load(render([['hero', 'A']]))
		expect(await showRender(shown, render([['hero', 'B']]), () => false, () => {})).toBe(false)
		expect(texts()).toEqual(['A'])
	})

	test('needs a reload when the page changed around the sections, and then leaves the page alone', async () => {
		const shown = load(render([['hero', 'A']]))
		const next = render([['hero', 'B']], { around: 'Another menu' })
		await expect(showRender(shown, next, () => true, () => {})).rejects.toBeInstanceOf(ReloadNeeded)
		expect(texts()).toEqual(['A'])
	})

	test('loads the styles a new section needs and takes out those no section has', async () => {
		document.head.innerHTML = '<style>.hero{}</style>'
		const shown = load(render([['hero', 'A']], { head: '<style>.hero{}</style>' }))
		await show(shown, render([['cards', 'B']], { head: '<style>.cards{}</style>' }))
		expect([...document.head.querySelectorAll('style')].map(style => style.textContent)).toEqual(['.cards{}'])
	})

	test('needs a reload when a changed section has a script that ran already: it would miss the new element', async () => {
		const script = '<script type="module" src="/slider.js"></script>'
		const shown = load(render([['slider', 'A', script], ['hero', 'B']]))
		const next = render([['slider', 'A, changed', script], ['hero', 'B']])
		await expect(showRender(shown, next, () => true, () => {})).rejects.toBeInstanceOf(ReloadNeeded)
		// Other sections go on without one.
		await show(shown, render([['slider', 'A', script], ['hero', 'B, changed']]))
		expect(texts()).toEqual(['A', 'B, changed'])
	})

	test('does not need one when the section sets itself up as an element of its own', async () => {
		if (!customElements.get('test-slider')) customElements.define('test-slider', class extends HTMLElement {})
		const more = '<test-slider></test-slider><script type="module" src="/slider.js"></script>'
		const shown = load(render([['slider', 'A', more]]))
		await show(shown, render([['slider', 'A, changed', more]]))
		expect(texts()).toEqual(['A, changed'])
	})

	test('a script new to the page is no change around the sections, wherever the renderer puts it', async () => {
		const shown = load(render([['hero', 'A']]))
		const next = render([['hero', 'A'], ['slider', 'B']])
		const script = next.body.ownerDocument.createElement('script')
		script.type = 'module'
		script.src = '/slider.js'
		next.body.prepend(script)
		await show(shown, next)
		expect(texts()).toEqual(['A', 'B'])
		expect(document.body.querySelectorAll('script[src="/slider.js"]')).toHaveLength(1)
	})
})

describe('telling renders apart', () => {
	test('numbers alone are no difference, a text is', () => {
		expect(isSameRender(render([['hero', 'A']]), render([['hero', 'A']]))).toBe(true)
		expect(isSameRender(render([['hero', 'A']]), render([['hero', 'B']]))).toBe(false)
	})

	test('a render from before the last operation does not show it', () => {
		const before = render([['hero', 'A'], ['hero', 'B']])
		const shown = load(before)
		const [a, b] = live()
		arrange(list(), [b!, a!])
		// The types are in the same order: only the content says which is which.
		expect(showsOperations(shown, before, new WeakSet())).toBe(false)
		expect(showsOperations(shown, render([['hero', 'B'], ['hero', 'A']]), new WeakSet())).toBe(true)
		// What a written section looks like is known by the server only.
		expect(showsOperations(shown, render([['hero', 'B, changed'], ['hero', 'A']]), new WeakSet())).toBe(false)
		expect(showsOperations(shown, render([['hero', 'B, changed'], ['hero', 'A']]), new WeakSet([b!]))).toBe(true)
	})

	test('a render of another page than the live one is not taken for it', () => {
		load(render([['hero', 'A']]))
		expect(matchShown(render([['cards', 'A']]), liveSections())).toBeNull()
	})
})
