import { useEffect, useRef, useState } from 'preact/hooks'
import { Z_INDEX } from '../constants.ts'
import { type ListItemAction, listItemPosition, runListItemAction } from '../editor.ts'
import { useHideWhenMoved } from '../hooks/utils.ts'
import * as signals from '../signals.ts'

interface Size {
	width: number
	height: number
}

/** Size of the toolbar, so it can sit right at the item without a gap the pointer crosses; a finger needs larger buttons. */
const SIZE: Size = { width: 126, height: 30 }
const TOUCH_SIZE: Size = { width: 174, height: 46 }

/** The least space between the toolbar and the edge of the screen or the controls of the section. */
const GAP = 4

/**
 * Where the toolbar of an item at `item` is: at its right side directly above it, or directly below it where the
 * screen ends or something of `taken` is in the way. It touches the item: apart from it, the pointer would select
 * another one on the way. A short item behind something of `taken` has no free side: the toolbar is then at the nearest
 * edge of that, which the pointer crosses without selecting anything. Inside the item, over its text, only when none
 * of these places is free.
 */
export function itemBarPosition(item: signals.Box, taken: signals.Box[], size: Size, screen: Size): { top: number; left: number } {
	const left = Math.max(Math.min(item.right - size.width, screen.width - size.width - GAP), GAP)
	const covers = (top: number, box: signals.Box) => left < box.right && left + size.width > box.left && top < box.bottom && top + size.height > box.top
	const isFree = (top: number) => top >= GAP && top + size.height <= screen.height - GAP && !taken.some(box => covers(top, box))
	const sides = [item.top - size.height, item.bottom]
	const distance = (top: number) => Math.max(item.top - (top + size.height), top - item.bottom, 0)
	const edges = taken.filter(box => sides.some(top => covers(top, box)))
		.flatMap(box => [box.top - size.height, box.bottom])
		.sort((a, b) => distance(a) - distance(b))
	const outside = [...sides, ...edges].find(isFree)
	if (outside !== undefined) return { top: outside, left }

	let top = Math.max(item.top, GAP)
	for (const box of taken) if (covers(top, box)) top = box.bottom + GAP
	return { top: Math.max(Math.min(top, Math.min(item.bottom, screen.height) - size.height), GAP), left }
}

const ACTIONS: Array<{ action: ListItemAction; label: string; icon: string }> = [
	{ action: 'up', label: 'Move up', icon: 'M12 19V5M5 12l7-7 7 7' },
	{ action: 'down', label: 'Move down', icon: 'M12 5v14M19 12l-7 7-7-7' },
	{ action: 'duplicate', label: 'Duplicate', icon: 'M8 8h11v11H8zM5 16V5h11' },
	{ action: 'remove', label: 'Remove', icon: 'M6 6l12 12M18 6L6 18' },
]

/**
 * Item controls for a list the page marks with `data-nua-list`: hovering or touching an item (`data-nua-item`)
 * in edit mode shows move up, move down, duplicate and remove. Each is one write through the field
 * routes, after which the page reloads: until then its item indices are the old ones. Unsaved text
 * edits would be lost by that reload, so the controls ask for a save first. The controls follow the
 * mouse; they are not reachable from the keyboard yet.
 */
export function ListItemToolbar({ visible, apiBase }: { visible: boolean; apiBase: string }) {
	const [item, setItem] = useState<HTMLElement | null>(null)
	const [rect, setRect] = useState<DOMRect | null>(null)
	const [busy, setBusy] = useState(false)
	const toolbarRef = useRef<HTMLDivElement>(null)
	const itemRef = useRef<HTMLElement | null>(null)
	/** Whether the last press of a mouse or a finger started on the toolbar. */
	const isPressedRef = useRef(false)

	useEffect(() => {
		const hide = () => {
			itemRef.current = null
			setItem(null)
		}
		if (!visible) {
			hide()
			return
		}
		const onOver = (event: MouseEvent) => {
			const isOnToolbar = toolbarRef.current !== null && event.composedPath().includes(toolbarRef.current)
			if (event.type === 'pointerdown') isPressedRef.current = isOnToolbar
			const target = event.target
			// Over the editor's own controls, which sit in a shadow root, the item stays the same: the toolbar of the
			// section appears right over its first items.
			if (isOnToolbar || (target instanceof Element && target.shadowRoot)) return
			const nearest = target instanceof Element ? target.closest<HTMLElement>('[data-nua-item]') : null
			// A section of a page has controls of its own (`SectionTools`).
			const next = nearest?.hasAttribute('data-nua-section') ? null : nearest
			itemRef.current = next
			setItem(next)
			setRect(next ? next.getBoundingClientRect() : null)
		}
		const onMove = () => setRect(itemRef.current ? itemRef.current.getBoundingClientRect() : null)
		// Out of the way of the text being typed; until it is saved, no action runs anyway.
		const onInput = ({ target }: Event) => {
			if (target instanceof Node && itemRef.current?.contains(target)) hide()
		}
		// A touch on plain text or a background gives no mouse event on every phone.
		const selecting = ['mouseover', 'pointerdown'] as const
		selecting.forEach(type => document.addEventListener(type, onOver))
		document.addEventListener('input', onInput)
		window.addEventListener('scroll', onMove, true)
		window.addEventListener('resize', onMove)
		return () => {
			selecting.forEach(type => document.removeEventListener(type, onOver))
			document.removeEventListener('input', onInput)
			window.removeEventListener('scroll', onMove, true)
			window.removeEventListener('resize', onMove)
		}
	}, [visible])

	useHideWhenMoved(item, rect, () => {
		itemRef.current = null
		setItem(null)
	})

	const position = item ? listItemPosition(item) : null
	if (!visible || !item || !rect || !position || rect.bottom < 0 || rect.top > window.innerHeight) return null

	const run = async (action: ListItemAction) => {
		if (signals.totalDirtyCount.value > 0) {
			signals.showToast('Save or discard your changes first', 'info')
			return
		}
		if (action === 'remove') {
			const confirmed = await signals.showConfirmDialog({
				title: 'Remove item',
				message: 'Remove this item from the list?',
				confirmLabel: 'Remove',
				variant: 'danger',
			})
			if (!confirmed) return
		}
		setBusy(true)
		const result = await runListItemAction(apiBase, item, action)
		if (result.success) {
			// Stay disabled: the page's indices are stale until the reload shows the new list.
			window.location.reload()
			return
		}
		setBusy(false)
		signals.showToast(result.error ?? 'The list was not changed', 'error')
	}

	const size = window.matchMedia?.('(pointer: coarse)').matches ? TOUCH_SIZE : SIZE
	const { top, left } = itemBarPosition(rect, signals.sectionControls.value, size, { width: window.innerWidth, height: window.innerHeight })
	const disabled = (action: ListItemAction) =>
		busy || (action === 'up' && position.index === 0) || (action === 'down' && position.index === position.count - 1)

	return (
		<>
			{/* Which item the toolbar is for, also where it lies over the next one. Two tones, for a light item and a dark one. */}
			<div
				data-cms-ui
				class="pointer-events-none fixed"
				style={{
					top: `${rect.top}px`,
					left: `${rect.left}px`,
					width: `${rect.width}px`,
					height: `${rect.height}px`,
					zIndex: Z_INDEX.HIGHLIGHT,
					boxShadow: 'inset 0 0 0 1px var(--color-cms-dark), inset 0 0 0 2px white',
				}}
			/>
			<div
				ref={toolbarRef}
				data-cms-ui
				class="fixed flex items-center gap-0.5 rounded-cms-pill bg-cms-dark px-1 shadow-lg"
				style={{ top: `${top}px`, left: `${left}px`, height: `${size.height}px`, zIndex: Z_INDEX.SELECTION }}
			>
				{ACTIONS.map(({ action, label, icon }) => (
					<button
						key={action}
						type="button"
						title={label}
						aria-label={label}
						disabled={disabled(action)}
						onClick={({ detail }) => {
							// The tap that selected the item ends on a button when the toolbar appears under the finger.
							// A click without a press, from a keyboard or an assistive tool, has no `detail`.
							if (isPressedRef.current || detail === 0) run(action)
						}}
						class="flex h-6 w-7 items-center justify-center rounded-cms-pill text-white/80 hover:bg-white/15 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default pointer-coarse:h-10 pointer-coarse:w-10"
					>
						<svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
							<path d={icon} />
						</svg>
					</button>
				))}
			</div>
		</>
	)
}
