const MAX_LENGTH = 500

const hasControlCharacter = (value: string): boolean => [...value].some(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)

/**
 * A path on this site (`/news`), not another origin: not `//evil.example` or `https:`, and not
 * `/\evil.example` either, which a browser reads as `//evil.example`. No spaces or control characters.
 */
export function isSitePath(value: unknown): value is string {
	if (typeof value !== 'string' || value.length > MAX_LENGTH || !value.startsWith('/') || value.startsWith('//')) return false
	if (/[\\\s]/.test(value) || hasControlCharacter(value)) return false
	try {
		return new URL(value, window.location.origin).origin === window.location.origin
	} catch {
		return false
	}
}
