import type { CmsConfig, CmsThemeConfig, CmsThemePreset } from './types.ts'

/**
 * Theme presets for CMS UI
 */
export const THEME_PRESETS: Record<CmsThemePreset, CmsThemeConfig> = {
	soft: {
		primary: '#DFFF40',
		secondary: '#1A1A1A',
		background: '#E8E8E8',
		card: '#FFFFFF',
		borderRadius: 'rounded',
		shadowStyle: 'soft',
	},
	brutalist: {
		primary: '#005AE0',
		secondary: '#005AE0',
		background: '#FFFFFF',
		card: '#FFFFFF',
		borderRadius: 'sharp',
		shadowStyle: 'brutalist',
	},
	minimal: {
		primary: '#1A1A1A',
		secondary: '#666666',
		background: '#FAFAFA',
		card: '#FFFFFF',
		borderRadius: 'soft',
		shadowStyle: 'none',
	},
	/** Quiet controls for an editor shown inside a host's own interface: near-black on white, small radii. */
	neutral: {
		primary: '#18181B',
		secondary: '#18181B',
		background: '#FFFFFF',
		card: '#FFFFFF',
		text: '#09090B',
		textMuted: '#71717A',
		dark: '#18181B',
		borderRadius: 'soft',
		shadowStyle: 'soft',
		fontFamily: 'Inter, ui-sans-serif, system-ui, sans-serif',
	},
}

/** The side of a button in the bar over a section; a finger gets at least 40px whatever the theme says. */
const CONTROL_SIZES = { compact: '24px', regular: '28px', large: '36px' }
/** The stroke of its icons, on a 24px grid. */
const ICON_WEIGHTS = { light: '1.5', regular: '2', bold: '2.5' }

const PRESET_NAMES = Object.keys(THEME_PRESETS) as CmsThemePreset[]

export const isThemePreset = (value: unknown): value is CmsThemePreset => PRESET_NAMES.includes(value as CmsThemePreset)

const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i
/**
 * Comma-separated font names, each bare or wholly in matching quotes, with no line breaks:
 * nothing that could end the declaration it goes into, and no quote left open to break the next one.
 */
const FONT_NAME = String.raw` *(?:"[\w .-]+"|'[\w .-]+'|[\w .-]+) *`
const FONT_LIST = new RegExp(String.raw`^${FONT_NAME}(?:,${FONT_NAME})*$`)
const COLOR_KEYS = ['primary', 'secondary', 'background', 'card', 'text', 'textMuted', 'dark'] as const

/** `#abc` as `#aabbcc`: the derived colors are computed from six digits. */
const fullHex = (hex: string): string => hex.length === 4 ? `#${[...hex.slice(1)].map(c => c + c).join('')}` : hex

/**
 * The theme values a host sent, keeping only what is safe to put into the editor's style sheet:
 * hex colors, the known radius and shadow styles, and a plain font list. Anything else is dropped.
 */
export function sanitizeThemeConfig(input: unknown): CmsThemeConfig {
	if (typeof input !== 'object' || input === null) return {}
	const raw = input as Record<string, unknown>
	const theme: CmsThemeConfig = {}
	for (const key of COLOR_KEYS) {
		const value = raw[key]
		if (typeof value === 'string' && HEX_COLOR.test(value)) theme[key] = fullHex(value)
	}
	if (raw.borderRadius === 'sharp' || raw.borderRadius === 'soft' || raw.borderRadius === 'rounded') theme.borderRadius = raw.borderRadius
	if (raw.shadowStyle === 'none' || raw.shadowStyle === 'soft' || raw.shadowStyle === 'brutalist') theme.shadowStyle = raw.shadowStyle
	if (raw.controlSize === 'compact' || raw.controlSize === 'regular' || raw.controlSize === 'large') theme.controlSize = raw.controlSize
	if (raw.iconWeight === 'light' || raw.iconWeight === 'regular' || raw.iconWeight === 'bold') theme.iconWeight = raw.iconWeight
	if (typeof raw.fontFamily === 'string' && raw.fontFamily.length <= 200 && FONT_LIST.test(raw.fontFamily)) theme.fontFamily = raw.fontFamily
	return theme
}

/** Replace the editor's theme variables, as a host's `cms-set-theme` asks. */
export function applyTheme(theme: ResolvedTheme): void {
	const style = document.getElementById('cms-app-host')?.shadowRoot?.getElementById('cms-theme-vars')
	if (style) style.textContent = `:host { ${generateCSSVariables(theme)} }`
}

/**
 * Resolved theme with all values computed from preset + overrides
 */
export interface ResolvedTheme {
	// Colors
	primary: string
	primaryHover: string
	primaryText: string
	secondary: string
	secondaryHover: string
	background: string
	card: string
	text: string
	textMuted: string
	border: string
	dark: string
	darkHover: string
	fontFamily: string

	// Radii
	radiusSm: string
	radiusMd: string
	radiusLg: string
	radiusXl: string
	radiusPill: string

	// Shadows
	shadowSm: string
	shadowMd: string
	shadowLg: string

	// The bar over a section
	controlSize: keyof typeof CONTROL_SIZES
	iconWeight: keyof typeof ICON_WEIGHTS

	// Preset info
	preset: CmsThemePreset
}

/**
 * Darken a hex color by a percentage
 */
function darkenColor(hex: string, percent: number): string {
	const num = Number.parseInt(hex.replace('#', ''), 16)
	const amt = Math.round(2.55 * percent)
	// A negative percent lightens; both ends are clamped to a channel's range.
	const channel = (value: number) => Math.min(255, Math.max(0, value - amt))
	const R = channel(num >> 16)
	const G = channel((num >> 8) & 0x00ff)
	const B = channel(num & 0x0000ff)
	return `#${((1 << 24) | (R << 16) | (G << 8) | B).toString(16).slice(1)}`
}

/**
 * Get contrasting text color for a background
 */
function getContrastText(hex: string): string {
	const num = Number.parseInt(hex.replace('#', ''), 16)
	const r = num >> 16
	const g = (num >> 8) & 0x00ff
	const b = num & 0x0000ff
	// Using relative luminance formula
	const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255
	return luminance > 0.5 ? '#1A1A1A' : '#FFFFFF'
}

/**
 * Get border radius values based on style preset
 */
function getRadii(style: 'sharp' | 'soft' | 'rounded'): Pick<ResolvedTheme, 'radiusSm' | 'radiusMd' | 'radiusLg' | 'radiusXl' | 'radiusPill'> {
	switch (style) {
		case 'sharp':
			return {
				radiusSm: '0px',
				radiusMd: '0px',
				radiusLg: '0px',
				radiusXl: '0px',
				radiusPill: '0px',
			}
		case 'soft':
			return {
				radiusSm: '4px',
				radiusMd: '8px',
				radiusLg: '12px',
				radiusXl: '16px',
				radiusPill: '9999px',
			}
		default:
			return {
				radiusSm: '8px',
				radiusMd: '16px',
				radiusLg: '24px',
				radiusXl: '32px',
				radiusPill: '9999px',
			}
	}
}

/**
 * Get shadow values based on style preset
 */
function getShadows(style: 'none' | 'soft' | 'brutalist'): Pick<ResolvedTheme, 'shadowSm' | 'shadowMd' | 'shadowLg'> {
	switch (style) {
		case 'none':
			return {
				shadowSm: 'none',
				shadowMd: 'none',
				shadowLg: 'none',
			}
		case 'brutalist':
			return {
				shadowSm: '4px 4px 0px 0px rgba(0, 0, 0, 1)',
				shadowMd: '6px 6px 0px 0px rgba(0, 0, 0, 1)',
				shadowLg: '8px 8px 0px 0px rgba(0, 0, 0, 1)',
			}
		default:
			return {
				shadowSm: '0 2px 8px rgba(0,0,0,0.04)',
				shadowMd: '0 4px 16px rgba(0,0,0,0.06)',
				shadowLg: '0 10px 40px rgba(0,0,0,0.08)',
			}
	}
}

/**
 * Resolve theme from config (preset + overrides)
 */
export function resolveTheme(config: CmsConfig): ResolvedTheme {
	const presetName = config.themePreset || 'soft'
	const preset = THEME_PRESETS[presetName]
	const overrides = config.theme || {}

	// Merge preset with overrides
	const primary = overrides.primary || preset.primary || '#DFFF40'
	const secondary = overrides.secondary || preset.secondary || '#9BB5FC'
	const background = overrides.background || preset.background || '#E6E6E6'
	const card = overrides.card || preset.card || '#FFFFFF'
	const borderRadius = overrides.borderRadius || preset.borderRadius || 'rounded'
	const shadowStyle = overrides.shadowStyle || preset.shadowStyle || 'soft'
	const dark = overrides.dark || preset.dark || '#1A1A1A'

	return {
		primary,
		primaryHover: darkenColor(primary, 5),
		primaryText: getContrastText(primary),
		secondary,
		secondaryHover: darkenColor(secondary, 10),
		background,
		card,
		text: overrides.text || preset.text || '#1A1A1A',
		textMuted: overrides.textMuted || preset.textMuted || '#666666',
		border: 'rgba(0, 0, 0, 0.1)',
		dark,
		// Lighter on hover, as the dark surface is near black; one a host made light gets darker.
		darkHover: dark.toUpperCase() === '#1A1A1A' ? '#333333' : darkenColor(dark, getContrastText(dark) === '#FFFFFF' ? -12 : 6),
		fontFamily: overrides.fontFamily || preset.fontFamily
			|| 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
		...getRadii(borderRadius),
		...getShadows(shadowStyle),
		controlSize: overrides.controlSize ?? preset.controlSize ?? 'regular',
		iconWeight: overrides.iconWeight ?? preset.iconWeight ?? 'regular',
		preset: presetName,
	}
}

/**
 * Generate CSS variable overrides from resolved theme
 */
export function generateCSSVariables(theme: ResolvedTheme): string {
	return `
		--color-cms-bg: ${theme.background};
		--color-cms-card: ${theme.card};
		--color-cms-primary: ${theme.primary};
		--color-cms-primary-hover: ${theme.primaryHover};
		--color-cms-primary-text: ${theme.primaryText};
		--color-cms-secondary: ${theme.secondary};
		--color-cms-secondary-hover: ${theme.secondaryHover};
		--color-cms-dark: ${theme.dark};
		--color-cms-dark-hover: ${theme.darkHover};
		--color-cms-on-dark: ${getContrastText(theme.dark)};
		--cms-dark-scheme: ${getContrastText(theme.dark) === '#FFFFFF' ? 'dark' : 'light'};
		--cms-control-size: ${CONTROL_SIZES[theme.controlSize]};
		--cms-icon-weight: ${ICON_WEIGHTS[theme.iconWeight]};
		--font-cms: ${theme.fontFamily};
		--color-cms-text: ${theme.text};
		--color-cms-text-muted: ${theme.textMuted};
		--color-cms-border: ${theme.border};
		--radius-cms-sm: ${theme.radiusSm};
		--radius-cms-md: ${theme.radiusMd};
		--radius-cms-lg: ${theme.radiusLg};
		--radius-cms-xl: ${theme.radiusXl};
		--radius-cms-pill: ${theme.radiusPill};
		--shadow-cms-sm: ${theme.shadowSm};
		--shadow-cms-md: ${theme.shadowMd};
		--shadow-cms-lg: ${theme.shadowLg};
		--shadow-brutalist-sm: ${theme.shadowMd};
		--shadow-brutalist-md: ${theme.shadowLg};
		--color-blue-bold: ${theme.secondary};
	`.trim()
}
