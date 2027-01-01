import type { PendingImageChange } from './types.ts'

/** An upload next to an entry is named from the entry (`./photo.jpg`), which means nothing to the page. */
const isEntryRelative = (src: string) => src.startsWith('./')

/**
 * Show `src` in the image. In place of one the page cannot load it shows what was rendered, until the save renders the
 * new image.
 */
export function showImageSrc(
	element: HTMLImageElement,
	src: string,
	isReplacement: boolean,
	original: Pick<PendingImageChange, 'originalSrc' | 'originalSrcSet'> | undefined,
): void {
	const isShowable = !isEntryRelative(src)
	const shown = isShowable ? src : original?.originalSrc
	if (!shown || isEntryRelative(shown)) return
	element.src = shown
	// The browser prefers `srcset`, which names the original image.
	if (isReplacement && isShowable) element.removeAttribute('srcset')
	else if (original?.originalSrcSet) element.setAttribute('srcset', original.originalSrcSet)
}
