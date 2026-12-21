import { describe, expect, test } from 'bun:test'
import { generateCSSVariables, isThemePreset, resolveTheme, sanitizeThemeConfig } from '../../../src/editor/themes'

// A host restyles the editor's controls with `cms-set-theme`. Its values go into a style sheet,
// so only plain values of the known kinds may pass.

const baseConfig = { apiBase: '/_nua/cms', highlightColor: '#005AE0', debug: false }

describe('sanitizeThemeConfig', () => {
	test('keeps hex colors, known styles and a plain font list', () => {
		expect(sanitizeThemeConfig({
			primary: '#18181B',
			dark: '#abc',
			borderRadius: 'soft',
			shadowStyle: 'none',
			fontFamily: '"Partner Sans", Inter, sans-serif',
		})).toEqual({
			primary: '#18181B',
			dark: '#aabbcc',
			borderRadius: 'soft',
			shadowStyle: 'none',
			fontFamily: '"Partner Sans", Inter, sans-serif',
		})
	})

	test('drops anything that could leave its declaration, and unknown keys', () => {
		expect(sanitizeThemeConfig({
			primary: 'red; } body { display: none',
			card: 'url(https://example.com/x.png)',
			text: 'rgb(0, 0, 0)',
			borderRadius: 'huge',
			fontFamily: 'Inter; } * { color: red',
			extra: '#000000',
		})).toEqual({})
		expect(sanitizeThemeConfig('#000000')).toEqual({})
		expect(sanitizeThemeConfig(null)).toEqual({})
	})

	test('drops a font list with a quote left open or a line break, which would break the next declaration', () => {
		expect(sanitizeThemeConfig({ fontFamily: 'Inter"' })).toEqual({})
		expect(sanitizeThemeConfig({ fontFamily: `"Partner Sans', Inter` })).toEqual({})
		expect(sanitizeThemeConfig({ fontFamily: 'Inter,\nsans-serif' })).toEqual({})
		expect(sanitizeThemeConfig({ fontFamily: `'Partner Sans', "Other One", system-ui` })).toEqual({
			fontFamily: `'Partner Sans', "Other One", system-ui`,
		})
	})
})

describe('resolveTheme', () => {
	test('the neutral preset gives quiet near-black controls with the host font', () => {
		const vars = generateCSSVariables(resolveTheme({ ...baseConfig, themePreset: 'neutral' }))
		expect(vars).toContain('--color-cms-dark: #18181B;')
		expect(vars).toContain('--radius-cms-md: 8px;')
		expect(vars).toContain('--font-cms: Inter, ui-sans-serif, system-ui, sans-serif;')
	})

	test('a host theme overrides the preset, and a lighter hover is derived from a custom dark', () => {
		const theme = resolveTheme({ ...baseConfig, themePreset: 'neutral', theme: sanitizeThemeConfig({ dark: '#102030', text: '#111111' }) })
		expect(theme.dark).toBe('#102030')
		expect(theme.text).toBe('#111111')
		expect(theme.darkHover).toBe('#2f3f4f')
	})

	test('only built-in preset names are presets', () => {
		expect(isThemePreset('neutral')).toBe(true)
		expect(isThemePreset('partner')).toBe(false)
	})
})
