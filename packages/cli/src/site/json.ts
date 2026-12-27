/** Reading JSON somebody else wrote: every value is checked before it is used. */

export type JsonObject = Record<string, unknown>

export function isObject(value: unknown): value is JsonObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function objectAt(value: unknown, key: string): JsonObject {
	const found = isObject(value) ? value[key] : undefined
	return isObject(found) ? found : {}
}

export function stringAt(value: unknown, key: string): string | null {
	const found = isObject(value) ? value[key] : undefined
	return typeof found === 'string' && found !== '' ? found : null
}

export function numberAt(value: unknown, key: string): number {
	const found = isObject(value) ? value[key] : undefined
	return typeof found === 'number' && Number.isFinite(found) ? found : 0
}

export function stringsAt(value: unknown, key: string): string[] {
	const found = isObject(value) ? value[key] : undefined
	return Array.isArray(found) ? found.filter(item => typeof item === 'string') : []
}

export function objectsAt(value: unknown, key: string): JsonObject[] {
	const found = isObject(value) ? value[key] : undefined
	return Array.isArray(found) ? found.filter(isObject) : []
}

export function parseJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return null
	}
}
