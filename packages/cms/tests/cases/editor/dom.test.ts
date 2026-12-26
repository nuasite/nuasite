import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
	cleanupHighlightSystem,
	clearElementOutline,
	disableAllInteractiveElements,
	enableAllInteractiveElements,
	findInnermostCmsElement,
	getAllCmsElements,
	getChildCmsElements,
	getCmsElementAtPosition,
	getCmsElementFromEvent,
	getEditableHtmlFromElement,
	getEditableTextFromElement,
	initHighlightSystem,
	logDebug,
	makeElementEditable,
	makeElementNonEditable,
	setElementOutline,
} from '../../../src/editor/dom'

beforeEach(() => {
	document.body.innerHTML = ''
	// Initialize highlight system for tests that need it
	initHighlightSystem()
})

afterEach(() => {
	// Clean up highlight system after each test
	cleanupHighlightSystem()
	// Left on, it swallows the clicks of the test files that run after this one, in whatever order they come.
	enableAllInteractiveElements()
})

test('getCmsElementFromEvent returns element with data-cms-id', () => {
	const element = document.createElement('div')
	element.setAttribute('data-cms-id', 'test-id')
	document.body.appendChild(element)

	const event = new MouseEvent('click', { bubbles: true })
	Object.defineProperty(event, 'target', { value: element, enumerable: true })

	const result = getCmsElementFromEvent(event)
	expect(result).toBe(element)
})

test('getCmsElementFromEvent returns null when no cms element', () => {
	const element = document.createElement('div')
	document.body.appendChild(element)

	const event = new MouseEvent('click', { bubbles: true })
	Object.defineProperty(event, 'target', { value: element, enumerable: true })

	const result = getCmsElementFromEvent(event)
	expect(result).toBeNull()
})

test('getCmsElementFromEvent finds closest cms element', () => {
	const parent = document.createElement('div')
	parent.setAttribute('data-cms-id', 'parent-id')

	const child = document.createElement('span')
	parent.appendChild(child)
	document.body.appendChild(parent)

	const event = new MouseEvent('click', { bubbles: true })
	Object.defineProperty(event, 'target', { value: child, enumerable: true })

	const result = getCmsElementFromEvent(event)
	expect(result).toBe(parent)
})

test('getEditableTextFromElement extracts text content', () => {
	const element = document.createElement('div')
	element.textContent = 'Hello World'

	const result = getEditableTextFromElement(element)
	expect(result).toBe('Hello World')
})

test('getEditableTextFromElement replaces nested cms elements with placeholders', () => {
	const element = document.createElement('div')
	element.innerHTML = 'Before <span data-cms-id="nested-id">Nested</span> After'

	const result = getEditableTextFromElement(element)
	expect(result).toBe('Before {{cms:nested-id}} After')
})

test('getEditableTextFromElement handles multiple nested cms elements', () => {
	const element = document.createElement('div')
	element.innerHTML = 'Start <span data-cms-id="id-1">First</span> Middle <span data-cms-id="id-2">Second</span> End'

	const result = getEditableTextFromElement(element)
	expect(result).toBe('Start {{cms:id-1}} Middle {{cms:id-2}} End')
})

// TODO: Implement deeply nested cms elements
// test('getEditableTextFromElement handles deeply nested cms elements', () => {
// 	const element = document.createElement('div')
// 	const wrapper = document.createElement('div')
// 	const nested = document.createElement('span')
// 	nested.setAttribute('data-cms-id', 'nested-id')
// 	nested.textContent = 'Nested'
// 	wrapper.appendChild(nested)
// 	element.appendChild(document.createTextNode('Before '))
// 	element.appendChild(wrapper)
// 	element.appendChild(document.createTextNode(' After'))

// 	const result = getEditableTextFromElement(element)
// 	expect(result).toBe('Before {{cms:nested-id}} After')
// })

// test('getEditableTextFromElement preserves text siblings in intermediate container', () => {
// 	const element = document.createElement('div')
// 	element.setAttribute('data-cms-id', 'parent-id')
// 	element.innerHTML = '<span>before <strong data-cms-id="cms-1">inner</strong> after</span>'

// 	const result = getEditableTextFromElement(element)
// 	expect(result).toBe('before {{cms:cms-1}} after')
// })

// test('getEditableTextFromElement handles complex nested structure with multiple levels', () => {
// 	const element = document.createElement('div')
// 	element.setAttribute('data-cms-id', 'parent-id')
// 	element.innerHTML = 'Start <div>level1 <span>level2 <strong data-cms-id="cms-1">cms</strong> text</span> more</div> End'

// 	const result = getEditableTextFromElement(element)
// 	expect(result).toBe('Start level1 level2 {{cms:cms-1}} text more End')
// })

test('getEditableHtmlFromElement strips editor attributes from styled spans', () => {
	const element = document.createElement('h3')
	element.innerHTML = 'od 150 <span data-cms-styled="true" class="bg-green-200" style="background-color: rgb(187, 247, 208);">000</span> Kč'

	const result = getEditableHtmlFromElement(element)
	expect(result).toBe('od 150 <span class="bg-green-200">000</span> Kč')
})

test('getEditableHtmlFromElement strips hover preview attributes from styled spans', () => {
	const element = document.createElement('div')
	element.innerHTML = '<span data-cms-styled="true" class="hover:bg-red-500" data-cms-hover-bg="" style="--cms-hover-bg: #ef4444;">text</span>'

	const result = getEditableHtmlFromElement(element)
	expect(result).toBe('<span class="hover:bg-red-500">text</span>')
})

test('getEditableHtmlFromElement strips data-cms-hover-text from styled spans', () => {
	const element = document.createElement('div')
	element.innerHTML = '<span data-cms-styled="true" class="hover:text-blue-500" data-cms-hover-text="" style="--cms-hover-text: #3b82f6;">text</span>'

	const result = getEditableHtmlFromElement(element)
	expect(result).toBe('<span class="hover:text-blue-500">text</span>')
})

test('getEditableHtmlFromElement preserves non-styled span attributes', () => {
	const element = document.createElement('div')
	element.innerHTML = 'before <span data-cms-styled="true" class="font-bold text-red-500" style="font-weight: 700; color: red;">styled</span> after'

	const result = getEditableHtmlFromElement(element)
	expect(result).toBe('before <span class="font-bold text-red-500">styled</span> after')
})

test('getEditableHtmlFromElement does not strip styles from non-styled elements', () => {
	const element = document.createElement('div')
	element.innerHTML = '<span style="color: red;">not a cms span</span>'

	const result = getEditableHtmlFromElement(element)
	expect(result).toBe('<span style="color: red;">not a cms span</span>')
})

test('getEditableHtmlFromElement removes contenteditable attributes', () => {
	const element = document.createElement('div')
	element.innerHTML = '<span contenteditable="true">editable</span>'

	const result = getEditableHtmlFromElement(element)
	expect(result).toBe('<span>editable</span>')
})

test('getChildCmsElements returns array of child cms elements', () => {
	const element = document.createElement('div')
	element.innerHTML = `
    <span data-cms-id="child-1">Child 1</span>
    <span data-cms-id="child-2">Child 2</span>
  `

	const result = getChildCmsElements(element)
	expect(result.length).toBe(2)
	expect(result[0]?.id).toBe('child-1')
	expect(result[1]?.id).toBe('child-2')
	expect(result[0]?.placeholder).toBe('__CMS_CHILD_child-1__')
	expect(result[1]?.placeholder).toBe('__CMS_CHILD_child-2__')
})

test('getChildCmsElements returns empty array when no children', () => {
	const element = document.createElement('div')
	element.textContent = 'No children'

	const result = getChildCmsElements(element)
	expect(result.length).toBe(0)
})

test('findInnermostCmsElement returns innermost editable cms element', () => {
	const outer = document.createElement('div')
	outer.setAttribute('data-cms-id', 'outer')
	outer.contentEditable = 'true'

	const inner = document.createElement('span')
	inner.setAttribute('data-cms-id', 'inner')
	inner.contentEditable = 'true'

	outer.appendChild(inner)
	document.body.appendChild(outer)

	const result = findInnermostCmsElement(inner)
	expect(result).toBe(inner)
})

test('findInnermostCmsElement returns null for non-editable element', () => {
	const element = document.createElement('div')
	element.setAttribute('data-cms-id', 'test-id')
	element.contentEditable = 'false'
	document.body.appendChild(element)

	const result = findInnermostCmsElement(element)
	expect(result).toBeNull()
})

test('getAllCmsElements returns all elements with data-cms-id', () => {
	document.body.innerHTML = `
    <div data-cms-id="id-1">One</div>
    <div data-cms-id="id-2">Two</div>
    <div>No ID</div>
    <div data-cms-id="id-3">Three</div>
  `

	const result = getAllCmsElements()
	expect(result.length).toBe(3)
})

test('makeElementEditable sets contentEditable to true', () => {
	const element = document.createElement('div')
	makeElementEditable(element)
	expect(element.contentEditable).toBe('true')
})

test('makeElementNonEditable sets contentEditable to false', () => {
	const element = document.createElement('div')
	element.contentEditable = 'true'
	makeElementNonEditable(element)
	expect(element.contentEditable).toBe('false')
})

test('setElementOutline creates shadow DOM highlight overlay', () => {
	const element = document.createElement('div')
	document.body.appendChild(element)

	setElementOutline(element, '#ff0000', 'solid')

	// Check that highlight container exists
	const container = document.getElementById('cms-highlight-container')
	expect(container).not.toBeNull()

	// Check that overlay was created
	const overlay = container?.querySelector('cms-highlight-overlay')
	expect(overlay).not.toBeNull()
})

test('setElementOutline defaults to solid style', () => {
	const element = document.createElement('div')
	document.body.appendChild(element)

	setElementOutline(element, '#00ff00')

	const container = document.getElementById('cms-highlight-container')
	const overlay = container?.querySelector('cms-highlight-overlay')
	expect(overlay).not.toBeNull()
})

test('clearElementOutline removes shadow DOM highlight overlay', () => {
	const element = document.createElement('div')
	document.body.appendChild(element)

	setElementOutline(element, '#ff0000', 'solid')

	const container = document.getElementById('cms-highlight-container')
	let overlay = container?.querySelector('cms-highlight-overlay')
	expect(overlay).not.toBeNull()

	clearElementOutline(element)

	overlay = container?.querySelector('cms-highlight-overlay')
	expect(overlay).toBeNull()
})

test('logDebug logs when debug is true', () => {
	const consoleSpy = console.debug
	const logs: any[] = []
	console.debug = (...args: any[]) => logs.push(args)

	logDebug(true, 'test', 'message')
	expect(logs.length).toBe(1)
	expect(logs[0][0]).toBe('[CMS]')
	expect(logs[0][1]).toBe('test')
	expect(logs[0][2]).toBe('message')

	console.debug = consoleSpy
})

test('logDebug does not log when debug is false', () => {
	const consoleSpy = console.debug
	const logs: any[] = []
	console.debug = (...args: any[]) => logs.push(args)

	logDebug(false, 'test', 'message')
	expect(logs.length).toBe(0)

	console.debug = consoleSpy
})

test('disableAllInteractiveElements adds data-cms-disabled attribute to all links', () => {
	document.body.innerHTML = `
    <a href="/page1">Link 1</a>
    <a href="/page2">Link 2</a>
    <div>
      <a href="/page3">Link 3</a>
    </div>
  `

	disableAllInteractiveElements()

	const links = document.querySelectorAll('a')
	expect(links.length).toBe(3)
	links.forEach(link => {
		expect(link.hasAttribute('data-cms-disabled')).toBe(true)
	})
})

test('disableAllInteractiveElements prevents link navigation on click', () => {
	document.body.innerHTML = `<a href="/test-page">Test Link</a>`

	const link = document.querySelector('a')!
	disableAllInteractiveElements()

	let defaultPrevented = false
	const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
	Object.defineProperty(clickEvent, 'preventDefault', {
		value: () => {
			defaultPrevented = true
		},
	})

	link.dispatchEvent(clickEvent)
	expect(defaultPrevented).toBe(true)
})

test('enableAllInteractiveElements removes data-cms-disabled attribute', () => {
	document.body.innerHTML = `
    <a href="/page1" data-cms-disabled="true">Link 1</a>
    <a href="/page2" data-cms-disabled="true">Link 2</a>
  `

	enableAllInteractiveElements()

	const links = document.querySelectorAll('a')
	links.forEach(link => {
		expect(link.hasAttribute('data-cms-disabled')).toBe(false)
	})
})

test('enableAllInteractiveElements allows link navigation after being disabled', () => {
	document.body.innerHTML = `<a href="/test-page">Test Link</a>`

	const link = document.querySelector('a')!

	// First disable
	disableAllInteractiveElements()

	// Then enable
	enableAllInteractiveElements()

	// Click should not be prevented after enabling
	const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true })
	const originalPreventDefault = clickEvent.preventDefault
	clickEvent.preventDefault = function() {
		originalPreventDefault.call(this)
	}

	link.dispatchEvent(clickEvent)

	// Since we enabled links, the event should not be prevented by our handler
	// (it might be prevented by other reasons, but not by data-cms-disabled check)
	expect(link.hasAttribute('data-cms-disabled')).toBe(false)
})

test('disableAllInteractiveElements works with dynamically added links', () => {
	document.body.innerHTML = `<a href="/page1">Link 1</a>`

	disableAllInteractiveElements()

	// Add a new link after disabling
	const newLink = document.createElement('a')
	newLink.href = '/page2'
	newLink.textContent = 'Link 2'
	document.body.appendChild(newLink)

	// Call disableAllInteractiveElements again to catch new links
	disableAllInteractiveElements()

	const links = document.querySelectorAll('a')
	expect(links.length).toBe(2)
	links.forEach(link => {
		expect(link.hasAttribute('data-cms-disabled')).toBe(true)
	})
})

test('enableAllInteractiveElements only affects disabled links', () => {
	document.body.innerHTML = `
    <a href="/page1" data-cms-disabled="true">Disabled Link</a>
    <a href="/page2">Normal Link</a>
  `

	enableAllInteractiveElements()

	const disabledLink = document.querySelector('a[href="/page1"]')!
	const normalLink = document.querySelector('a[href="/page2"]')!

	expect(disabledLink.hasAttribute('data-cms-disabled')).toBe(false)
	expect(normalLink.hasAttribute('data-cms-disabled')).toBe(false)
})

test('disableAllInteractiveElements and enableAllInteractiveElements can be called multiple times', () => {
	document.body.innerHTML = `<a href="/test">Test Link</a>`

	const link = document.querySelector('a')!

	disableAllInteractiveElements()
	expect(link.hasAttribute('data-cms-disabled')).toBe(true)

	enableAllInteractiveElements()
	expect(link.hasAttribute('data-cms-disabled')).toBe(false)

	disableAllInteractiveElements()
	expect(link.hasAttribute('data-cms-disabled')).toBe(true)

	enableAllInteractiveElements()
	expect(link.hasAttribute('data-cms-disabled')).toBe(false)
})

/** Click `el` the way a user does and say whether the page would have followed it. */
function click(el: Element): { prevented: boolean } {
	const event = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true })
	el.dispatchEvent(event)
	return { prevented: event.defaultPrevented }
}

test('a link added after edit mode started does not navigate', () => {
	document.body.innerHTML = `<nav></nav>`
	disableAllInteractiveElements()
	try {
		// A menu an island or a script renders once the page is up.
		const nav = document.querySelector('nav')!
		nav.innerHTML = `<a href="/about"><span>About</span></a>`
		let siteHandlerRan = false
		nav.querySelector('a')!.addEventListener('click', () => {
			siteHandlerRan = true
		})

		expect(click(nav.querySelector('span')!).prevented).toBe(true)
		expect(siteHandlerRan).toBe(false)
	} finally {
		enableAllInteractiveElements()
	}
})

test('a button added after edit mode started does nothing', () => {
	document.body.innerHTML = ''
	disableAllInteractiveElements()
	try {
		document.body.innerHTML = `<button type="button" class="link-style">More</button>`
		let siteHandlerRan = false
		document.querySelector('button')!.addEventListener('click', () => {
			siteHandlerRan = true
		})

		click(document.querySelector('button')!)
		expect(siteHandlerRan).toBe(false)
	} finally {
		enableAllInteractiveElements()
	}
})

test('a form added after edit mode started is not submitted', () => {
	document.body.innerHTML = ''
	disableAllInteractiveElements()
	try {
		document.body.innerHTML = `<form action="/subscribe"><input name="email"></form>`
		const form = document.querySelector('form')!
		const submit = new Event('submit', { bubbles: true, cancelable: true })
		form.dispatchEvent(submit)
		expect(submit.defaultPrevented).toBe(true)
	} finally {
		enableAllInteractiveElements()
	}
})

test('an element the editor handles inside a link still gets the click, and the link does not navigate', () => {
	document.body.innerHTML = `
    <a href="/blog/post" class="card">
      <img src="/cover.jpg" alt="Cover">
      <h3>Post title</h3>
    </a>
  `
	const img = document.querySelector('img')!
	// The way the editor wires an image: it opens the media library and stops the click there.
	img.setAttribute('data-cms-click', 'true')
	let editorHandlerRan = false
	img.addEventListener('click', e => {
		e.preventDefault()
		e.stopPropagation()
		editorHandlerRan = true
	})
	let siteHandlerRan = false
	document.querySelector('a')!.addEventListener('click', () => {
		siteHandlerRan = true
	})

	disableAllInteractiveElements()
	try {
		expect(click(img).prevented).toBe(true)
		expect(editorHandlerRan).toBe(true)
		expect(siteHandlerRan).toBe(false)

		// Text in the same card: no navigation, and the site's handler stays out.
		expect(click(document.querySelector('h3')!).prevented).toBe(true)
		expect(siteHandlerRan).toBe(false)
	} finally {
		enableAllInteractiveElements()
	}
})

test('a link the editor handles itself gets its click and does not navigate', () => {
	document.body.innerHTML = `<p>By <a href="/authors/jane" data-cms-click="true">Jane</a></p>`
	const link = document.querySelector('a')!
	let editorHandlerRan = false
	link.addEventListener('click', e => {
		e.preventDefault()
		e.stopPropagation()
		editorHandlerRan = true
	})

	disableAllInteractiveElements()
	try {
		expect(click(link).prevented).toBe(true)
		expect(editorHandlerRan).toBe(true)
	} finally {
		enableAllInteractiveElements()
	}
})

test('links work again once edit mode ends, also those added during it', () => {
	document.body.innerHTML = `<a href="/one">One</a>`
	disableAllInteractiveElements()
	const late = document.createElement('a')
	late.href = '/two'
	late.textContent = 'Two'
	document.body.appendChild(late)
	click(late)
	enableAllInteractiveElements()

	let siteHandlerRan = false
	late.addEventListener('click', () => {
		siteHandlerRan = true
	})
	expect(click(document.querySelector('a[href="/one"]')!).prevented).toBe(false)
	expect(click(late).prevented).toBe(false)
	expect(siteHandlerRan).toBe(true)
	expect(late.hasAttribute('data-cms-disabled')).toBe(false)
})

test('an editor element around a link does not let the click through to the link', () => {
	// A markdown body or a reference takes its click in the capture phase; the guard does not wait for it.
	document.body.innerHTML = `<div data-cms-click="true"><a href="/elsewhere">elsewhere</a></div>`
	const link = document.querySelector('a')!
	let siteHandlerRan = false
	link.addEventListener('click', () => {
		siteHandlerRan = true
	})
	disableAllInteractiveElements()
	try {
		expect(click(link).prevented).toBe(true)
		expect(siteHandlerRan).toBe(false)
	} finally {
		enableAllInteractiveElements()
	}
})

test('a link in an open shadow root does not navigate', () => {
	document.body.innerHTML = `<site-menu></site-menu>`
	const root = document.querySelector('site-menu')!.attachShadow({ mode: 'open' })
	root.innerHTML = `<a href="/pricing"><span>Pricing</span></a>`
	let siteHandlerRan = false
	root.querySelector('a')!.addEventListener('click', () => {
		siteHandlerRan = true
	})
	disableAllInteractiveElements()
	try {
		expect(click(root.querySelector('span')!).prevented).toBe(true)
		expect(siteHandlerRan).toBe(false)
	} finally {
		enableAllInteractiveElements()
	}
	expect(root.querySelector('a')!.hasAttribute('data-cms-disabled')).toBe(false)
})

test('the editor UI in its shadow root keeps its buttons', () => {
	document.body.innerHTML = `<div id="cms-app-host"></div>`
	const root = document.getElementById('cms-app-host')!.attachShadow({ mode: 'open' })
	root.innerHTML = `<button type="button">Save</button>`
	let ran = false
	root.querySelector('button')!.addEventListener('click', () => {
		ran = true
	})
	disableAllInteractiveElements()
	try {
		expect(click(root.querySelector('button')!).prevented).toBe(false)
		expect(ran).toBe(true)
	} finally {
		enableAllInteractiveElements()
	}
})

test('the editor UI keeps its own buttons', () => {
	document.body.innerHTML = ''
	disableAllInteractiveElements()
	try {
		document.body.innerHTML = `<div data-cms-ui><button type="button">Save</button></div>`
		let ran = false
		document.querySelector('button')!.addEventListener('click', () => {
			ran = true
		})
		click(document.querySelector('button')!)
		expect(ran).toBe(true)
	} finally {
		enableAllInteractiveElements()
	}
})

test('disableAllInteractiveElements handles links without href', () => {
	document.body.innerHTML = `
    <a href="/page1">Link with href</a>
    <a>Link without href</a>
  `

	disableAllInteractiveElements()

	const links = document.querySelectorAll('a')
	expect(links.length).toBe(2)
	links.forEach(link => {
		expect(link.hasAttribute('data-cms-disabled')).toBe(true)
	})
})

// Highlight system tests
test('initHighlightSystem creates highlight container', () => {
	cleanupHighlightSystem() // Clean first
	initHighlightSystem()

	const container = document.getElementById('cms-highlight-container')
	expect(container).not.toBeNull()
	expect(container?.style.position).toBe('absolute')
})

test('cleanupHighlightSystem removes highlight container', () => {
	initHighlightSystem()

	let container = document.getElementById('cms-highlight-container')
	expect(container).not.toBeNull()

	cleanupHighlightSystem()

	container = document.getElementById('cms-highlight-container')
	expect(container).toBeNull()
})

test('multiple setElementOutline calls on same element reuses overlay', () => {
	const element = document.createElement('div')
	document.body.appendChild(element)

	setElementOutline(element, '#ff0000', 'solid')
	setElementOutline(element, '#00ff00', 'dashed')

	const container = document.getElementById('cms-highlight-container')
	const overlays = container?.querySelectorAll('cms-highlight-overlay')

	// Should only have one overlay for the same element
	expect(overlays?.length).toBe(1)
})

test('setElementOutline creates separate overlays for different elements', () => {
	const element1 = document.createElement('div')
	const element2 = document.createElement('div')
	document.body.appendChild(element1)
	document.body.appendChild(element2)

	setElementOutline(element1, '#ff0000', 'solid')
	setElementOutline(element2, '#00ff00', 'dashed')

	const container = document.getElementById('cms-highlight-container')
	const overlays = container?.querySelectorAll('cms-highlight-overlay')

	expect(overlays?.length).toBe(2)
})

// happy-dom doesn't implement layout, so `elementsFromPoint` returns an empty list. Stub
// it for the scope of these tests to return whatever we set as the "hit stack".
function withMockedElementsFromPoint<T>(stack: Element[], fn: () => T): T {
	const original = document.elementsFromPoint
	document.elementsFromPoint = (() => stack) as typeof document.elementsFromPoint
	try {
		return fn()
	} finally {
		document.elementsFromPoint = original
	}
}

test('getCmsElementAtPosition skips elements with data-cms-locked', () => {
	const locked = document.createElement('p')
	locked.setAttribute('data-cms-id', 'locked-id')
	locked.setAttribute('data-cms-locked', 'true')
	document.body.appendChild(locked)

	const editable = document.createElement('p')
	editable.setAttribute('data-cms-id', 'editable-id')
	editable.contentEditable = 'true'
	document.body.appendChild(editable)

	const entries = { 'locked-id': {}, 'editable-id': {} }

	// Locked element is the deepest hit; function should fall through to the editable one
	const hit = withMockedElementsFromPoint(
		[locked, editable, document.body],
		() => getCmsElementAtPosition(0, 0, entries),
	)

	expect(hit).toBe(editable)
})

test('getCmsElementAtPosition returns null when the only candidate is locked', () => {
	const locked = document.createElement('p')
	locked.setAttribute('data-cms-id', 'locked-id')
	locked.setAttribute('data-cms-locked', 'true')
	document.body.appendChild(locked)

	const entries = { 'locked-id': {} }

	const hit = withMockedElementsFromPoint(
		[locked, document.body],
		() => getCmsElementAtPosition(0, 0, entries),
	)

	expect(hit).toBeNull()
})
