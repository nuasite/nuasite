import { useEffect, useRef, useState } from 'preact/hooks'
import { Z_INDEX } from '../constants.ts'
import { type ListItemAction, listItemPosition, runListItemAction } from '../editor.ts'
import { useHideWhenMoved } from '../hooks/utils.ts'
import * as signals from '../signals.ts'

/** Height of the toolbar, so it can sit right above the item without a gap the pointer crosses. */
const HEIGHT = 30

const ACTIONS: Array<{ action: ListItemAction; label: string; icon: string }> = [
	{ action: 'up', label: 'Move up', icon: 'M12 19V5M5 12l7-7 7 7' },
	{ action: 'down', label: 'Move down', icon: 'M12 5v14M19 12l-7 7-7-7' },
	{ action: 'duplicate', label: 'Duplicate', icon: 'M8 8h11v11H8zM5 16V5h11' },
	{ action: 'remove', label: 'Remove', icon: 'M6 6l12 12M18 6L6 18' },
]

/**
 * Item controls for a list the page marks with `data-nua-list`: hovering an item (`data-nua-item`)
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
		document.addEventListener('mouseover', onOver)
		window.addEventListener('scroll', onMove, true)
		window.addEventListener('resize', onMove)
		return () => {
			document.removeEventListener('mouseover', onOver)
			window.removeEventListener('scroll', onMove, true)
			window.removeEventListener('resize', onMove)
		}
	}, [visible])

	useHideWhenMoved(item, rect, () => {
		itemRef.current = null
		setItem(null)
	})

	const position = item ? listItemPosition(item) : null
	if (!visible || !item || !rect || !position) return null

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

	const top = rect.top >= HEIGHT ? rect.top - HEIGHT : rect.top
	const disabled = (action: ListItemAction) =>
		busy || (action === 'up' && position.index === 0) || (action === 'down' && position.index === position.count - 1)

	return (
		<div
			ref={toolbarRef}
			data-cms-ui
			class="fixed flex items-center gap-0.5 rounded-cms-pill bg-cms-dark px-1 shadow-lg"
			style={{ top: `${top}px`, left: `${Math.max(rect.right - 4 * 28 - 8, 4)}px`, height: `${HEIGHT}px`, zIndex: Z_INDEX.SELECTION }}
		>
			{ACTIONS.map(({ action, label, icon }) => (
				<button
					key={action}
					type="button"
					title={label}
					aria-label={label}
					disabled={disabled(action)}
					onClick={() => run(action)}
					class="flex h-6 w-7 items-center justify-center rounded-cms-pill text-white/80 hover:bg-white/15 hover:text-white disabled:opacity-30 disabled:hover:bg-transparent cursor-pointer disabled:cursor-default"
				>
					<svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
						<path d={icon} />
					</svg>
				</button>
			))}
		</div>
	)
}
