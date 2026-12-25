export type ToastType = 'info' | 'success' | 'error'

export interface ToastMessage {
	id: string
	message: string
	type: ToastType
	/** A text the person would lose otherwise, shown to be copied. The toast stays until dismissed. */
	copyText?: string
}
