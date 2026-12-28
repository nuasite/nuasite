import { useCallback, useMemo } from 'preact/hooks'
import { ADDRESS_REFUSED, isAllowedAddress } from '../../link-address.ts'
import { CSS, Z_INDEX } from '../constants.ts'
import { removeLink, setLinkUrl } from '../list-editing.ts'
import * as signals from '../signals.ts'
import { STRINGS } from '../strings.ts'
import { LinkEditPopover } from './link-edit-popover.tsx'

const WIDTH = 380
const MARGIN = 8

/** Where a link in a list edited as a whole leads: it is a part of the list's text, so its URL is saved with that. */
export function ListLinkEditor() {
	const target = signals.listLinkEditor.value
	const pages = signals.manifest.value.pages
	const suggestions = useMemo(
		() => (pages ?? []).map(({ pathname, title }) => ({ value: pathname, label: title || pathname, description: title ? pathname : undefined })),
		[pages],
	)
	const close = useCallback(() => {
		signals.listLinkEditor.value = null
	}, [])
	// A page update can have replaced the link meanwhile.
	const refusalOf = useCallback((url: string) => {
		if (!target?.link.isConnected) return STRINGS.editor.linkReplaced
		return url === target.link.getAttribute('href') || isAllowedAddress(url) ? null : ADDRESS_REFUSED
	}, [target])
	const change = useCallback((edit: (link: HTMLElement) => void) => {
		close()
		const list = target?.link.closest<HTMLElement>(`[${CSS.ID_ATTRIBUTE}]`)
		if (!target?.link.isConnected || !list) {
			signals.showToast(STRINGS.editor.linkReplaced, 'info')
			return
		}
		signals.setCurrentEditingId(list.getAttribute(CSS.ID_ATTRIBUTE))
		edit(target.link)
		list.dispatchEvent(new Event('input', { bubbles: true }))
	}, [target, close])

	if (!target) return null
	const width = Math.min(WIDTH, window.innerWidth - 2 * MARGIN)
	return (
		<div
			data-cms-ui
			class="fixed bg-cms-dark border border-white/10 shadow-[0_8px_32px_rgba(0,0,0,0.4)] rounded-cms-lg px-3"
			style={{
				top: `${Math.max(MARGIN, Math.min(target.rect.bottom + MARGIN, window.innerHeight - 64))}px`,
				left: `${Math.max(MARGIN, Math.min(target.rect.left, window.innerWidth - width - MARGIN))}px`,
				width: `${width}px`,
				zIndex: Z_INDEX.MODAL,
				fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif',
			}}
		>
			<LinkEditPopover
				inline
				initialUrl={target.link.getAttribute('href') ?? ''}
				suggestions={suggestions}
				onApply={url => change(link => setLinkUrl(link, url))}
				onRemove={() => change(removeLink)}
				refusalOf={refusalOf}
				onClose={close}
			/>
		</div>
	)
}
