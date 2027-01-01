import type { PendingImageChange } from './types.ts'

type ImageEdit = Pick<PendingImageChange, 'originalSrc' | 'newSrc'>

/**
 * Show `src` in the image, with the `srcset` of the original when it is the original. An upload next to an entry is named
 * from the entry (`./photo.jpg`), which the page cannot load: what was rendered stays until the save renders the new one.
 */
export function showImageSrc(
	element: HTMLImageElement,
	src: string,
	original: Pick<PendingImageChange, 'originalSrc' | 'originalSrcSet'> | undefined,
): void {
	// A page can name its own image that way too.
	const shown = src.startsWith('./') && original ? original.originalSrc : src
	element.src = shown
	// The browser prefers `srcset`, which names the original image.
	if (shown !== original?.originalSrc) element.removeAttribute('srcset')
	else if (original.originalSrcSet) element.setAttribute('srcset', original.originalSrcSet)
}

/** Whether the page renders what the edit made. An upload next to an entry is rendered under a URL that holds its file name. */
export function rendersImageEdit(src: string | null, { originalSrc, newSrc }: ImageEdit): boolean {
	if (src === newSrc) return true
	if (!src || !newSrc.startsWith('./') || src === originalSrc) return false
	// An image endpoint takes the path as a parameter, where a name encoded in the path is encoded twice.
	return [src, decoded(src), decoded(decoded(src))].some(url => url.includes(newSrc.slice(newSrc.lastIndexOf('/'))))
}

function decoded(url: string): string {
	try {
		return decodeURIComponent(url)
	} catch {
		return url
	}
}
