import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Z_INDEX } from '../constants.ts'
import {
	addSection,
	changeSection,
	currentElement,
	duplicateSection,
	hasSections,
	lastOperation,
	moveSection,
	type PageSection,
	readSection,
	removeSection,
	sectionsVersion,
	sectionTypesOf,
	setSectionHidden,
	undoOperation,
	watchSections,
} from '../section-editing.ts'
import * as signals from '../signals.ts'
import { STRINGS } from '../strings.ts'
import { SectionPicker } from './section-picker.tsx'
import { SectionSettings } from './section-settings.tsx'
import { SectionsHint } from './sections-hint.tsx'

const TEXTS = STRINGS.section

const ICONS = {
	settings: 'M4 7h10M18 7h2M4 17h2M10 17h10M14 4v6M6 14v6',
	up: 'M12 19V5M5 12l7-7 7 7',
	down: 'M12 5v14M19 12l-7 7-7-7',
	duplicate: 'M8 8h11v11H8zM5 16V5h11',
	hide: 'M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 8.5 4 9.5 6a14 14 0 0 1-2.6 3.4M6.5 7.6A14 14 0 0 0 2.5 12c1 2 4.5 6 9.5 6a9.7 9.7 0 0 0 4-.9',
	show: 'M2.5 12C3.5 10 7 6 12 6s8.5 4 9.5 6c-1 2-4.5 6-9.5 6s-8.5-4-9.5-6zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
	add: 'M12 5v14M5 12h14',
	remove: 'M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13',
}

/** Shown while editing: what a visitor does not see is brought into view, faded. */
const HIDDEN_STYLE = '[data-nua-section][hidden]{display:block!important;opacity:.45;outline:2px dashed currentColor;outline-offset:-8px}'

/** How long the notice of the last operation stays; undo works after it too. */
const NOTICE_MS = 10000

/** Where the picker adds: into which list, before which index. */
type Place = { list: HTMLElement; index: number }

/**
 * Controls for a page put together from sections (`Sections` of `@nuasite/components`, experimental): a
 * toolbar over the section the pointer or the focus is in, a button that adds one below it, the settings of
 * a section, and a notice to take the last operation back. From the keyboard, Alt+F10 goes from a section
 * to its toolbar and Escape back.
 */
export function SectionTools({ visible, apiBase }: { visible: boolean; apiBase: string }) {
	const manifest = signals.manifest.value
	const [selected, setSelected] = useState<HTMLElement | null>(null)
	const [, redraw] = useState(0)
	const [place, setPlace] = useState<Place | null>(null)
	const [settingsOf, setSettingsOf] = useState<HTMLElement | null>(null)
	const barRef = useRef<HTMLDivElement>(null)
	/** Where the focus was before the toolbar took it. */
	const leftRef = useRef<HTMLElement | null>(null)
	const rootRef = useRef<HTMLDivElement>(null)
	const isFocusDue = useRef(false)
	void sectionsVersion.value

	/** A closed panel or a removed section takes the focus with it: put it on the bar, once that is drawn again. */
	const focusBar = () => {
		isFocusDue.current = true
		redraw(count => count + 1)
	}
	useEffect(() => {
		// With no section left, on the button that adds one.
		const target = isFocusDue.current ? (barRef.current ?? rootRef.current)?.querySelector<HTMLElement>('button') : null
		if (!target) return
		isFocusDue.current = false
		target.focus()
	})

	useEffect(() => {
		if (!visible) {
			setSelected(null)
			setPlace(null)
			setSettingsOf(null)
			return
		}
		const stopWatching = watchSections(apiBase)
		const style = document.createElement('style')
		style.textContent = HIDDEN_STYLE
		document.head.append(style)

		const select = ({ target, type }: Event) => {
			// The editor's own controls sit in a shadow root: over them the section stays the same.
			if (!(target instanceof Element) || target.shadowRoot) return
			if (type !== 'mouseover') isFocusDue.current = false
			setSelected(target.closest<HTMLElement>('[data-nua-section]'))
		}
		const onMove = () => redraw(count => count + 1)
		const onKey = (event: KeyboardEvent) => {
			if (!event.altKey || event.key !== 'F10' || !barRef.current) return
			event.preventDefault()
			leftRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
			barRef.current.querySelector<HTMLElement>('button')?.focus()
		}
		// A touch on plain text or a background gives no mouse event on every phone.
		const selecting = ['mouseover', 'pointerdown', 'focusin']
		selecting.forEach(type => document.addEventListener(type, select))
		document.addEventListener('keydown', onKey)
		window.addEventListener('scroll', onMove, true)
		window.addEventListener('resize', onMove)
		// Typed text and loaded images change the height of sections.
		const observer = new ResizeObserver(onMove)
		observer.observe(document.body)
		return () => {
			stopWatching()
			style.remove()
			selecting.forEach(type => document.removeEventListener(type, select))
			document.removeEventListener('keydown', onKey)
			window.removeEventListener('scroll', onMove, true)
			window.removeEventListener('resize', onMove)
			observer.disconnect()
		}
	}, [visible, apiBase])

	const read = (element: HTMLElement | null) => {
		const current = element && currentElement(element)
		return current?.isConnected ? readSection(manifest, current) : null
	}
	const settings = visible ? read(settingsOf) : null
	const section = settings ?? (visible ? read(selected) : null)

	// The host's menu would open its dialogs over these.
	const isPanelOpen = settings !== null
	const isPickerOpen = visible && place !== null
	useEffect(() => {
		signals.isSectionPanelOpen.value = isPanelOpen
		signals.isSectionPickerOpen.value = isPickerOpen
	}, [isPanelOpen, isPickerOpen])

	if (!visible) return null
	if (!hasSections()) return <SectionsHint />

	const remove = async (removed: PageSection) => {
		const confirmed = await signals.showConfirmDialog({
			title: TEXTS.removeTitle,
			message: TEXTS.removeMessage,
			confirmLabel: TEXTS.remove,
			variant: 'danger',
		})
		focusBar()
		// It can have moved, or gone, while the dialog was open.
		const now = confirmed ? read(removed.element) : null
		if (!now) return
		const next = now.element.nextElementSibling ?? now.element.previousElementSibling
		removeSection(now)
		setSettingsOf(null)
		setSelected(next instanceof HTMLElement ? next : null)
	}

	const onBarKey = (event: KeyboardEvent) => {
		const buttons = [...barRef.current?.querySelectorAll<HTMLElement>('button') ?? []]
		const at = buttons.findIndex(button => button.matches(':focus'))
		const sibling = event.key === 'ArrowUp' ? section?.element.previousElementSibling : section?.element.nextElementSibling
		if (event.key === 'ArrowRight') buttons[(at + 1) % buttons.length]?.focus()
		else if (event.key === 'ArrowLeft') buttons.at(at - 1)?.focus()
		else if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !settings) {
			if (sibling instanceof HTMLElement) {
				setSelected(sibling)
				sibling.scrollIntoView({ block: 'nearest' })
			}
		} else if (event.key === 'Escape') (leftRef.current ?? section?.element.querySelector<HTMLElement>('[contenteditable="true"]'))?.focus()
		else return
		event.preventDefault()
	}

	const emptyLists = [...document.querySelectorAll<HTMLElement>('[data-nua-sections]')].filter(list => !list.querySelector('[data-nua-section]'))

	return (
		<div ref={rootRef} class="cms-on-dark">
			{section && !place && (
				<Frame
					section={section}
					barRef={barRef}
					onBarKey={onBarKey}
					onSettings={() => setSettingsOf(section.element)}
					onMove={by => setSelected(moveSection(section, by) ?? section.element)}
					onDuplicate={() => setSelected(duplicateSection(section))}
					onHide={() => setSectionHidden(section, !section.hidden)}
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
					apiBase={apiBase}
					section={settings}
					onSave={changes => changeSection(settings, changes)}
					onClose={() => {
						setSettingsOf(null)
						focusBar()
					}}
				/>
			)}
			{place && (
				<SectionPicker
					types={sectionTypesOf(manifest, place.list)}
					onPick={(label, value) => {
						setSelected(addSection(place.list, Math.min(place.index, place.list.children.length), label, value))
						setPlace(null)
						focusBar()
					}}
					onClose={() => {
						setPlace(null)
						focusBar()
					}}
				/>
			)}
			{!settings && !place && <LastOperation />}
		</div>
	)
}

/** What was done last, with a button to take it back. */
function LastOperation() {
	const operation = lastOperation.value
	useEffect(() => {
		if (!operation) return
		const timer = setTimeout(() => {
			if (lastOperation.value === operation) lastOperation.value = null
		}, NOTICE_MS)
		return () => clearTimeout(timer)
	}, [operation])
	return (
		<div role="status" class="fixed inset-x-0 top-4 mx-auto w-fit" style={{ zIndex: Z_INDEX.MODAL }}>
			{operation && (
				<div
					class="flex items-center gap-3 whitespace-nowrap rounded-cms-pill border border-white/10 bg-cms-dark py-1.5 pl-4 pr-1.5 text-sm text-white shadow-cms-lg"
					data-cms-ui
				>
					{operation.label}
					<button
						type="button"
						onClick={undoOperation}
						class="cursor-pointer rounded-cms-pill bg-white/15 px-3 py-1 font-medium hover:bg-white/25 pointer-coarse:py-2"
						data-cms-ui
					>
						{TEXTS.undo}
					</button>
					<button
						type="button"
						aria-label={TEXTS.close}
						onClick={() => {
							lastOperation.value = null
						}}
						class="cursor-pointer px-2 text-white/60 hover:text-white"
						data-cms-ui
					>
						×
					</button>
				</div>
			)}
		</div>
	)
}

function boxOf(element: HTMLElement): signals.Box {
	const { top, right, bottom, left } = element.getBoundingClientRect()
	return { top, right, bottom, left }
}

/** The outline, toolbar and add button of one section. */
function Frame({ section, barRef, onBarKey, onSettings, onMove, onDuplicate, onHide, onRemove, onAdd }: {
	section: PageSection
	barRef: { current: HTMLDivElement | null }
	onBarKey: (event: KeyboardEvent) => void
	onSettings: () => void
	onMove: (by: -1 | 1) => void
	onDuplicate: () => void
	onHide: () => void
	onRemove: () => void
	onAdd: () => void
}) {
	const addRef = useRef<HTMLButtonElement>(null)
	// Measured after each drawing: the size depends on the label, the theme and the kind of pointer.
	useLayoutEffect(() => {
		const boxes = [barRef.current, addRef.current].flatMap(element => element ? [boxOf(element)] : [])
		if (JSON.stringify(boxes) !== JSON.stringify(signals.sectionControls.value)) signals.sectionControls.value = boxes
	})
	useLayoutEffect(() => () => {
		signals.sectionControls.value = []
	}, [])

	const rect = section.element.getBoundingClientRect()
	const { definition, hidden, index, count } = section
	if (rect.bottom < 0 || rect.top > window.innerHeight) return null
	// In view for as long as any of the section is.
	const top = Math.min(Math.max(rect.top + 8, 8), rect.bottom - 44)
	const label = definition?.label ?? section.type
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
					boxShadow: 'inset 0 0 0 2px var(--color-cms-primary), inset 0 0 0 3px var(--color-cms-primary-text)',
				}}
				data-cms-ui
			/>
			<div
				ref={barRef}
				role="toolbar"
				aria-label={TEXTS.toolbar(label)}
				onKeyDown={onBarKey}
				class="fixed flex items-center gap-0.5 rounded-cms-pill border border-white/10 bg-cms-dark py-1 pl-3 pr-1 shadow-cms-lg"
				style={{ top, left: Math.max(rect.left + 8, 8), zIndex: Z_INDEX.SELECTION }}
				data-cms-ui
			>
				<span class="mr-1 max-w-[7rem] truncate text-xs font-medium text-white pointer-coarse:max-w-[4rem]">
					{label}
					{hidden && <span class="ml-1 text-white/60">{TEXTS.hidden}</span>}
				</span>
				<ToolButton label={TEXTS.settings} icon={ICONS.settings} disabled={!definition} onClick={onSettings} />
				<ToolButton label={TEXTS.moveUp} icon={ICONS.up} disabled={index === 0} onClick={() => onMove(-1)} />
				<ToolButton label={TEXTS.moveDown} icon={ICONS.down} disabled={index === count - 1} onClick={() => onMove(1)} />
				<ToolButton label={TEXTS.duplicate} icon={ICONS.duplicate} disabled={!definition} onClick={onDuplicate} />
				<ToolButton label={hidden ? TEXTS.show : TEXTS.hide} icon={hidden ? ICONS.show : ICONS.hide} onClick={onHide} />
				<ToolButton label={TEXTS.remove} icon={ICONS.remove} onClick={onRemove} />
				<ToolButton label={TEXTS.addBelow} icon={ICONS.add} onClick={onAdd} />
			</div>
			{rect.bottom < window.innerHeight && <AddButton buttonRef={addRef} top={rect.bottom} left={rect.left + rect.width / 2} onClick={onAdd} />}
		</>
	)
}

function ToolButton({ label, icon, disabled = false, onClick }: { label: string; icon: string; disabled?: boolean; onClick: () => void }) {
	return (
		<button
			type="button"
			title={label}
			aria-label={label}
			// Not `disabled`: moved to the end of the page, the button would lose the focus it was pressed with.
			aria-disabled={disabled}
			onClick={disabled ? undefined : onClick}
			class="flex h-(--cms-control-size) w-(--cms-control-size) cursor-pointer items-center justify-center rounded-cms-pill text-white/80 hover:bg-white/15 hover:text-white aria-disabled:cursor-default aria-disabled:opacity-30 aria-disabled:hover:bg-transparent pointer-coarse:h-10 pointer-coarse:w-10"
			data-cms-ui
		>
			<svg
				viewBox="0 0 24 24"
				class="h-4 w-4"
				fill="none"
				stroke="currentColor"
				style={{ strokeWidth: 'var(--cms-icon-weight)' }}
				stroke-linecap="round"
				stroke-linejoin="round"
			>
				<path d={icon} />
			</svg>
		</button>
	)
}

function AddButton({ buttonRef, top, left, onClick }: {
	buttonRef?: { current: HTMLButtonElement | null }
	top: number
	left: number
	onClick: () => void
}) {
	return (
		<button
			ref={buttonRef}
			type="button"
			onClick={onClick}
			class="fixed -translate-x-1/2 -translate-y-1/2 cursor-pointer whitespace-nowrap rounded-cms-pill bg-cms-primary px-4 py-1.5 text-xs font-semibold text-cms-primary-text shadow-cms-lg hover:bg-cms-primary-hover pointer-coarse:py-2.5"
			style={{ top, left, zIndex: Z_INDEX.SELECTION }}
			data-cms-ui
		>
			{TEXTS.add}
		</button>
	)
}
