import { describe, expect, test } from 'bun:test'
import { isAllowedAddress } from '../../src/link-address'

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
