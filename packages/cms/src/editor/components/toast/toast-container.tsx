import { Z_INDEX } from '../../constants.ts'
import { Toast } from './toast.tsx'
import type { ToastMessage } from './types.ts'

export interface ToastContainerProps {
	toasts: ToastMessage[]
	onRemove: (id: string) => void
}

export const ToastContainer = ({ toasts, onRemove }: ToastContainerProps) => {
	// Centred by margins: placed from the middle of the screen, a toast could take only half of a phone's width.
	return (
		<div
			style={{ zIndex: Z_INDEX.TOAST }}
			class="fixed inset-x-4 mx-auto bottom-28 w-fit flex flex-col gap-2 items-center"
		>
			{toasts.map(toast => <Toast key={toast.id} {...toast} onRemove={onRemove} />)}
		</div>
	)
}
