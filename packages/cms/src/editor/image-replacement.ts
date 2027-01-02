import { CSS } from './constants.ts'
import { recordChange } from './history.ts'
import { getAstroUploadContextForCmsId } from './manifest.ts'
import { showImageSrc } from './shown-image.ts'
import * as signals from './signals.ts'
import { saveImageEditsToStorage } from './storage.ts'
import { STRINGS } from './strings.ts'
import type { PendingImageChange } from './types.ts'

function trackedChange(element: HTMLImageElement, cmsId: string): PendingImageChange {
	const tracked = signals.getPendingImageChange(cmsId)
	if (tracked) return tracked
	const src = element.getAttribute('src') ?? element.src
	return {
		element,
		originalSrc: src,
		newSrc: src,
		originalAlt: element.alt,
		newAlt: element.alt,
		originalSrcSet: element.getAttribute('srcset') ?? '',
		isDirty: false,
	}
}

/**
 * Let the person pick another image for `element` in the media library: the way both of a click on the image and of
 * the overlay shown over it.
 *
 * The alt stays: it describes this use of the image, and the dialog has no field to show a new one in.
 */
export function pickImageReplacement(element: HTMLImageElement, cmsId: string, onReplaced?: () => void): void {
	// The overlay lies over a locked image as well. A click on the image itself has it looked up once more.
	if (!signals.manifest.value.entries[cmsId]?.sourcePath) {
		if (element.hasAttribute(CSS.LOCKED_ATTRIBUTE)) element.click()
		else signals.showToast(STRINGS.editor.lockedImage, 'error')
		return
	}
	// An image of a collection's astroImage field is uploaded to the entry's directory, for Astro's asset pipeline to resize it.
	const uploadContext = getAstroUploadContextForCmsId(signals.manifest.value, cmsId)
	signals.openMediaLibraryWithCallback((url: string) => {
		const change = trackedChange(element, cmsId)
		if (url === change.newSrc) return
		recordChange({ type: 'image', cmsId, element, previousSrc: change.newSrc, currentSrc: url })
		showImageSrc(element, url, change)
		signals.setPendingImageChange(cmsId, { ...change, newSrc: url, isDirty: url !== change.originalSrc })
		saveImageEditsToStorage(signals.pendingImageChanges.value)
		onReplaced?.()
	}, uploadContext)
}
