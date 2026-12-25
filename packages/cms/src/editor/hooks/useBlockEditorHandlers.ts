import { useCallback, useState } from 'preact/hooks'
import { getComponentElements, seenComponent } from '../component-elements.ts'
import { logDebug } from '../dom.ts'
import * as signals from '../signals.ts'
import { STRINGS } from '../strings.ts'
import type { CmsConfig, InsertPosition } from '../types.ts'

/** Collapse a DOM element with a smooth height transition */
function collapseElement(el: Element) {
	const htmlEl = el as HTMLElement
	htmlEl.style.overflow = 'hidden'
	htmlEl.style.height = `${htmlEl.offsetHeight}px`
	htmlEl.style.transition = 'height 0.3s ease, opacity 0.3s ease'
	// Force reflow before changing values
	void htmlEl.offsetHeight
	htmlEl.style.height = '0'
	htmlEl.style.opacity = '0'
}

export interface BlockEditorHandlersOptions {
	config: CmsConfig
	showToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

/**
 * Hook providing block editor handlers for the CMS editor.
 * Uses signals directly for state management.
 */
export function useBlockEditorHandlers({
	config,
	showToast,
}: BlockEditorHandlersOptions) {
	const [blockEditorCursor, setBlockEditorCursor] = useState<{ x: number; y: number } | null>(null)

	/**
	 * Open block editor for a component, or deselect if already selected
	 */
	const handleComponentSelect = useCallback(
		(componentId: string, cursor: { x: number; y: number }) => {
			// Toggle: clicking the same component deselects it
			if (signals.currentComponentId.value === componentId) {
				signals.setCurrentComponentId(null)
				signals.setBlockEditorOpen(false)
				setBlockEditorCursor(null)
				return
			}
			signals.setCurrentComponentId(componentId)
			signals.setBlockEditorOpen(true)
			setBlockEditorCursor(cursor)
		},
		[],
	)

	/**
	 * Close block editor
	 */
	const handleBlockEditorClose = useCallback(() => {
		signals.setBlockEditorOpen(false)
		signals.setCurrentComponentId(null)
		setBlockEditorCursor(null)
	}, [])

	/**
	 * Update component props
	 */
	const handleUpdateProps = useCallback(
		(componentId: string, props: Record<string, any>) => {
			logDebug(config.debug, 'Update props for component:', componentId, props)
			// TODO: Implement prop update logic - this will require server-side file modification
			showToast(STRINGS.block.propsPreviewOnly, 'info')
		},
		[config.debug, showToast],
	)

	/**
	 * Insert a new component (or add array item if array-rendered)
	 */
	const handleInsertComponent = useCallback(
		async (
			position: InsertPosition,
			referenceComponentId: string,
			componentName: string,
			props: Record<string, any>,
		) => {
			logDebug(
				config.debug,
				'Insert component:',
				componentName,
				position,
				referenceComponentId,
				'props:',
				props,
			)

			// Check if this is an array-rendered component
			const currentManifest = signals.manifest.value
			const arrayMode = currentManifest.components[referenceComponentId]?.placement === 'array-item'

			// Clone the existing mock preview before the block editor unmounts and removes it
			const existingMock = document.querySelector('[data-cms-preview-mock]') as HTMLElement | null
			let previewEl: HTMLElement | null = null
			if (existingMock) {
				previewEl = existingMock.cloneNode(true) as HTMLElement
				previewEl.removeAttribute('data-cms-preview-mock')
				previewEl.style.outline = 'none'
				previewEl.style.outlineOffset = ''
				previewEl.style.opacity = '1'
				existingMock.parentNode?.insertBefore(previewEl, existingMock.nextSibling)
			}

			try {
				if (arrayMode) {
					// Route to array-item endpoint
					const response = await fetch(`${config.apiBase}/add-array-item`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						credentials: 'include',
						body: JSON.stringify({
							referenceComponentId,
							...seenComponent(referenceComponentId),
							position,
							props,
							meta: {
								source: 'inline-editor',
								url: window.location.href,
							},
						}),
					})

					if (!response.ok) {
						const error = await response.text()
						throw new Error(error || 'Failed to add array item')
					}

					showToast(STRINGS.block.insertItem(position), 'success')
				} else {
					// Standard component insertion
					const response = await fetch(`${config.apiBase}/insert-component`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						credentials: 'include',
						body: JSON.stringify({
							position,
							referenceComponentId,
							...seenComponent(referenceComponentId),
							componentName,
							props,
							meta: {
								source: 'inline-editor',
								url: window.location.href,
							},
						}),
					})

					if (!response.ok) {
						const error = await response.text()
						throw new Error(error || 'Failed to insert component')
					}

					showToast(STRINGS.block.insertComponent(componentName, position), 'success')
				}
			} catch (error) {
				console.error('[CMS] Failed to insert component:', error)

				// Remove the preview on failure
				previewEl?.remove()

				showToast(arrayMode ? STRINGS.block.insertItemFailed : STRINGS.block.insertComponentFailed, 'error')
			}
		},
		[config.apiBase, config.debug, config, showToast],
	)

	/**
	 * Remove a block/component (or remove array item if array-rendered)
	 */
	const handleRemoveBlock = useCallback(
		async (componentId: string) => {
			logDebug(config.debug, 'Remove block:', componentId)

			// Check if this is an array-rendered component
			const currentManifest = signals.manifest.value
			const arrayMode = currentManifest.components[componentId]?.placement === 'array-item'

			// Find the component's elements in the DOM
			const componentEls = getComponentElements(componentId)

			// Dim the component while the API call is in progress
			for (const el of componentEls) {
				el.style.opacity = '0.4'
				el.style.pointerEvents = 'none'
			}

			try {
				const endpoint = arrayMode ? 'remove-array-item' : 'remove-component'
				const response = await fetch(`${config.apiBase}/${endpoint}`, {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					credentials: 'include',
					body: JSON.stringify({
						componentId,
						...seenComponent(componentId),
						meta: {
							source: 'inline-editor',
							url: window.location.href,
						},
					}),
				})

				if (!response.ok) {
					const error = await response.text()
					throw new Error(error || `Failed to ${arrayMode ? 'remove item' : 'remove component'}`)
				}

				showToast(arrayMode ? STRINGS.block.removeItem : STRINGS.block.removeComponent, 'success')

				// Visually collapse and hide the component until HMR refreshes the page
				componentEls.forEach(collapseElement)
			} catch (error) {
				console.error('[CMS] Failed to remove component:', error)
				showToast(arrayMode ? STRINGS.block.removeItemFailed : STRINGS.block.removeComponentFailed, 'error')

				// Restore the component's appearance on failure
				for (const el of componentEls) {
					el.style.opacity = ''
					el.style.pointerEvents = ''
				}
			}
		},
		[config.apiBase, config.debug, config, showToast],
	)

	return {
		blockEditorCursor,
		handleComponentSelect,
		handleBlockEditorClose,
		handleUpdateProps,
		handleInsertComponent,
		handleRemoveBlock,
	}
}
