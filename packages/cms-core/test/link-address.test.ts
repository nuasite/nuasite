import { addressesInMarkup, isAddressName, isAllowedAddress, refusalOfAddresses } from '@nuasite/cms-types'
import { describe, expect, test } from 'bun:test'

test('an address is refused only when it is new, however it is spelled', () => {
	expect(refusalOfAddresses(['/page', 'data:a?b&c'], () => ['data:a?b&amp;c'])).toBeNull()
	expect(refusalOfAddresses(['/page', 'data:b'], () => ['data:a'])).toStartWith(`This address can't be used: "data:b". Use`)
	expect(refusalOfAddresses(['/page'], () => [])).toBeNull()
})

test('a refusal names the address, shortened, and its field', () => {
	const refusal = refusalOfAddresses([{ address: `data:image/png;base64,${'A'.repeat(5000)}`, field: 'menu > target' }], () => [])
	expect(refusal).toContain('"data:image/png;base64,AAAA')
	expect(refusal).toContain('..." in the field "menu > target". Use')
	expect(refusal!.length).toBeLessThan(300)
})

test('a name says that a field holds an address', () => {
	const addresses = ['href', 'url', 'links', 'buttonUrl', 'buttonURL', 'page_link', 'image-src', 'ctaHref']
	const others = ['title', 'linkLabel', 'blink', 'curl', 'hyperlinked', 'action']
	expect([...addresses, ...others].filter(isAddressName)).toEqual(addresses)
})

describe('the addresses in markup', () => {
	test.each([
		['<a href="/a">x</a> <img src=/b.png/> <use xlink:href=\'#c\'/>', ['/a', '/b.png/', '#c']],
		['<a title="<a href=/no>" data-href="/no" href="/a">', ['/a']],
		['<a title=a"b href=/a>', ['/a']],
		['<a/href="/a"/>', ['/a']],
		['<a class={x > 1 ? "b" : "c"} href={"/a"}>', ['/a']],
		['<a class={" href=/a title="}>', ['/a']],
		['const html = "<a href=\\"/a\\">x</a>"', ['/a']],
		['<Button buttonUrl="/a" label="Note:x" /> <div url="/no">', ['/a']],
		['a < b && href = "/no"', []],
	])('of %s', (markup, addresses) => {
		expect(addressesInMarkup(markup)).toEqual(addresses)
	})
})

describe('the address of a link', () => {
	test.each([
		'https://example.com/a?x=1&y=2#z',
		'HTTP://EXAMPLE.COM',
		'//example.com/a',
		'mailto:garden@example.com?subject=Peas: 3',
		'tel:+420123456789',
		'/page',
		'page.html',
		'../page',
		'#anchor',
		'#a:b',
		'?q=javascript:x',
		'/a:b',
		'a&b/c',
		' https://example.com',
		'',
	])('can be %j', address => {
		expect(isAllowedAddress(address)).toBe(true)
	})

	test.each([
		'javascript:alert(1)',
		'JavaScript:alert(1)//https://example.com',
		'  javascript:alert(1)',
		'\u0001\u001fjavascript:alert(1)',
		'java\tscr\nipt\r:alert(1)',
		'javascript&colon;alert(1)',
		'javascript&#58;alert(1)',
		'javascript&#x3A;alert(1)',
		'&#106;avascript:alert(1)',
		'&#0000106avascript:alert(1)',
		'java&Tab;script&NewLine;:alert(1)',
		'javascript\\x3aalert(1)',
		'\\u006aavascript:alert(1)',
		'data:text/html,<b>x</b>',
		'vbscript:x',
		'blob:https://example.com/1',
		'file:///etc/hosts',
	])('can not be %j', address => {
		expect(isAllowedAddress(address)).toBe(false)
	})
})
