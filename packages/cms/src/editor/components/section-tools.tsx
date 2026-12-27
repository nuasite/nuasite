import { useEffect, useRef, useState } from 'preact/hooks'
import { Z_INDEX } from '../constants.ts'
import {
	addSection,
	forgetSectionResult,
	type PageSection,
	readSection,
	readSectionResult,
	runSectionAction,
	saveSection,
	type SectionResult,
	sectionTypesOf,
	setSectionHidden,
	undoSectionResult,
} from '../section-editing.ts'
import * as signals from '../signals.ts'
import { SectionPicker } from './section-picker.tsx'
import { SectionSettings } from './section-settings.tsx'

const ICONS = {
	settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M6 14v6',
	up: 'M12 19V5M5 12l7-7 7 7',
	down: 'M12 5v14M19 12l-7 7-7-7',
	duplicate: 'M8 8h11v11H8zM5 16V5h11',
	hide: 'M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 8.5 4 9.5 6a14 14 0 0 1-2.6 3.4M6.5 7.6A14 14 0 0 0 2.500 12c1 2 4.500 6 9.500 6a9.700 9.700 0 0 0 4-.9',
	show: 'M2.500 12C3.500 10 7 6 12 6s8.500 4 9.500 6c-1 2-4.500 6-9.500 6s-8.500-4-9.500-6zM12 9.500a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5z',
	add: 'M12 5v14M5 12h14',
	remove: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
}

/** Shown while editing: what a visitor does not see is brought into view, faded. */
const HIDDEN_STYLE = '[data-nua-section][hidden]{display:block!important;opacity:.45;outline:2px dashed currentColor;outline-offset:-8px}'

/** Where the picker adds: into which list, before which index. */
type Place = { list: HTMLElement; index: number }

/**
 * Controls for a page put together from sections (`Sections` of `@nuasite/components`): a toolbar over
 * the section under the pointer, a button that adds one below it, the settings of a section, and a bar
 * to take the last operation back. As with list items, each operation reloads the page, so unsaved text
 * is to be saved first.
 */
export function SectionTools({ visible, apiBase }: { visible: boolean; apiBase: string }) {
	const manifest = signals.manifest.value
	const [element, setElement] = useState<HTMLElement | null>(null)
	const [, redraw] = useState(0)
	const [busy, setBusy] = useState(false)
	const [place, setPlace] = useState<Place | null>(null)
	const [settings, setSettings] = useState<PageSection | null>(null)
	const [result, setResult] = useState<SectionResult | null>(null)

	useEffect(() => {
		if (!visible) {
			setElement(null)
			setPlace(null)
			setSettings(null)
			return
		}
		const style = document.createElement('style')
		style.textContent = HIDDEN_STYLE
		document.head.append(style)

		void readSectionResult(apiBase).then(left => {
			setResult(left?.result ?? null)
			if (!left?.focus || left.result.index === undefined) return
			const target = document.querySelector<HTMLElement>(`[data-nua-item="${CSS.escape(`${left.result.list}.${left.result.index}`)}"]`)
			target?.scrollIntoView({ block: 'center' })
			setElement(target)
		})

		const onOver = (event: MouseEvent) => {
			const target = event.target
			// The editor's own controls sit in a shadow root: over them the section stays the same.
			if (!(target instanceof Element) || target.shadowRoot) return
			setElement(target.closest<HTMLElement>('[data-nua-section]'))
		}
		const onMove = () => redraw(count => count + 1)
		document.addEventListener('mouseover', onOver)
		window.addEventListener('scroll', onMove, true)
		window.addEventListener('resize', onMove)
		// Typed text can change a section's height.
		document.addEventListener('input', onMove)
		return () => {
			style.remove()
			document.removeEventListener('mouseover', onOver)
			window.removeEventListener('scroll', onMove, true)
			window.removeEventListener('resize', onMove)
			document.removeEventListener('input', onMove)
		}
	}, [visible, apiBase])

	if (!visible) return null

	const run = async (operation: () => Promise<{ success: boolean; error?: string }>) => {
		if (signals.totalDirtyCount.value > 0) {
			signals.showToast('Save or discard your changes first', 'info')
			return
		}
		setBusy(true)
		const outcome = await operation().catch((error: unknown) => ({ success: false, error: error instanceof Error ? error.message : undefined }))
		// Stay disabled on success: the page's indices are stale until the reload shows the new list.
		if (outcome.success) return
		setBusy(false)
		signals.showToast(outcome.error ?? 'The page was not changed', 'error')
	}

	const remove = async (section: PageSection) => {
		const confirmed = await signals.showConfirmDialog({
			title: 'Remove section',
			message: 'Remove this whole section from the page? Hide it instead to keep its content.',
			confirmLabel: 'Remove',
			variant: 'danger',
		})
		if (confirmed) await run(() => runSectionAction(apiBase, section, 'remove'))
	}

	const section = settings ?? (element?.isConnected ? readSection(manifest, element) : null)
	const emptyLists = [...document.querySelectorAll<HTMLElement>('[data-nua-sections]')].filter(list => !list.querySelector('[data-nua-section]'))

	return (
		<>
			{section && !place && (
				<Frame
					section={section}
					busy={busy}
					onSettings={() => setSettings(section)}
					onMove={direction => run(() => runSectionAction(apiBase, section, direction))}
					onDuplicate={() => run(() => runSectionAction(apiBase, section, 'duplicate'))}
					onHide={() => run(() => setSectionHidden(apiBase, section, !section.hidden))}
					onRemove={() => remove(section)}
					onAdd={() => setPlace({ list: section.list, index: section.index + 1 })}
				/>
			)}
			{emptyLists.map(list => {
				const rect = list.getBoundingClientRect()
				return <AddButton key={list} top={rect.top + 24} left={rect.left + rect.width / 2} onClick={() => setPlace({ list, index: 0 })} />
			})}
			{settings && (
				<SectionSettings
					key={settings.address}
					apiBase={apiBase}
					section={settings}
					busy={busy}
					onSave={value => run(() => saveSection(apiBase, settings, value))}
					onClose={() => setSettings(null)}
				/>
			)}
			{place && (
				<SectionPicker
					types={sectionTypesOf(manifest, place.list)}
					busy={busy}
					onPick={(label, value) => run(() => addSection(apiBase, place.list, place.index, label, value))}
					onClose={() => setPlace(null)}
				/>
			)}
			{result && !settings && !place && (
				<div
					class="fixed inset-x-0 top-4 mx-auto flex w-fit items-center gap-3 whitespace-nowrap rounded-cms-pill bg-cms-dark py-1.5 pl-4 pr-1.5 text-sm text-white shadow-lg"
					style={{ zIndex: Z_INDEX.MODAL }}
					data-cms-ui
				>
					{result.label}
					<button
						type="button"
						disabled={busy}
						onClick={() => run(() => undoSectionResult(apiBase, result))}
						class="rounded-cms-pill bg-white/15 px-3 py-1 font-medium hover:bg-white/25 cursor-pointer"
						data-cms-ui
					>
						Undo
					</button>
					<button
						type="button"
						aria-label="Close"
						onClick={() => {
							forgetSectionResult()
							setResult(null)
						}}
						class="px-2 text-white/60 hover:text-white cursor-pointer"
						data-cms-ui
					>
						×
					</button>
				</div>
			)}
		</>
	)
}

/** The outline, toolbar and add button of one section. */
function Frame({ section, busy, onSettings, onMove, onDuplicate, onHide, onRemove, onAdd }: {
	section: PageSection
	busy: boolean
	onSettings: () => void
	onMove: (direction: 'up' | 'down') => void
	onDuplicate: () => void
	onHide: () => void
	onRemove: () => void
	onAdd: () => void
}) {
	const barRef = useRef<HTMLDivElement>(null)
	const rect = section.element.getBoundingClientRect()
	const { definition, hidden, index, count } = section
	if (rect.bottom < 0 || rect.top > window.innerHeight) return null
	// In view for as long as any of the section is.
	const top = Math.min(Math.max(rect.top + 8, 8), rect.bottom - 44)
	return (
		<>
			<div
				class="pointer-events-none fixed"
				style={{
					top: rect.top,
					left: rect.left,
					width: rect.width,
					height: rect.height,
					zIndex: Z_INDEX.HIGHLIGHT,
					// Two tones, so the frame shows on a light section and on a dark one.
					boxShadow: 'inset 0 0 0 2px #1a1a1a, inset 0 0 0 4px var(--color-cms-primary)',
				}}
				data-cms-ui
			/>
			<div
				ref={barRef}
				class="fixed flex items-center gap-0.5 rounded-cms-pill bg-cms-dark py-1 pl-3 pr-1 shadow-lg"
				style={{ top, left: Math.max(rect.left + 8, 8), zIndex: Z_INDEX.SELECTION }}
				data-cms-ui
			>
				<span class="mr-1 max-w-[7rem] truncate text-xs font-medium text-white">
					{definition?.label ?? section.type}
					{hidden && <span class="text-white/50"> (hidden)</span>}
				</span>
				<ToolButton label="Settings" icon={ICONS.settings} disabled={busy || !definition} onClick={onSettings} />
				<ToolButton label="Move up" icon={ICONS.up} disabled={busy || index === 0} onClick={() => onMove('up')} />
				<ToolButton label="Move down" icon={ICONS.down} disabled={busy || index === count - 1} onClick={() => onMove('down')} />
				<ToolButton label="Duplicate" icon={ICONS.duplicate} disabled={busy || !definition} onClick={onDuplicate} />
				<ToolButton label={hidden ? 'Show' : 'Hide'} icon={hidden ? ICONS.show : ICONS.hide} disabled={busy} onClick={onHide} />
				<ToolButton label="Remove" icon={ICONS.remove} disabled={busy} onClick={onRemove} />
				<ToolButton label="Add a section below" icon={ICONS.add} disabled={busy} onClick={onAdd} />
			</div>
			{rect.bottom < window.innerHeight && <AddButton top={rect.bottom} left={rect.left + rect.width / 2} onClick={onAdd} />}
		</>
	)
}

function ToolButton({ label, icon, disabled, onClick }: { label: string; icon: string; disabled: boolean; onClick: () => void }) {
	return (
		<button
			type="button"
			title={label}
			aria-label={label}
			disabled={disabled}
			onClick={onClick}
			class="flex h-7 w-7 items-center justify-center rounded-cms-pill text-white/80 hover:bg-white/15 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
			data-cms-ui
		>
			<svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
				<path d={icon} />
			</svg>
		</button>
	)
}

function AddButton({ top, left, onClick }: { top: number; left: number; onClick: () => void }) {
	return (
		<button
			type="button"
			onClick={onClick}
			class="fixed -translate-x-1/2 -translate-y-1/2 whitespace-nowrap rounded-cms-pill bg-cms-primary px-4 py-1.5 text-xs font-semibold text-cms-primary-text shadow-lg hover:bg-cms-primary-hover cursor-pointer"
			style={{ top, left, zIndex: Z_INDEX.SELECTION }}
			data-cms-ui
		>
			+ Add section
		</button>
	)
}
