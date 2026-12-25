/**
 * The page in the document. On Back and Forward the browser changes the location before a client router
 * replaces the page, so until then the location names a page that is not there yet.
 */
let shown: { url: string; pathname: string } | null = null
let visits = 0

/** The document holds the page of the current location: it was loaded, or a client router put it there. */
export function notePageShown(): void {
	visits++
	const { href, pathname } = window.location
	shown = { url: href, pathname }
}

/** Test-only: go by the location again. */
export function forgetPageShown(): void {
	shown = null
}

export function shownPageUrl(): string {
	return shown?.url ?? window.location.href
}

/** The path of the page, without a slash at its end. */
export function shownPagePath(): string {
	return (shown?.pathname ?? window.location.pathname).replace(/(?<=.)\/$/, '')
}

/** Changes with every page shown; work started under another value must not touch the current page. */
export function currentVisit(): number {
	return visits
}
