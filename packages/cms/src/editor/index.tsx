import { render } from 'preact'
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import type { CmsElementDeselectedMessage, CmsElementSelectedMessage, CmsInboundMessage, CmsSaveResultMessage } from '../types.ts'
import { AttributeEditor } from './components/attribute-editor.tsx'
import { BgImageOverlay } from './components/bg-image-overlay.tsx'
import { BlockEditor } from './components/block-editor.tsx'
import { CollectionsBrowser } from './components/collections-browser.tsx'
import { ColorToolbar } from './components/color-toolbar.tsx'
import { ConfirmDialog } from './components/confirm-dialog.tsx'
import { CreatePageModal } from './components/create-page-modal.tsx'
import { DeletePageDialog } from './components/delete-page-dialog.tsx'
import { EditableHighlights } from './components/editable-highlights.tsx'
import { ErrorBoundary } from './components/error-boundary.tsx'
import { ImageOverlay } from './components/image-overlay.tsx'
import { ListItemToolbar } from './components/list-item-toolbar.tsx'
import { ListLinkEditor } from './components/list-link-editor.tsx'
import { MarkdownEditorOverlay } from './components/markdown-editor-overlay.tsx'
import { MediaLibrary } from './components/media-library.tsx'
import { Outline } from './components/outline.tsx'
import { PlainTextChip } from './components/plain-text-chip.tsx'
import { RedirectCountdown } from './components/redirect-countdown.tsx'
import { RedirectsManager } from './components/redirects-manager.tsx'
import { ReferencePicker } from './components/reference-picker.tsx'
import { SectionTools } from './components/section-tools.tsx'
import { SelectionHighlight } from './components/selection-highlight.tsx'
import { SeoEditor } from './components/seo-editor.tsx'
import { TextStyleToolbar } from './components/text-style-toolbar.tsx'
import { ToastContainer } from './components/toast/toast-container.tsx'
import { Toolbar } from './components/toolbar.tsx'
import { getConfig } from './config.ts'
import { CSS, Z_INDEX } from './constants.ts'
import { disableAllInteractiveElements, enableAllInteractiveElements, logDebug } from './dom.ts'
import { discardAllChanges, handleColorChange, handlePageChange, saveAllChanges, startEditMode, stopEditMode, toggleShowOriginal } from './editor.ts'
import { canRedo, canUndo, performRedo, performUndo } from './history.ts'
import {
	useBgImageHoverDetection,
	useBlockEditorHandlers,
	useComponentClickHandler,
	useElementDetection,
	useImageHoverDetection,
	useTextSelection,
	useTooltipState,
} from './hooks/index.ts'
import { handleHostFormMessage, isHostFormMessage, isHostFormRunning } from './host-forms.ts'
import {
	buildEditorState,
	buildPageNavigatedMessage,
	buildReadyMessage,
	buildSelectedElement,
	buildStateChangedMessage,
	hasHost,
	HOST_CAPABILITIES,
	HOST_WAIT_MS,
	type HostState,
	isFromHost,
	postToParent,
	showsToolbar,
} from './post-message.ts'
import { notePageShown } from './shown-page.ts'
import {
	openCollectionsBrowser,
	openCurrentPageEntry,
	openSeoEditor,
	selectBrowserCollection,
	setMediaLibraryOpen,
	toggleShowEditableHighlights,
	updateSettings,
} from './signals.ts'
import * as signals from './signals.ts'
import { hasAnyMarkdownDraft, hasPendingEntryNavigation, loadEditingState, loadSettingsFromStorage, saveSettingsToStorage } from './storage.ts'
import { STRINGS } from './strings.ts'
import CMS_STYLES from './styles.css?inline'
import { applyTheme, generateCSSVariables, isThemePreset, resolveTheme, sanitizeThemeConfig } from './themes.ts'

/** Inline CSS values for Tailwind text style classes (for preview before save) */
const TEXT_STYLE_INLINE_CSS: Record<string, Record<string, string>> = {
	'font-normal': { fontWeight: '400' },
	'font-medium': { fontWeight: '500' },
	'font-semibold': { fontWeight: '600' },
	'font-bold': { fontWeight: '700' },
	'italic': { fontStyle: 'italic' },
	'not-italic': { fontStyle: 'normal' },
	'underline': { textDecoration: 'underline' },
	'line-through': { textDecoration: 'line-through' },
	'no-underline': { textDecoration: 'none' },
	'text-xs': { fontSize: '0.75rem', lineHeight: '1rem' },
	'text-sm': { fontSize: '0.875rem', lineHeight: '1.25rem' },
	'text-base': { fontSize: '1rem', lineHeight: '1.5rem' },
	'text-lg': { fontSize: '1.125rem', lineHeight: '1.75rem' },
	'text-xl': { fontSize: '1.25rem', lineHeight: '1.75rem' },
	'text-2xl': { fontSize: '1.5rem', lineHeight: '2rem' },
	'text-3xl': { fontSize: '1.875rem', lineHeight: '2.25rem' },
}

const CmsUI = () => {
	const config = signals.config.value
	const outlineState = useElementDetection()
	const imageHoverState = useImageHoverDetection()
	const bgImageHoverState = useBgImageHoverDetection()
	const textSelectionState = useTextSelection()
	const { tooltipState, showTooltipForElement, hideTooltip } = useTooltipState()
	const updateUI = useCallback(() => {
		showTooltipForElement()
	}, [showTooltipForElement])

	// Load settings from localStorage on mount
	useEffect(() => {
		const savedSettings = loadSettingsFromStorage()
		if (savedSettings) {
			updateSettings(savedSettings)
		}
	}, [])

	// Fetch manifest on mount so toolbar has collection/SEO data before edit mode
	useEffect(() => {
		notePageShown()
		signals.loadManifest().catch(() => {})
	}, [])

	// Start over on the new page of a View Transitions navigation (astro:after-swap)
	useEffect(() => {
		const onNavigation = () => {
			// The picked element went with the old page.
			signals.setSelectModeElement(null)
			postToParent({ type: 'cms-page-navigated', page: { pathname: window.location.pathname } })
			handlePageChange(signals.config.value, updateUI)
		}
		document.addEventListener('astro:after-swap', onNavigation)
		return () => document.removeEventListener('astro:after-swap', onNavigation)
	}, [updateUI])

	// Auto-restore edit mode if it was active before a page refresh (e.g. after save triggers HMR)
	useEffect(() => {
		if (loadEditingState() && !signals.isEditing.value && signals.isInlineEditingEnabled.value) {
			startEditMode(config, updateUI)
		}
	}, [config, updateUI])

	// A host can switch inline editing off, or take over entry editing, after the widget started —
	// the features arrive by postMessage once `cms-ready` is out, by which time an edit mode or a
	// markdown draft may already have been restored. Hand over or close what the widget may no
	// longer show.
	const inlineEditingEnabled = signals.isInlineEditingEnabled.value
	const entriesInParent = signals.opensEntriesInParent.value
	useEffect(() => {
		if (entriesInParent) signals.handOverMarkdownEditor()
		if (!inlineEditingEnabled) {
			if (signals.isEditing.value) stopEditMode(updateUI)
			signals.resetMarkdownEditorState()
			signals.resetCreatePageState()
			signals.resetDeletePageState()
			signals.resetMediaLibraryState()
			signals.closeSeoEditor()
			signals.closeRedirectsManager()
			signals.closeCollectionsBrowser()
		} else if (entriesInParent && signals.isEditing.value) {
			// An edit mode restored before the features arrived wired entry fields for inline
			// editing; set it up again so they are handed to the host.
			stopEditMode(updateUI)
			startEditMode(signals.config.value, updateUI)
		}
	}, [inlineEditingEnabled, entriesInParent, updateUI])

	// Waits for the manifest before opening — currentPageCollection depends on it.
	const draftAutoOpenedRef = useRef(false)
	const manifestState = signals.manifest.value
	useEffect(() => {
		if (draftAutoOpenedRef.current) return
		if (!signals.isInlineEditingEnabled.value && !signals.opensEntriesInParent.value) return
		if (!hasPendingEntryNavigation() && !hasAnyMarkdownDraft()) return
		const hasCollections = manifestState.collections && Object.keys(manifestState.collections).length > 0
		if (!hasCollections) return
		draftAutoOpenedRef.current = true
		signals.restoreCurrentPageEntry()
	}, [manifestState])

	// Send select-mode click selection to parent window via postMessage
	const prevSelectModeRef = useRef<string | null>(null)
	useEffect(() => {
		const selected = signals.selectModeElement.value
		const id = selected?.id ?? null
		if (id === prevSelectModeRef.current) return
		prevSelectModeRef.current = id

		if (selected) {
			const manifestData = signals.manifest.value
			const isComponent = selected.type === 'component'
			const cmsId = isComponent ? null : selected.id
			const componentId = isComponent ? selected.id : selected.element.getAttribute('data-cms-component-id') ?? undefined
			const entry = cmsId ? manifestData.entries[cmsId] : undefined
			const instance = componentId ? manifestData.components?.[componentId] : undefined
			const rect = selected.element.getBoundingClientRect()

			const msg: CmsElementSelectedMessage = {
				type: 'cms-element-selected',
				element: buildSelectedElement({
					cmsId,
					isComponent,
					componentName: isComponent ? selected.label : undefined,
					componentId,
					tagName: selected.element.tagName.toLowerCase(),
					rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
					entry,
					instance,
				}),
			}
			postToParent(msg)
		} else {
			const msg: CmsElementDeselectedMessage = { type: 'cms-element-deselected' }
			postToParent(msg)
		}
	})

	// Say hello to the host at once, before the manifest loads, so it can send its features (and
	// hide the toolbar) before the toolbar would show. A framed editor with origins listed waits for
	// a message from one of them (`showsToolbar`); if none comes in time, the parent is not a host.
	const [hostState, setHostState] = useState<HostState>(() => hasHost() ? 'pending' : 'none')
	useEffect(() => {
		postToParent({ type: 'cms-hello', capabilities: [...HOST_CAPABILITIES] })
		if (!hasHost()) return
		const timer = setTimeout(() => setHostState(state => state === 'pending' ? 'none' : state), HOST_WAIT_MS)
		return () => clearTimeout(timer)
	}, [])

	// Send cms-ready when the manifest first loads, cms-page-navigated when it loads for another page.
	// A reload for the same page (edit mode, the markdown editor) is no navigation: a host clears
	// the user's selection on it.
	const announcedPathnameRef = useRef<string | null>(null)
	const loadedManifest = signals.manifest.value
	useEffect(() => {
		// Only fire when manifest has entries (i.e. actually loaded)
		if (Object.keys(loadedManifest.entries).length === 0) return
		const pathname = window.location.pathname
		if (pathname === announcedPathnameRef.current) return

		const isFirst = announcedPathnameRef.current === null
		announcedPathnameRef.current = pathname
		postToParent(isFirst ? buildReadyMessage(loadedManifest, pathname) : buildPageNavigatedMessage(loadedManifest, pathname))
	}, [loadedManifest])

	// Send cms-state-changed when editor state changes. Read in render, so a change re-renders.
	const isSelecting = signals.isSelectMode.value
	const highlightsVisible = signals.showEditableHighlights.value
	const canCreatePage = signals.canCreatePage.value
	const canDeletePage = signals.canDeletePage.value
	const hasSeo = signals.hasSeoEditor.value
	const isDialogOpen = signals.isEditorOverlayOpen.value
	const prevStateRef = useRef<string>('')
	useEffect(() => {
		const state = buildEditorState({
			isEditing: signals.isEditing.value,
			dirtyCount: {
				text: signals.dirtyChangesCount.value,
				image: signals.dirtyImageChangesCount.value,
				color: signals.dirtyColorChangesCount.value,
				bgImage: signals.dirtyBgImageChangesCount.value,
				attribute: signals.dirtyAttributeChangesCount.value,
				seo: signals.dirtySeoChangesCount.value,
				total: signals.totalDirtyCount.value,
			},
			canUndo: canUndo.value,
			canRedo: canRedo.value,
			isSelecting,
			highlightsVisible,
			canCreatePage,
			canDeletePage,
			hasSeo,
			isDialogOpen,
		})

		const key = JSON.stringify(state)
		if (key === prevStateRef.current) return
		prevStateRef.current = key

		postToParent(buildStateChangedMessage(state))
	})

	const {
		blockEditorCursor,
		handleComponentSelect,
		handleBlockEditorClose,
		handleUpdateProps,
		handleInsertComponent,
		handleRemoveBlock,
	} = useBlockEditorHandlers({
		config,
		showToast: signals.showToast,
	})

	useComponentClickHandler({
		onComponentSelect: handleComponentSelect,
		onComponentDeselect: handleBlockEditorClose,
	})

	// Listen for inbound messages from the host: the parent window, on a configured host origin.
	useEffect(() => {
		const handleMessage = (ev: MessageEvent) => {
			if (!isFromHost(ev)) return
			const msg = ev.data as CmsInboundMessage
			if (!msg || typeof msg.type !== 'string') return
			// A message from a listed origin: the parent is the host, and may hide the toolbar.
			setHostState('confirmed')

			if (msg.type === 'cms-deselect-element') {
				handleBlockEditorClose()
				signals.setSelectModeElement(null)
			} else if (msg.type === 'cms-set-features') {
				signals.setFeatures(msg.features)
			} else if (msg.type === 'cms-open-redirects') {
				// As from the toolbar: not without editing, and not over an open editor, panel or dialog,
				// whose unsaved work the modal would cover or reset.
				if (signals.isInlineEditingEnabled.value && !signals.isEditorOverlayOpen.value) signals.openRedirectsManager()
			} else if (msg.type === 'cms-open-create-page' || msg.type === 'cms-open-delete-page' || msg.type === 'cms-open-seo') {
				// Only what the toolbar's menu would offer here (the flags in `cms-state-changed`), not
				// over an open editor, panel or dialog (opening one again would reset its form, or a
				// running delete), and not while a save writes the page a dialog would change.
				if (signals.isEditorOverlayOpen.value || signals.isSaving.value) return
				if (msg.type === 'cms-open-create-page') {
					if (signals.canCreatePage.value) signals.setCreatePageOpen(true)
				} else if (msg.type === 'cms-open-delete-page') {
					if (signals.canDeletePage.value) signals.openDeletePageDialog({ pathname: window.location.pathname })
				} else if (signals.hasSeoEditor.value) {
					signals.openSeoEditor()
				}
			} else if (msg.type === 'cms-set-highlights') {
				if (typeof msg.visible !== 'boolean' || msg.visible === signals.showEditableHighlights.value) return
				signals.setShowEditableHighlights(msg.visible)
				saveSettingsToStorage(signals.settings.value)
			} else if (msg.type === 'cms-next-change') {
				// As the toolbar's arrow, which is not shown during a save or while comparing.
				if (!signals.isSaving.value && !signals.showingOriginal.value) signals.navigateToNextChange()
			}
		}

		window.addEventListener('message', handleMessage)
		return () => window.removeEventListener('message', handleMessage)
	}, [handleBlockEditorClose])

	// Editor control handlers
	const handleEditToggle = useCallback(async () => {
		if (signals.isEditing.value) {
			hideTooltip()
			stopEditMode(updateUI)
		} else if (signals.currentPageCollection.value && !signals.opensEntriesInParent.value) {
			// An entry's page opens the markdown editor — unless the host edits entries: then the
			// page is edited inline like any other, and its entry's fields are handed to the host.
			await openCurrentPageEntry()
		} else if (signals.isInlineEditingEnabled.value) {
			signals.isSelectMode.value = false
			await startEditMode(config, updateUI)
		}
	}, [config, updateUI, hideTooltip])

	const handleCompare = useCallback(() => {
		toggleShowOriginal(config, updateUI)
	}, [config, updateUI])

	// `notify` is off when the host asked: it shows its own notice from `cms-save-result` and
	// `cms-state-changed`, so the editor's toast would say the same thing twice.
	const saveChanges = useCallback(async (notify: boolean): Promise<CmsSaveResultMessage> => {
		try {
			const result = await saveAllChanges(config, updateUI)
			if (notify && result.success) {
				signals.showToast(STRINGS.save.success(result.updated), 'success')
			} else if (notify && result.errors) {
				const details = result.errors.map(e => e.error).join('; ')
				signals.showToast(STRINGS.save.failed(details), 'error')
			}
			const errors = result.errors?.map(e => e.error)
			return { type: 'cms-save-result', success: result.success, updated: result.updated, ...(errors?.length ? { errors } : {}) }
		} catch (err) {
			const message = err instanceof Error ? err.message : 'Unknown error'
			if (notify) signals.showToast(STRINGS.save.failed(message), 'error')
			return { type: 'cms-save-result', success: false, updated: 0, errors: [message] }
		}
	}, [config, updateUI])

	const discardChanges = useCallback((notify: boolean) => {
		discardAllChanges(updateUI)
		if (notify) signals.showToast(STRINGS.save.discarded, 'info')
	}, [updateUI])

	const handleSave = useCallback(() => saveChanges(true), [saveChanges])
	const handleDiscard = useCallback(() => discardChanges(true), [discardChanges])

	// The toolbar's actions, for a host that shows its own controls (`features.toolbar: false`).
	// Only the host may drive them (`isFromHost`): these write and discard edits.
	useEffect(() => {
		const handleHostControl = async (ev: MessageEvent) => {
			if (!isFromHost(ev)) return
			const msg = ev.data as CmsInboundMessage
			if (!msg || typeof msg.type !== 'string') return
			// The toolbar hides Save and Discard while a save runs; a host's buttons may not, so a second
			// save would send the same edits again, and a discard would restore the page under the save.
			// A page operation or SEO save from the host's forms writes files too, so it counts as a save.
			const busy = signals.isSaving.value || isHostFormRunning()
			if (busy && (msg.type === 'cms-save' || msg.type === 'cms-discard' || msg.type === 'cms-set-editing')) {
				if (msg.type === 'cms-save') postToParent({ type: 'cms-save-result', success: false, updated: 0, errors: ['busy'] })
				return
			}
			if (msg.type === 'cms-set-editing') {
				if (typeof msg.editing === 'boolean' && msg.editing !== signals.isEditing.value) await handleEditToggle()
			} else if (msg.type === 'cms-save') {
				postToParent(await saveChanges(false))
			} else if (msg.type === 'cms-discard') {
				discardChanges(false)
			} else if (msg.type === 'cms-undo') {
				if (signals.isEditing.value) performUndo()
			} else if (msg.type === 'cms-redo') {
				if (signals.isEditing.value) performRedo()
			} else if (msg.type === 'cms-set-theme') {
				applyTheme(resolveTheme({
					...config,
					themePreset: isThemePreset(msg.preset) ? msg.preset : config.themePreset,
					theme: { ...config.theme, ...sanitizeThemeConfig(msg.theme) },
				}))
			}
		}
		window.addEventListener('message', handleHostControl)
		return () => window.removeEventListener('message', handleHostControl)
	}, [config, handleEditToggle, saveChanges, discardChanges])

	const handleOpenCollection = useCallback((name: string) => {
		openCollectionsBrowser()
		selectBrowserCollection(name)
	}, [])

	const handleMediaLibrary = useCallback(() => {
		setMediaLibraryOpen(true)
	}, [])

	const handleEditContent = useCallback(async () => {
		if (!await openCurrentPageEntry()) {
			signals.showToast(STRINGS.save.noCollectionContent, 'error')
		}
	}, [])

	const handleToggleHighlights = useCallback(() => {
		toggleShowEditableHighlights()
		// Save settings to localStorage
		const newSettings = signals.settings.value
		saveSettingsToStorage(newSettings)
	}, [])

	const handleSeoEditor = useCallback(() => {
		openSeoEditor()
	}, [])

	const handleSelectElementToggle = useCallback(() => {
		const entering = !signals.isSelectMode.value
		signals.isSelectMode.value = entering
		// Clear select-mode selection when leaving
		if (!entering) {
			signals.setSelectModeElement(null)
		}
		// Disable/enable links and interactive elements in select mode
		// (skip if already in edit mode, which handles its own disabling)
		if (!signals.isEditing.value) {
			if (entering) {
				disableAllInteractiveElements()
			} else {
				enableAllInteractiveElements()
			}
		}
	}, [])

	// A host with its own page and SEO forms (`host-pages`, `host-seo`): the editor does the work and answers.
	useEffect(() => {
		const handleHostForm = async (ev: MessageEvent) => {
			if (!isFromHost(ev)) return
			const msg = ev.data as CmsInboundMessage
			if (!msg || typeof msg.type !== 'string' || !isHostFormMessage(msg)) return
			const reply = await handleHostFormMessage(msg)
			if (reply) postToParent(reply)
		}
		window.addEventListener('message', handleHostForm)
		return () => window.removeEventListener('message', handleHostForm)
	}, [])

	// A host that hides the toolbar offers Select Element itself (`cms-set-select-mode`).
	useEffect(() => {
		const handleSelectMode = (ev: MessageEvent) => {
			if (!isFromHost(ev)) return
			const msg = ev.data as CmsInboundMessage
			if (msg?.type !== 'cms-set-select-mode' || typeof msg.selecting !== 'boolean') return
			if (!signals.config.value.features?.selectElement || msg.selecting === signals.isSelectMode.value) return
			handleSelectElementToggle()
		}
		window.addEventListener('message', handleSelectMode)
		return () => window.removeEventListener('message', handleSelectMode)
	}, [handleSelectElementToggle])

	// Color toolbar handlers
	const handleColorToolbarChange = useCallback(
		(
			colorType: 'bg' | 'text' | 'border' | 'hoverBg' | 'hoverText',
			oldClass: string,
			newClass: string,
			previousClassName: string,
			previousStyleCssText: string,
		) => {
			const targetId = signals.colorEditorState.value.targetElementId
			if (!targetId) return

			handleColorChange(config, targetId, colorType, oldClass, newClass, updateUI, previousClassName, previousStyleCssText)
		},
		[config, updateUI],
	)

	const handleColorToolbarClose = useCallback(() => {
		signals.closeColorEditor()
	}, [])

	// Handle color swatch click from outline
	const handleOutlineColorClick = useCallback((cmsId: string, rect: DOMRect) => {
		signals.setHoveringSwatches(false)
		signals.openColorEditor(cmsId, rect)
	}, [])

	// Handle attribute button click from outline
	const handleOutlineAttributeClick = useCallback((cmsId: string, rect: DOMRect) => {
		signals.openAttributeEditor(cmsId, rect)
	}, [])

	const handleOutlineLinkClick = useCallback((link: HTMLElement, rect: DOMRect) => {
		signals.listLinkEditor.value = { link, rect }
	}, [])

	// Handle text style change from outline (element-level styling via class toggle)
	const handleOutlineTextStyleChange = useCallback((cmsId: string, styleType: string, oldClass: string, newClass: string) => {
		let change = signals.pendingColorChanges.value.get(cmsId)

		// Create pending color change entry if it doesn't exist yet
		// (elements with allowStyling=false may lack colorClasses but still need text style tracking)
		if (!change) {
			const el = document.querySelector(`[data-cms-id="${cmsId}"]`) as HTMLElement
			if (!el) return

			const entry = signals.manifest.value.entries[cmsId]
			const originalClasses: Record<string, import('../types.ts').Attribute> = {}
			const newClasses: Record<string, import('../types.ts').Attribute> = {}
			if (entry?.colorClasses) {
				for (const [key, attr] of Object.entries(entry.colorClasses)) {
					originalClasses[key] = { ...attr }
					newClasses[key] = { ...attr }
				}
			}

			signals.setPendingColorChange(cmsId, {
				element: el,
				cmsId,
				originalClasses,
				newClasses,
				isDirty: false,
			})
			change = signals.pendingColorChanges.value.get(cmsId)!
		}

		// Apply the class change on the DOM element
		const el = change.element
		const previousClassName = el.className
		const previousStyleCssText = el.style.cssText

		if (oldClass) {
			el.classList.remove(oldClass)
			const oldCss = TEXT_STYLE_INLINE_CSS[oldClass]
			if (oldCss) {
				for (const prop of Object.keys(oldCss)) {
					;(el.style as any)[prop] = ''
				}
			}
		}
		el.classList.add(newClass)

		// Apply inline styles for immediate visual preview
		// (Tailwind classes not present in source won't be in the compiled CSS)
		const newCss = TEXT_STYLE_INLINE_CSS[newClass]
		if (newCss) {
			for (const [prop, value] of Object.entries(newCss)) {
				;(el.style as any)[prop] = value
			}
		}

		// Delegate to handleColorChange (same class-replacement mechanism)
		handleColorChange(config, cmsId, styleType, oldClass, newClass, updateUI, previousClassName, previousStyleCssText)
	}, [config, updateUI])

	// Handle attribute editor close
	const handleAttributeEditorClose = useCallback(() => {
		signals.closeAttributeEditor()
	}, [])

	// Get reactive values from signals
	const isEditing = signals.isEditing.value
	const blockEditorState = signals.blockEditorState.value
	const colorEditorState = signals.colorEditorState.value
	const manifest = signals.manifest.value
	const toasts = signals.toasts.value
	const collectionDefinitions = manifest.collectionDefinitions ?? {}
	const showEditableHighlights = signals.showEditableHighlights.value

	// Check if selected text element allows inline styling
	const selectedElementCmsId = textSelectionState.element?.getAttribute('data-cms-id')
	const selectedEntry = selectedElementCmsId ? manifest.entries[selectedElementCmsId] : undefined
	const isTextStylingAllowed = selectedEntry?.allowStyling !== false

	// Get color toolbar data
	const pendingColorChanges = signals.pendingColorChanges.value
	const colorEditorElement = colorEditorState.targetElementId
		? pendingColorChanges.get(colorEditorState.targetElementId)?.element ?? null
		: null
	const colorEditorCurrentClasses = colorEditorState.targetElementId
		? pendingColorChanges.get(colorEditorState.targetElementId)?.newClasses
		: undefined

	// Get current text style classes for the outlined element (reactive - triggers re-render on change)
	const outlineCmsId = outlineState.cmsId
	const outlineTextStyleClasses = outlineCmsId
		? pendingColorChanges.get(outlineCmsId)?.newClasses
		: undefined

	return (
		<>
			<ErrorBoundary componentName="Editable Highlights">
				<EditableHighlights visible={showEditableHighlights && isEditing} />
			</ErrorBoundary>

			<ErrorBoundary componentName="Outline">
				<Outline
					visible={outlineState.visible && !signals.listLinkEditor.value}
					rect={outlineState.rect}
					isComponent={outlineState.isComponent}
					componentName={outlineState.componentName}
					tagName={outlineState.tagName}
					element={outlineState.element}
					cmsId={outlineState.cmsId}
					textStyleClasses={outlineTextStyleClasses}
					onColorClick={inlineEditingEnabled ? handleOutlineColorClick : undefined}
					onAttributeClick={inlineEditingEnabled ? handleOutlineAttributeClick : undefined}
					onLinkClick={inlineEditingEnabled ? handleOutlineLinkClick : undefined}
					onTextStyleChange={inlineEditingEnabled ? handleOutlineTextStyleChange : undefined}
				/>
			</ErrorBoundary>

			<ErrorBoundary componentName="List Link Editor">
				<ListLinkEditor />
			</ErrorBoundary>

			<ErrorBoundary componentName="Selection Highlight">
				<SelectionHighlight />
			</ErrorBoundary>

			<ErrorBoundary componentName="ListItemToolbar">
				<ListItemToolbar visible={isEditing && inlineEditingEnabled} apiBase={config.apiBase} />
			</ErrorBoundary>

			<ErrorBoundary componentName="ImageOverlay">
				<ImageOverlay
					visible={imageHoverState.visible && isEditing}
					rect={imageHoverState.rect}
					element={imageHoverState.element}
					cmsId={imageHoverState.cmsId}
				/>
			</ErrorBoundary>

			<ErrorBoundary componentName="BgImageOverlay">
				<BgImageOverlay
					visible={bgImageHoverState.visible && isEditing}
					rect={bgImageHoverState.rect}
					element={bgImageHoverState.element}
					cmsId={bgImageHoverState.cmsId}
				/>
			</ErrorBoundary>

			<ErrorBoundary componentName="Toolbar">
				{/* A host that shows its own controls (`features.toolbar: false`) drives these by postMessage. */}
				{/* Hidden only with a host that can start edit mode itself; a site on its own always keeps it. */}
				{showsToolbar(hostState, signals.config.value.features?.toolbar) && (
					<Toolbar
						callbacks={{
							onEdit: handleEditToggle,
							onCompare: handleCompare,
							onSave: handleSave,
							onDiscard: handleDiscard,
							onSelectElement: handleSelectElementToggle,
							onMediaLibrary: handleMediaLibrary,
							onNavigateChange: () => {
								signals.navigateToNextChange()
							},
							onEditContent: handleEditContent,
							onToggleHighlights: handleToggleHighlights,
							onSeoEditor: hasSeo ? handleSeoEditor : undefined,
							onOpenCollection: handleOpenCollection,
							onOpenCollections: openCollectionsBrowser,
						}}
						collectionDefinitions={Object.keys(collectionDefinitions).length > 0 ? collectionDefinitions : undefined}
					/>
				)}
			</ErrorBoundary>

			{/* After the toolbar: the settings of a section open over it. */}
			<ErrorBoundary componentName="SectionTools">
				<SectionTools visible={isEditing && inlineEditingEnabled} apiBase={config.apiBase} />
			</ErrorBoundary>

			<ErrorBoundary componentName="Text Style Toolbar">
				<TextStyleToolbar
					visible={textSelectionState.hasSelection && isEditing && isTextStylingAllowed}
					rect={textSelectionState.rect}
					element={textSelectionState.element}
					onStyleChange={updateUI}
				/>
			</ErrorBoundary>

			<ErrorBoundary componentName="Plain Text Chip">
				<PlainTextChip
					visible={textSelectionState.hasSelection && isEditing && !isTextStylingAllowed}
					rect={textSelectionState.rect}
					entry={selectedEntry}
				/>
			</ErrorBoundary>

			<ErrorBoundary componentName="Color Toolbar">
				<ColorToolbar
					visible={colorEditorState.isOpen && isEditing}
					rect={colorEditorState.targetRect}
					element={colorEditorElement}
					availableColors={manifest.availableColors}
					currentClasses={colorEditorCurrentClasses}
					onColorChange={handleColorToolbarChange}
					onClose={handleColorToolbarClose}
				/>
			</ErrorBoundary>

			<ErrorBoundary componentName="Attribute Editor">
				<AttributeEditor
					onClose={handleAttributeEditorClose}
				/>
			</ErrorBoundary>

			<ErrorBoundary componentName="Block Editor">
				<BlockEditor
					visible={blockEditorState.isOpen && isEditing}
					componentId={blockEditorState.currentComponentId}
					cursor={blockEditorCursor}
					onClose={handleBlockEditorClose}
					onUpdateProps={handleUpdateProps}
					onInsertComponent={handleInsertComponent}
					onRemoveBlock={handleRemoveBlock}
				/>
			</ErrorBoundary>

			<ErrorBoundary componentName="SEO Editor">
				<SeoEditor />
			</ErrorBoundary>

			<ErrorBoundary componentName="Collections Browser">
				<CollectionsBrowser />
			</ErrorBoundary>

			<ErrorBoundary componentName="Create Page Modal">
				<CreatePageModal />
			</ErrorBoundary>

			<ErrorBoundary componentName="Delete Page Dialog">
				<DeletePageDialog />
			</ErrorBoundary>

			<ErrorBoundary componentName="Redirects Manager">
				<RedirectsManager />
			</ErrorBoundary>

			<ErrorBoundary componentName="Markdown Editor">
				<MarkdownEditorOverlay />
			</ErrorBoundary>

			<ErrorBoundary componentName="Media Library">
				<MediaLibrary />
			</ErrorBoundary>

			<ReferencePicker />

			<ErrorBoundary componentName="Confirm Dialog">
				<ConfirmDialog />
			</ErrorBoundary>

			<RedirectCountdown />
			<ToastContainer toasts={toasts} onRemove={signals.removeToast} />
		</>
	)
}

class CmsEditor {
	private appRoot: HTMLElement | null = null
	private shadowRoot: ShadowRoot | null = null
	private config = getConfig()

	async init(): Promise<void> {
		signals.setConfig(this.config)

		logDebug(this.config.debug, 'Initializing CMS editor with config:', this.config)

		this.setupUI()
		this.setupKeyboardShortcuts()
	}

	private setupUI(): void {
		const hostElement = document.createElement('div')
		hostElement.id = CSS.APP_HOST_ID
		hostElement.style.cssText = `position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: ${Z_INDEX.MODAL};`
		document.body.appendChild(hostElement)

		// Create shadow DOM with closed mode for better isolation
		this.shadowRoot = hostElement.attachShadow({ mode: 'open' })

		// Inject theme CSS variables BEFORE main styles
		this.injectThemeStyles()

		// Inject Tailwind CSS styles into shadow DOM
		const styleElement = document.createElement('style')
		styleElement.textContent = CMS_STYLES
		this.shadowRoot.appendChild(styleElement)

		// Create the app root container
		this.appRoot = document.createElement('div')
		this.appRoot.id = 'cms-app-root'
		this.appRoot.className = 'cms-root'
		this.shadowRoot.appendChild(this.appRoot)

		// Render Preact app into the shadow DOM
		render(<CmsUI />, this.appRoot)
	}

	private injectThemeStyles(): void {
		if (!this.shadowRoot) return

		const theme = resolveTheme(this.config)
		const cssVars = generateCSSVariables(theme)

		const styleEl = document.createElement('style')
		styleEl.id = 'cms-theme-vars'
		styleEl.textContent = `:host { ${cssVars} }`
		this.shadowRoot.insertBefore(styleEl, this.shadowRoot.firstChild)
	}

	private setupKeyboardShortcuts(): void {
		document.addEventListener('keydown', (ev) => {
			// Cmd+Shift+E: Toggle CMS visibility
			const combo = (ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === 'e'
			if (combo) {
				ev.preventDefault()
				this.toggleVisibility()
				return
			}

			// Undo/Redo only when editing
			if (!signals.isEditing.value) return
			if (!(ev.metaKey || ev.ctrlKey)) return

			const key = ev.key.toLowerCase()

			// Cmd+Shift+Z: Redo
			if (key === 'z' && ev.shiftKey) {
				ev.preventDefault()
				performRedo()
				return
			}

			// Cmd+Z: Undo
			if (key === 'z' && !ev.shiftKey) {
				ev.preventDefault()
				performUndo()
				return
			}
		})
	}

	private toggleVisibility(): void {
		if (!this.appRoot) return

		const isHidden = this.appRoot.style.display === 'none'
		this.appRoot.style.display = isHidden ? 'block' : 'none'

		// Use signals.showToast for consistency
		signals.showToast(isHidden ? STRINGS.editingMode.enabled : STRINGS.editingMode.disabled, 'info')
	}
}

// Auto-initialize when DOM is ready
if (typeof window !== 'undefined') {
	const initEditor = () => {
		const editor = new CmsEditor()
		editor.init()
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', initEditor)
	} else {
		initEditor()
	}
}

export { CmsEditor }
