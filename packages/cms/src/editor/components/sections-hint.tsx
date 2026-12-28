import type { FieldDefinition } from '@nuasite/cms-types'
import { useState } from 'preact/hooks'
import { Z_INDEX } from '../constants.ts'
import * as signals from '../signals.ts'
import { isSitePath } from '../site-path.ts'
import { STRINGS } from '../strings.ts'
import type { CmsManifest } from '../types.ts'

/** Set once the hint was closed: it does not come back in this browser tab. */
const CLOSED_KEY = 'cms-sections-hint-closed'

/** More links than this would be a menu, not a hint. */
const MAX_PAGES = 5

const hasSectionList = (fields: readonly FieldDefinition[]): boolean =>
	fields.some(({ sections, fields: inner = [] }) => !!sections || hasSectionList(inner))

const withoutSlash = (pathname: string) => pathname.replace(/(.)\/$/, '$1')

/**
 * The pages of entries that hold a list of sections, where the manifest knows their address. `null` on a site that
 * declares no sections. An address can come from the text of an entry, so one that leads off the site is left out.
 */
export function pagesWithSections(manifest: CmsManifest): Array<{ pathname: string; title: string }> | null {
	const collections = Object.values(manifest.collectionDefinitions ?? {}).filter(({ fields }) => hasSectionList(fields))
	if (collections.length === 0) return null
	return collections.flatMap(({ entries = [], singleton, label }) =>
		entries.flatMap(({ pathname, title, draft }) => {
			if (draft || !isSitePath(pathname)) return []
			return [{ pathname, title: (singleton ? label : title) || pathname }]
		})
	)
}

/**
 * On a page without a list of sections, on a site that has them elsewhere: says why there is no toolbar of a
 * section, and leads to pages that have one. Closed once, it stays closed.
 */
export function SectionsHint() {
	const [isClosed, setClosed] = useState(readClosed)
	const pages = isClosed ? null : pagesWithSections(signals.manifest.value)
	if (!pages) return null

	const texts = STRINGS.sectionsHint[languageOf(signals.config.value.locale ?? navigator.language)]
	const here = withoutSlash(window.location.pathname)
	const others = pages.filter(({ pathname }) => withoutSlash(pathname) !== here).slice(0, MAX_PAGES)
	return (
		<div
			role="note"
			lang={texts.lang}
			class="cms-on-dark fixed inset-x-4 bottom-24 flex items-start gap-2 rounded-cms-lg border border-white/10 bg-cms-dark py-2.5 pl-4 pr-2 font-sans text-sm text-white shadow-cms-lg sm:bottom-28 sm:left-auto sm:right-8 sm:max-w-sm"
			// Under the panels: they open over it.
			style={{ zIndex: Z_INDEX.SELECTION }}
			data-cms-ui
		>
			<div class="flex-1 py-0.5">
				<p>{texts.noSections}</p>
				{others.length > 0 && (
					<p class="mt-1 text-white/70">
						{texts.pages} {others.map(({ pathname, title }, index) => (
							<span key={pathname}>
								{index > 0 && ', '}
								<a href={pathname} class="font-medium text-white underline underline-offset-2 hover:no-underline" data-cms-ui>{title}</a>
							</span>
						))}
					</p>
				)}
			</div>
			<button
				type="button"
				aria-label={texts.close}
				onClick={() => {
					storeClosed()
					setClosed(true)
				}}
				class="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-cms-pill text-white/60 hover:bg-white/15 hover:text-white pointer-coarse:h-10 pointer-coarse:w-10"
				data-cms-ui
			>
				×
			</button>
		</div>
	)
}

const languageOf = (locale: string) => /^cs\b/i.test(locale) ? 'cs' : 'en'

function readClosed(): boolean {
	try {
		return sessionStorage.getItem(CLOSED_KEY) !== null
	} catch {
		return false
	}
}

function storeClosed(): void {
	try {
		sessionStorage.setItem(CLOSED_KEY, '1')
	} catch {
		// Without storage it is closed on this page only.
	}
}
