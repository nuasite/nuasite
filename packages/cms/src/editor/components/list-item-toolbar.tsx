import { useEffect, useRef, useState } from 'preact/hooks'
import { Z_INDEX } from '../constants.ts'
import { type ListItemAction, listItemPosition, runListItemAction } from '../editor.ts'
import { useHideWhenMoved } from '../hooks/utils.ts'
import * as signals from '../signals.ts'
import { SECTION_BAR, sectionBarPosition } from './section-tools.tsx'

/** Size of the toolbar, so it can sit right above the item without a gap the pointer crosses; a finger needs larger buttons. */
const SIZE = { width: 126, height: 30 }
const TOUCH_SIZE = { width: 174, height: 46 }

/** The least space between the toolbar and the edge of the screen or the toolbar of the section. */
const GAP = 4

/**
 * Where the toolbar of an item at `item` is: above its right corner, in view for as long as any of the item is,
 * and below the toolbar of the `section` the item is in where the two would meet, which would cover it.
 */
export function itemBarPosition(item: DOMRect, section: DOMRect | null, size: typeof SIZE, screenWidth: number): { top: number; left: number } {
	const left = Math.max(Math.min(item.right - size.width, screenWidth - size.width - GAP), GAP)
	const sectionBar = section && sectionBarPosition(section)
	const isInItsWay = sectionBar && left < sectionBar.left + SECTION_BAR.width
	return { top: Math.max(item.top - size.height, isInItsWay ? sectionBar.top + SECTION_BAR.height + GAP : GAP), left }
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

	useEffect(() => {
		if (!visible) {
			itemRef.current = null
			setItem(null)
			return
		}
		const onOver = (event: MouseEvent) => {
			if (toolbarRef.current && event.composedPath().includes(toolbarRef.current)) return
			const target = event.target
			const nearest = target instanceof Element ? target.closest<HTMLElement>('[data-nua-item]') : null
			// A section of a page has controls of its own (`SectionTools`).
			const next = nearest?.hasAttribute('data-nua-section') ? null : nearest
			itemRef.current = next
			setItem(next)
			setRect(next ? next.getBoundingClientRect() : null)
		}
		const onMove = () => setRect(itemRef.current ? itemRef.current.getBoundingClientRect() : null)
		// A touch on plain text or a background gives no mouse event on every phone.
		const selecting = ['mouseover', 'pointerdown'] as const
		selecting.forEach(type => document.addEventListener(type, onOver))
		window.addEventListener('scroll', onMove, true)
		window.addEventListener('resize', onMove)
		return () => {
			selecting.forEach(type => document.removeEventListener(type, onOver))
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
	const section = item.closest('[data-nua-section]')?.getBoundingClientRect() ?? null
	const { top, left } = itemBarPosition(rect, section, size, window.innerWidth)
	const disabled = (action: ListItemAction) =>
		busy || (action === 'up' && position.index === 0) || (action === 'down' && position.index === position.count - 1)

	return (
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
					onClick={() => run(action)}
					class="flex h-6 w-7 items-center justify-center rounded-cms-pill text-white/80 hover:bg-white/15 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default pointer-coarse:h-10 pointer-coarse:w-10"
				>
					<svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
						<path d={icon} />
					</svg>
				</button>
			))}
		</div>
	)
}
