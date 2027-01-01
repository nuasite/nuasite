import { type Editor, editorViewCtx } from '@milkdown/core'
import { omitEmptyOnCreate } from '@nuasite/cms-core/editor-write-model'
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import { resolveCreateRedirectUrl, slugify } from '../../shared.ts'
import { readUnremovableFields, updateMarkdownPage } from '../api.ts'
import { STORAGE_KEYS, Z_INDEX } from '../constants.ts'
import { cn } from '../lib/cn.ts'
import { createMarkdownPage } from '../markdown-api.ts'
import { MDX_EXPR_PREFIX } from '../milkdown-mdx-plugin.tsx'
import {
	config,
	currentMarkdownPage,
	currentPageCollection,
	isMarkdownPreview,
	manifest,
	markdownEditorState,
	pendingCollectionEntries,
	resetMarkdownEditorState,
	setMarkdownPage,
	showConfirmDialog,
	showToast,
	startRedirectCountdown,
	updateMarkdownFrontmatter,
} from '../signals.ts'
import { clearMarkdownDraft } from '../storage.ts'
import { STRINGS } from '../strings.ts'
import type { FieldDefinition, MarkdownPageEntry } from '../types.ts'
import { CreateModeFrontmatter, EditModeFrontmatter, formatFieldLabel, hasNestedRequiredFields } from './frontmatter-fields.tsx'
import { FrontmatterSidebar, partitionFields } from './frontmatter-sidebar.tsx'
import { MarkdownInlineEditor } from './markdown-inline-editor.tsx'
import { CancelButton, PrimaryButton } from './modal-shell.tsx'
import { Spinner } from './spinner.tsx'

/** Whether the entry still has the values that were sent, or the user went on editing while the save ran. */
function hasSameValues(sent: MarkdownPageEntry, now: MarkdownPageEntry): boolean {
	const values = ({ slug, content, frontmatter }: MarkdownPageEntry) => JSON.stringify([slug, content, frontmatter])
	return values(sent) === values(now)
}

/** The fields as an update writes them: one that was empty in the create form, which leaves it out, and still is, stays out. */
function withoutUntouchedFields(sent: Record<string, unknown>, now: Record<string, unknown>): Record<string, unknown> {
	const written = omitEmptyOnCreate(sent)
	const filled = omitEmptyOnCreate(now)
	return Object.fromEntries(Object.entries(now).filter(([key]) => key in filled || key in written))
}

/**
 * Wrapper component that renders the editor in place of markdown content.
 * Supports both "edit" mode (existing page) and "create" mode (new page).
 */
export function MarkdownEditorOverlay() {
	const page = currentMarkdownPage.value
	const editorState = markdownEditorState.value
	const isCreateMode = editorState.mode === 'create'
	const createOptions = editorState.createOptions
	const collectionDef = editorState.collectionDefinition

	const activeCollectionDef = isCreateMode ? createOptions?.collectionDefinition : collectionDef
	// Always surface a Draft toggle in the sidebar — even when the schema scanner
	// didn't pick it up (e.g. inferred schemas where draft only appears on some entries).
	// Push a proper FieldDefinition into the input list so partitionFields() handles
	// placement (above the Date field) via its existing logic.
	const fields: FieldDefinition[] = activeCollectionDef ? [...activeCollectionDef.fields] : []
	const draftInPage = page && Object.hasOwn(page.frontmatter, 'draft')
	if (draftInPage && !fields.some((f) => f.name === 'draft')) {
		fields.push({ name: 'draft', type: 'boolean', required: false, position: 'sidebar', role: 'publish-toggle' })
	}
	const { sidebar: sidebarFields, header: headerFields } = partitionFields(fields)
	const hasSidebar = sidebarFields.length > 0
	const isDataCollection = activeCollectionDef?.type === 'data'
	// Derive MDX mode from the actual file extension when available
	// (a collection can have mixed .md and .mdx files),
	// but fall back to the collection file extension in create mode before a file path exists.
	const isMdx = page?.filePath
		? page.filePath.endsWith('.mdx')
		: activeCollectionDef?.fileExtension === 'mdx'

	const [isSaving, setIsSaving] = useState(false)
	const [showFrontmatter, setShowFrontmatter] = useState(isCreateMode || isDataCollection || config.value.openMetadataByDefault === true)
	// Track whether the user has manually edited the slug (disables auto-slug from title)
	const [slugManuallyEdited, setSlugManuallyEdited] = useState(false)
	// Preview mode state
	const [isPreview, setIsPreview] = useState(false)
	const originalHTMLRef = useRef<string | null>(null)
	const previewTargetRef = useRef<HTMLElement | null>(null)
	const editorInstanceRef = useRef<Editor | null>(null)
	const reportChangesRef = useRef(() => {})

	// Lock page scroll while the modal overlay is visible (not during preview).
	// scrollbar-gutter: stable reserves space for the scrollbar so the page
	// doesn't shift horizontally when overflow flips to hidden — no manual padding math.
	useEffect(() => {
		if (!page || isPreview) return
		const html = document.documentElement
		const prevOverflow = html.style.overflow
		const prevGutter = html.style.scrollbarGutter
		html.style.overflow = 'hidden'
		html.style.scrollbarGutter = 'stable'
		return () => {
			html.style.overflow = prevOverflow
			html.style.scrollbarGutter = prevGutter
		}
	}, [!!page, isPreview])

	useEffect(() => {
		if (isCreateMode || isDataCollection) {
			setShowFrontmatter(true)
		}
	}, [isCreateMode, isDataCollection])

	// Auto-generate slug from title in create mode (unless user manually edited the slug)
	useEffect(() => {
		if (!isCreateMode || slugManuallyEdited) return
		const title = (page?.frontmatter.title as string) || (page?.frontmatter.name as string) || ''
		if (!title) return
		markdownEditorState.value = {
			...markdownEditorState.value,
			currentPage: markdownEditorState.value.currentPage
				? { ...markdownEditorState.value.currentPage, slug: slugify(title), isDirty: true }
				: null,
		}
	}, [isCreateMode, slugManuallyEdited, page?.frontmatter.title, page?.frontmatter.name])

	/** Find the [data-cms-markdown] wrapper element on the actual page (not CMS UI). */
	const findMarkdownWrapper = useCallback((): HTMLElement | null => {
		// Use the active element ID to target the correct wrapper directly
		const activeId = markdownEditorState.value.activeElementId
		if (activeId) {
			const el = document.querySelector(`[data-cms-id="${activeId}"]`) as HTMLElement | null
			if (el) return el
		}
		// Fallback: find any markdown wrapper
		const SKIP_TAGS = new Set(['BODY', 'HTML', 'BUTTON', 'SPAN', 'A'])
		const candidates = document.querySelectorAll('[data-cms-markdown]:not([data-cms-ui])')
		for (const c of candidates) {
			if (!SKIP_TAGS.has(c.tagName)) return c as HTMLElement
		}
		return null
	}, [])

	const restoreOriginalHTML = useCallback(() => {
		if (originalHTMLRef.current !== null && previewTargetRef.current) {
			previewTargetRef.current.innerHTML = originalHTMLRef.current
			originalHTMLRef.current = null
			previewTargetRef.current = null
		}
	}, [])

	/** Create any collection entries that were queued during component insertion */
	const flushPendingEntries = useCallback(async () => {
		const entries = pendingCollectionEntries.value
		if (entries.length === 0) return
		pendingCollectionEntries.value = []
		await Promise.all(entries.map(entry =>
			createMarkdownPage(config.value, {
				collection: entry.collection,
				slug: entry.slug,
				title: entry.title,
				frontmatter: entry.frontmatter as any,
				fileExtension: entry.fileExtension,
			})
		))
	}, [])

	/** The entry's body as the page will show it: what a preview shows there, or else what the editor holds. */
	const readShownHTML = useCallback((wrapper: HTMLElement): string | null => {
		if (isMarkdownPreview.value) return wrapper.innerHTML
		try {
			return editorInstanceRef.current?.ctx.get(editorViewCtx).dom.innerHTML ?? null
		} catch {
			return null
		}
	}, [])

	const handleSave = useCallback(async () => {
		if (isSaving) return
		reportChangesRef.current()
		const sent = currentMarkdownPage.value
		if (!sent || !hasNestedRequiredFields(markdownEditorState.value.collectionDefinition?.fields ?? [], sent.frontmatter)) return
		// An entry opened from the collections browser need not be the one that the page shows.
		const isOnPage = !isDataCollection
			&& (markdownEditorState.value.activeElementId !== null || currentPageCollection.value?.sourcePath === sent.filePath)
		const wrapper = isOnPage ? findMarkdownWrapper() : null
		const sentHTML = wrapper && readShownHTML(wrapper)

		setIsSaving(true)
		try {
			const unremovable = await readUnremovableFields(config.value.apiBase, sent.filePath, sent.frontmatter)
			if (Object.keys(unremovable).length > 0) {
				const fields = markdownEditorState.value.collectionDefinition?.fields ?? []
				const now = currentMarkdownPage.value
				// A field filled in again while the server was asked keeps what was typed.
				const restored = Object.fromEntries(
					Object.entries(unremovable).filter(([key]) => now?.filePath === sent.filePath && now.frontmatter[key] === undefined),
				)
				const isRestored = Object.keys(restored).length > 0
				if (isRestored) updateMarkdownFrontmatter(restored)
				const labels = Object.keys(isRestored ? restored : unremovable)
					.map(key => fields.find(field => field.name === key)?.label ?? formatFieldLabel(key))
				showToast(STRINGS.markdown.fieldsNotClearable(labels, isRestored), 'error')
				return
			}
			await flushPendingEntries()
			const result = await updateMarkdownPage(config.value.apiBase, {
				filePath: sent.filePath,
				content: sent.content,
				frontmatter: sent.frontmatter,
			})
			if (!result.success) {
				showToast(result.error || STRINGS.markdown.saveFailed, 'error')
				return
			}

			showToast(STRINGS.markdown.saveSuccess, 'success')
			// Clear pending entry navigation so editor doesn't auto-open after save
			sessionStorage.removeItem(STORAGE_KEYS.PENDING_ENTRY_NAVIGATION)
			// Show what was saved at once; an open preview stays, and goes back to it when it closes.
			if (wrapper && sentHTML !== null) {
				if (isMarkdownPreview.value) originalHTMLRef.current = sentHTML
				else wrapper.innerHTML = sentHTML
			}

			reportChangesRef.current()
			const now = currentMarkdownPage.value
			if (now?.filePath === sent.filePath && !hasSameValues(sent, now)) {
				// What was typed while the save ran was not sent: it stays in the editor, unsaved, with its draft.
				setMarkdownPage({ ...now, isDirty: true })
				return
			}
			clearMarkdownDraft(sent.filePath)
			// The editor was closed meanwhile, and can hold another entry.
			if (now?.filePath !== sent.filePath) return
			// Clear the original ref without restoring: the page keeps showing what was saved
			originalHTMLRef.current = null
			setIsPreview(false)
			isMarkdownPreview.value = false
			resetMarkdownEditorState()
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown error'
			showToast(STRINGS.markdown.saveFailedDetails(message), 'error')
		} finally {
			setIsSaving(false)
		}
	}, [isSaving, isDataCollection, findMarkdownWrapper])

	const handleCreate = useCallback(async () => {
		if (isSaving) return
		reportChangesRef.current()
		const currentPage = currentMarkdownPage.value
		const opts = markdownEditorState.value.createOptions
		if (!currentPage || !opts) return

		const title = (currentPage.frontmatter.title as string) || ''
		if (!title.trim()) {
			showToast(STRINGS.markdown.titleRequired, 'error')
			return
		}

		const slug = currentPage.slug || slugify(title)
		if (!slug) {
			showToast(STRINGS.markdown.slugRequired, 'error')
			return
		}
		if (!hasNestedRequiredFields(opts.collectionDefinition.fields, currentPage.frontmatter)) return

		setIsSaving(true)
		try {
			await flushPendingEntries()
			const isData = opts.collectionDefinition.type === 'data'

			// Build frontmatter — for data collections include all fields; for markdown exclude title.
			// The empty-value filter lives in cms-core so `nua check` predicts this write exactly.
			const withTitle = Object.fromEntries(
				Object.entries(currentPage.frontmatter).filter(([key]) => isData || key !== 'title'),
			)
			const frontmatter = omitEmptyOnCreate(withTitle)

			const result = await createMarkdownPage(config.value, {
				collection: opts.collectionName,
				title: title.trim(),
				slug,
				frontmatter,
				content: isData ? '' : (currentPage.content || ''),
				fileExtension: opts.collectionDefinition.fileExtension,
			})

			if (result.success) {
				const redirectUrl = resolveCreateRedirectUrl(opts.collectionDefinition.entries ?? [], slug)

				showToast(STRINGS.markdown.pageCreated, 'success')
				reportChangesRef.current()
				const { currentPage: now, createOptions: optionsNow } = markdownEditorState.value
				// The form was closed meanwhile, and another one can be open.
				if (!now || optionsNow !== opts) return
				if (!hasSameValues(currentPage, now)) {
					// What was typed while the entry was created was not sent: it stays, unsaved. The next save has to
					// go to the new file; without its path the form stays one for a new entry.
					if (!result.filePath) return
					markdownEditorState.value = {
						...markdownEditorState.value,
						mode: 'edit',
						createOptions: undefined,
						currentPage: {
							...now,
							filePath: result.filePath,
							slug: result.slug ?? slug,
							frontmatter: withoutUntouchedFields(currentPage.frontmatter, now.frontmatter),
							isDirty: true,
						},
					}
					return
				}
				resetMarkdownEditorState()
				if (redirectUrl) {
					startRedirectCountdown(redirectUrl, title.trim())
				}
			} else {
				showToast(result.error || STRINGS.markdown.createFailed, 'error')
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : 'Unknown error'
			showToast(STRINGS.markdown.createFailedDetails(message), 'error')
		} finally {
			setIsSaving(false)
		}
	}, [isSaving])

	const handlePreview = useCallback(() => {
		const activeId = markdownEditorState.value.activeElementId
		if (!editorInstanceRef.current || !activeId) return

		if (!isPreview) {
			// The preview takes the editor down, and with it a change that is not reported yet.
			reportChangesRef.current()
			// Enter preview — inject editor HTML into the markdown wrapper element.
			const el = findMarkdownWrapper()
			if (!el) {
				showToast(STRINGS.markdown.previewElementMissing, 'error')
				return
			}
			originalHTMLRef.current = el.innerHTML
			previewTargetRef.current = el
			try {
				const view = editorInstanceRef.current.ctx.get(editorViewCtx)
				el.innerHTML = view.dom.innerHTML

				// Replace MDX block cards with rendered component previews
				el.querySelectorAll('.mdx-block-card-wrapper[data-mdx-component]').forEach((wrapper) => {
					const name = wrapper.getAttribute('data-mdx-component')
					if (!name) return
					const def = manifest.value?.componentDefinitions?.[name]
					if (!def?.file) return

					const propsJson = wrapper.getAttribute('data-mdx-props') || '{}'
					const childrenText = wrapper.getAttribute('data-mdx-children') || ''
					let props: Record<string, string> = {}
					try {
						props = JSON.parse(propsJson)
					} catch {}

					// Filter out expression props
					const staticProps: Record<string, string> = {}
					for (const [k, v] of Object.entries(props)) {
						if (!v.startsWith(MDX_EXPR_PREFIX)) staticProps[k] = v
					}

					const params = new URLSearchParams({ file: def.file, props: JSON.stringify(staticProps) })
					if (childrenText) params.set('children', childrenText)

					const iframe = document.createElement('iframe')
					iframe.src = `/_nua/preview?${params}`
					iframe.style.cssText = 'width:100%;border:0;display:block;min-height:60px'
					iframe.onload = () => {
						try {
							const h = iframe.contentDocument?.body?.scrollHeight
							if (h) iframe.style.height = `${h + 16}px`
						} catch {}
					}
					wrapper.replaceWith(iframe)
				})
			} catch (error) {
				console.error('Failed to get editor HTML for preview:', error)
				originalHTMLRef.current = null
				previewTargetRef.current = null
				showToast(STRINGS.markdown.previewGenerationFailed, 'error')
				return
			}
			setIsPreview(true)
			isMarkdownPreview.value = true
		} else {
			// Exit preview
			restoreOriginalHTML()
			setIsPreview(false)
			isMarkdownPreview.value = false
		}
	}, [isPreview, restoreOriginalHTML, findMarkdownWrapper])

	const handleCancel = useCallback(async () => {
		const hasUnsavedChanges = currentMarkdownPage.value?.isDirty === true
		if (hasUnsavedChanges) {
			const confirmed = await showConfirmDialog({
				title: STRINGS.dialog.discardMarkdown.title,
				message: STRINGS.dialog.discardMarkdown.message,
				confirmLabel: STRINGS.dialog.discardMarkdown.confirm,
				cancelLabel: STRINGS.dialog.discardMarkdown.cancel,
				variant: 'danger',
			})
			if (!confirmed) return
		}
		restoreOriginalHTML()
		isMarkdownPreview.value = false
		resetMarkdownEditorState()
	}, [restoreOriginalHTML])

	if (!page) return null

	const stopPropagation = (e: Event) => e.stopPropagation()
	const collectionLabel = createOptions?.collectionDefinition.label ?? 'Page'

	if (isPreview) {
		return (
			<div
				style={{ zIndex: Z_INDEX.MODAL }}
				class="fixed bottom-6 inset-x-4 mx-auto w-fit flex items-center gap-3 px-5 py-3 bg-cms-dark/95 border border-white/15 rounded-cms-pill shadow-[0_8px_32px_rgba(0,0,0,0.4)] backdrop-blur-md"
				data-cms-ui
				onMouseDown={stopPropagation}
				onClick={stopPropagation}
			>
				<div class="flex items-center gap-2 text-white/70">
					<svg
						class="w-4 h-4"
						fill="none"
						stroke="currentColor"
						viewBox="0 0 24 24"
						stroke-width="2"
					>
						<path
							stroke-linecap="round"
							stroke-linejoin="round"
							d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
						/>
						<path
							stroke-linecap="round"
							stroke-linejoin="round"
							d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
						/>
					</svg>
					<span class="text-sm font-medium">Previewing</span>
				</div>
				<div class="w-px h-5 bg-white/20" />
				<button
					type="button"
					onClick={handlePreview}
					class="px-3 py-1.5 text-sm text-white/80 hover:text-white hover:bg-white/10 rounded-cms-pill transition-colors"
					data-cms-ui
				>
					Back to Editor
				</button>
				<PrimaryButton
					onClick={() => handleSave()}
					disabled={isSaving}
					className="px-3 py-1.5 flex items-center gap-1.5"
				>
					{isSaving && <Spinner size="xs" className="text-cms-primary-text" />}
					{isSaving ? 'Saving...' : 'Save'}
				</PrimaryButton>
			</div>
		)
	}

	return (
		<div
			style={{ zIndex: Z_INDEX.MODAL }}
			class="fixed inset-0 bg-black/40 flex items-start justify-center p-4 pt-[5vh] backdrop-blur-md"
			data-cms-ui
			onMouseDown={stopPropagation}
			onClick={stopPropagation}
		>
			<form
				class={cn(
					'bg-cms-dark rounded-cms-xl shadow-[0_8px_32px_rgba(0,0,0,0.4)] border border-white/10 w-full max-h-[90vh] flex flex-col overflow-hidden',
					hasSidebar ? 'max-w-6xl' : 'max-w-4xl',
				)}
				data-cms-ui
				onSubmit={(e) => {
					e.preventDefault()
					if (isCreateMode) {
						handleCreate()
					} else {
						handleSave()
					}
				}}
			>
				{/* Header */}
				<div class="flex items-center justify-between gap-2 px-4 sm:px-5 py-4 border-b border-white/10">
					<div class="flex items-center gap-3 flex-1 min-w-0">
						<div class="flex items-center text-white shrink-0">
							<svg
								width="20"
								height="20"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="2"
								stroke-linecap="round"
								stroke-linejoin="round"
							>
								<path d="M14.5 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V7.5L14.5 2z" />
								<polyline points="14 2 14 8 20 8" />
								<line x1="16" y1="13" x2="8" y2="13" />
								<line x1="16" y1="17" x2="8" y2="17" />
								<line x1="10" y1="9" x2="8" y2="9" />
							</svg>
						</div>
						<span class="text-base font-semibold text-white truncate">
							{(page.frontmatter.title as string) || (page.frontmatter.name as string) || (isDataCollection ? 'Entry name' : 'Page title')}
						</span>
						{activeCollectionDef && (
							<span class="hidden sm:inline shrink-0 px-2 py-0.5 text-xs font-medium text-white/70 bg-white/10 rounded-full border border-white/15">
								{activeCollectionDef.label}
							</span>
						)}
					</div>
					<div class="flex items-center gap-1 sm:gap-2 shrink-0">
						{!isDataCollection && (
							<button
								type="button"
								onClick={() => setShowFrontmatter(!showFrontmatter)}
								aria-label={`${showFrontmatter ? 'Hide' : 'Show'} Metadata`}
								class={`px-2 sm:px-3 py-2 text-sm rounded-cms-pill transition-colors flex items-center gap-1.5 ${
									showFrontmatter
										? 'bg-white/20 text-white'
										: 'text-white/70 hover:text-white hover:bg-white/10'
								}`}
								data-cms-ui
							>
								<svg
									class="w-4 h-4"
									fill="none"
									stroke="currentColor"
									viewBox="0 0 24 24"
									stroke-width="2"
								>
									<path
										stroke-linecap="round"
										stroke-linejoin="round"
										d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z"
									/>
									<path
										stroke-linecap="round"
										stroke-linejoin="round"
										d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
									/>
								</svg>
								{/* On a phone the icons stand alone, so that Cancel and Save fit. */}
								<span class="hidden sm:inline">{showFrontmatter ? 'Hide' : 'Show'} Metadata</span>
								<svg
									class={`w-3.5 h-3.5 transition-transform ${showFrontmatter ? 'rotate-180' : ''}`}
									fill="none"
									stroke="currentColor"
									viewBox="0 0 24 24"
									stroke-width="2.5"
								>
									<path
										stroke-linecap="round"
										stroke-linejoin="round"
										d="M19 9l-7 7-7-7"
									/>
								</svg>
							</button>
						)}
						{!isCreateMode && editorState.activeElementId && (
							<button
								type="button"
								onClick={handlePreview}
								aria-label="Preview"
								class={`px-2 sm:px-3 py-2 text-sm rounded-cms-pill transition-colors flex items-center gap-1.5 ${
									isPreview
										? 'bg-white/20 text-white'
										: 'text-white/70 hover:text-white hover:bg-white/10'
								}`}
								data-cms-ui
							>
								<svg
									class="w-4 h-4"
									fill="none"
									stroke="currentColor"
									viewBox="0 0 24 24"
									stroke-width="2"
								>
									<path
										stroke-linecap="round"
										stroke-linejoin="round"
										d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"
									/>
									<path
										stroke-linecap="round"
										stroke-linejoin="round"
										d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"
									/>
								</svg>
								<span class="hidden sm:inline">Preview</span>
							</button>
						)}
						<CancelButton onClick={handleCancel} />
						<PrimaryButton type="submit" disabled={isSaving} className="px-4 py-2 flex items-center gap-2">
							{isSaving && <Spinner size="sm" className="text-cms-primary-text" />}
							{isSaving
								? (isCreateMode ? 'Creating...' : 'Saving...')
								: (isCreateMode
									? (
										<span>
											Create<span class="hidden sm:inline">{` ${collectionLabel}`}</span>
										</span>
									)
									: 'Save')}
						</PrimaryButton>
					</div>
				</div>

				{/* Content area: main + optional sidebar */}
				<div class="flex-1 min-h-0 flex">
					{/* Main: frontmatter header + editor */}
					<div class="flex-1 min-w-0 flex flex-col">
						{/* Frontmatter Editor (header-positioned fields only) */}
						{isDataCollection
							? (
								<div class="px-5 py-4 border-b border-white/10 bg-white/5 overflow-y-auto flex-1">
									{isCreateMode && createOptions
										? (
											<CreateModeFrontmatter
												page={page}
												collectionDefinition={createOptions.collectionDefinition}
												fields={headerFields}
												onSlugManualEdit={() => setSlugManuallyEdited(true)}
											/>
										)
										: (
											<EditModeFrontmatter
												page={page}
												collectionDefinition={collectionDef}
												fields={headerFields}
											/>
										)}
								</div>
							)
							: (
								<div
									class={cn(
										'overflow-hidden transition-[max-height,opacity,border-bottom-width] duration-300 ease-out border-white/10',
										showFrontmatter ? 'max-h-[40vh] opacity-100 border-b' : 'max-h-0 opacity-0 border-b-0',
									)}
								>
									<div class="px-5 py-4 bg-white/5 overflow-y-auto max-h-[40vh]" style={{ scrollbarGutter: 'stable' }}>
										{isCreateMode && createOptions
											? (
												<CreateModeFrontmatter
													page={page}
													collectionDefinition={createOptions.collectionDefinition}
													fields={headerFields}
													onSlugManualEdit={() => setSlugManuallyEdited(true)}
												/>
											)
											: (
												<EditModeFrontmatter
													page={page}
													collectionDefinition={collectionDef}
													fields={headerFields}
												/>
											)}
									</div>
								</div>
							)}

						{/* Editor — hidden for data collections (JSON/YAML have no body) */}
						{!isDataCollection && (
							<div class="flex-1 min-h-0 overflow-auto bg-black/20">
								<MarkdownInlineEditor
									elementId={page.slug || 'new-page'}
									initialContent={page.content}
									isMdx={isMdx}
									onSave={() => isCreateMode ? handleCreate() : handleSave()}
									onCancel={handleCancel}
									onEditorReady={(editor, reportChanges) => {
										editorInstanceRef.current = editor
										reportChangesRef.current = reportChanges
									}}
								/>
							</div>
						)}
					</div>

					{/* Sidebar (sidebar-positioned fields) */}
					{hasSidebar && (
						<FrontmatterSidebar
							fields={sidebarFields}
							page={page}
							collectionDefinition={activeCollectionDef}
						/>
					)}
				</div>
			</form>
		</div>
	)
}
