import { defaultValueCtx, Editor, editorViewCtx, rootCtx, serializerCtx } from '@milkdown/core'
import { listener, listenerCtx } from '@milkdown/plugin-listener'
import {
	commonmark,
	liftListItemCommand,
	toggleEmphasisCommand,
	toggleStrongCommand,
	wrapInBlockquoteCommand,
	wrapInBulletListCommand,
	wrapInOrderedListCommand,
} from '@milkdown/preset-commonmark'
import { gfm, toggleStrikethroughCommand } from '@milkdown/preset-gfm'
import { lift } from '@milkdown/prose/commands'
import { callCommand, insert, replaceAll } from '@milkdown/utils'
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import { useLinkPopover } from '../hooks/useLinkPopover.ts'
import { cn } from '../lib/cn.ts'
import { markWhitespacePlugin } from '../mark-whitespace.ts'
import { uploadMedia } from '../markdown-api.ts'
import { insertMdxComponentCommand, mdxComponentPlugin } from '../milkdown-mdx-plugin.tsx'
import { type ActiveFormats, defaultActiveFormats, isInListType, setupFormatTracking, toggleHeading } from '../milkdown-utils.ts'
import {
	config,
	mdxComponentPickerOpen,
	openMediaLibraryWithCallback,
	resetMarkdownEditorState,
	showToast,
	updateMarkdownContent,
} from '../signals.ts'
import { STRINGS } from '../strings.ts'
import { mdxDirectiveSafetyPlugin, setBulletListStyleCommand, styledListPlugin } from '../styled-list-plugin.ts'
import { LinkEditPopover } from './link-edit-popover.tsx'
import { MdxComponentIcon } from './mdx-block-view.tsx'
import { MdxComponentPicker } from './mdx-component-picker.tsx'
import { Spinner } from './spinner.tsx'

export interface MarkdownInlineEditorProps {
	elementId: string
	initialContent: string
	isMdx?: boolean
	onSave: (content: string) => void
	onCancel: () => void
	/** Milkdown reports a change only after a pause in typing; `reportChanges` does it at once. */
	onEditorReady?: (editor: Editor, reportChanges: () => void) => void
}

export function MarkdownInlineEditor({
	elementId,
	initialContent,
	isMdx,
	onSave,
	onCancel,
	onEditorReady,
}: MarkdownInlineEditorProps) {
	const editorRef = useRef<HTMLDivElement>(null)
	const editorInstanceRef = useRef<Editor | null>(null)
	const [content, setContent] = useState(initialContent)
	const [isReady, setIsReady] = useState(false)
	const [isDragging, setIsDragging] = useState(false)
	const [uploadProgress, setUploadProgress] = useState<number | null>(null)
	const listStyles = (config.value.listStyles ?? []).filter(style => style.label && style.class)

	// Track active formatting for toolbar highlighting
	const [activeFormats, setActiveFormats] = useState<ActiveFormats>(defaultActiveFormats)
	const {
		linkPopoverState,
		linkPopoverOpen,
		closeLinkPopover,
		toggleLinkPopover,
		applyLink,
		removeLink,
		pageSuggestions,
	} = useLinkPopover(editorInstanceRef, activeFormats)

	// Store initial content in ref to avoid stale closure issues
	const initialContentRef = useRef(initialContent)
	// Track current content in ref for use in callbacks
	const contentRef = useRef(content)
	contentRef.current = content
	// Store onEditorReady in ref to avoid re-initializing editor when callback changes
	const onEditorReadyRef = useRef(onEditorReady)
	onEditorReadyRef.current = onEditorReady
	// Store isMdx in ref for editor initialization
	const isMdxRef = useRef(isMdx ?? false)
	isMdxRef.current = isMdx ?? false

	// Initialize Milkdown editor
	useEffect(() => {
		if (!editorRef.current) return

		let cleanupTracking: (() => void) | undefined
		let reported: string | undefined

		const markdownOf = ({ ctx }: Editor) => ctx.get(serializerCtx)(ctx.get(editorViewCtx).state.doc)
		const report = (markdown: string) => {
			reported = markdown
			setContent(markdown)
			updateMarkdownContent(markdown)
		}
		const reportChanges = () => {
			if (!editorInstanceRef.current) return
			const markdown = markdownOf(editorInstanceRef.current)
			if (markdown !== reported) report(markdown)
		}

		const initEditor = async () => {
			try {
				const builder = Editor.make()
					.config((ctx) => {
						ctx.set(rootCtx, editorRef.current)
						ctx.set(defaultValueCtx, initialContentRef.current)
						ctx.get(listenerCtx).markdownUpdated((_, markdown) => report(markdown))
					})
					.use(commonmark)

				// Styled bullet lists are opt-in: only load the full plugin (and its `-` bullet
				// normalization) when the site configures list styles, so sites that don't use
				// the feature keep their previous list serialization untouched. For .mdx editing
				// without list styles, still load the directive-safety subset so `:::list{.class}`
				// and stray colons don't crash acorn under remark-mdx.
				if (listStyles.length > 0) {
					builder.use(styledListPlugin)
				} else if (isMdxRef.current) {
					builder.use(mdxDirectiveSafetyPlugin)
				}

				builder
					.use(gfm)
					.use(markWhitespacePlugin)
					.use(listener)

				// Add MDX component support for .mdx files
				if (isMdxRef.current) {
					for (const plugin of mdxComponentPlugin) {
						builder.use(plugin as any)
					}
				}

				const editor = await builder.create()

				editorInstanceRef.current = editor
				reported ??= markdownOf(editor)
				setIsReady(true)
				onEditorReadyRef.current?.(editor, reportChanges)

				// Set up selection change listener with shallow equality check
				cleanupTracking = setupFormatTracking(editor, setActiveFormats)
			} catch (error) {
				console.error('Milkdown editor initialization failed:', error)
				showToast(STRINGS.markdown.initFailed, 'error')
			}
		}

		initEditor()

		return () => {
			cleanupTracking?.()
			editorInstanceRef.current?.destroy()
			editorInstanceRef.current = null
		}
	}, [])

	// Adopt content that streams in AFTER the editor mounted with a placeholder.
	// The collections browser opens the modal immediately (empty), then fetches
	// the entry body, so `initialContent` changes once content arrives. The
	// Milkdown instance is created once, so re-seed it here — but only while the
	// user hasn't edited the placeholder yet, so in-progress edits are never lost.
	useEffect(() => {
		if (!isReady) return
		if (initialContent === initialContentRef.current) return
		if (contentRef.current === initialContentRef.current) {
			editorInstanceRef.current?.action(replaceAll(initialContent))
			setContent(initialContent)
		}
		initialContentRef.current = initialContent
	}, [initialContent, isReady])

	const handleSave = useCallback(() => {
		onSave(content)
		resetMarkdownEditorState()
	}, [content, onSave])

	const handleCancel = useCallback(() => {
		onCancel()
		resetMarkdownEditorState()
	}, [onCancel])

	const handleInsertImage = useCallback(() => {
		openMediaLibraryWithCallback((url, alt) => {
			const imageMarkdown = `\n\n![${alt}](${url})\n\n`

			// Insert at cursor position using Milkdown's insert command
			if (editorInstanceRef.current) {
				try {
					editorInstanceRef.current.action(insert(imageMarkdown))
				} catch (error) {
					console.error('Failed to insert image:', error)
					// Fallback: append to content
					const newContent = `${contentRef.current}\n\n![${alt}](${url})`
					setContent(newContent)
					editorInstanceRef.current.action(replaceAll(newContent))
				}
			}
		})
	}, [])

	// Formatting commands
	const runCommand = useCallback(
		(command: Parameters<typeof callCommand>[0]) => {
			if (editorInstanceRef.current) {
				try {
					editorInstanceRef.current.action(callCommand(command))
				} catch (error) {
					console.error('Failed to run command:', error)
				}
			}
		},
		[],
	)

	const handleBold = useCallback(
		() => runCommand(toggleStrongCommand.key),
		[runCommand],
	)
	const handleItalic = useCallback(
		() => runCommand(toggleEmphasisCommand.key),
		[runCommand],
	)
	const handleStrikethrough = useCallback(
		() => runCommand(toggleStrikethroughCommand.key),
		[runCommand],
	)
	const handleQuote = useCallback(() => {
		if (!editorInstanceRef.current) return
		try {
			const view = editorInstanceRef.current.ctx.get(editorViewCtx)
			const { $from } = view.state.selection
			let inBlockquote = false
			for (let depth = $from.depth; depth > 0; depth--) {
				if ($from.node(depth).type.name === 'blockquote') {
					inBlockquote = true
					break
				}
			}
			if (inBlockquote) {
				// Lift selection out of the blockquote (may need multiple lifts for nested wrappers)
				lift(view.state, view.dispatch)
				view.focus()
			} else {
				runCommand(wrapInBlockquoteCommand.key)
			}
		} catch {
			runCommand(wrapInBlockquoteCommand.key)
		}
	}, [runCommand])

	// Check if selection is inside a list of given type
	const checkInList = useCallback(
		(listType: 'bullet_list' | 'ordered_list'): boolean => {
			if (!editorInstanceRef.current) return false
			try {
				const view = editorInstanceRef.current.ctx.get(editorViewCtx)
				return isInListType(view, listType)
			} catch {
				return false
			}
		},
		[],
	)

	// Toggle bullet list - if in bullet list, remove it; otherwise add it
	const handleBulletList = useCallback(() => {
		if (checkInList('bullet_list')) {
			runCommand(liftListItemCommand.key)
		} else {
			runCommand(wrapInBulletListCommand.key)
		}
	}, [runCommand, checkInList])

	// Toggle ordered list - if in ordered list, remove it; otherwise add it
	const handleOrderedList = useCallback(() => {
		if (checkInList('ordered_list')) {
			runCommand(liftListItemCommand.key)
		} else {
			runCommand(wrapInOrderedListCommand.key)
		}
	}, [runCommand, checkInList])

	const handleListStyle = useCallback((listStyle: string | null) => {
		if (!editorInstanceRef.current) return
		try {
			editorInstanceRef.current.action(callCommand(setBulletListStyleCommand.key, listStyle))
		} catch (error) {
			console.error('Failed to set list style:', error)
		}
	}, [])

	const handleInsertHeading = useCallback((level: number) => {
		if (!editorInstanceRef.current) return
		try {
			const view = editorInstanceRef.current.ctx.get(editorViewCtx)
			toggleHeading(view, level)
		} catch (error) {
			console.error('Failed to toggle heading:', error)
		}
	}, [])

	// MDX component insertion
	const handleInsertMdxComponent = useCallback((componentName: string, props: Record<string, string>, children?: string) => {
		if (editorInstanceRef.current) {
			try {
				editorInstanceRef.current.action(callCommand(insertMdxComponentCommand.key, { componentName, props, children }))
			} catch (error) {
				console.error('Failed to insert MDX component:', error)
			}
		}
	}, [])

	const handleOpenMdxPicker = useCallback(() => {
		mdxComponentPickerOpen.value = true
	}, [])

	// Drag and drop handlers for direct image upload
	// Only intercept external file drags — let ProseMirror handle internal drags (node reorder)
	const hasFiles = (e: DragEvent) => e.dataTransfer?.types?.includes('Files') ?? false

	const handleDragOver = useCallback((e: DragEvent) => {
		if (!hasFiles(e)) return
		e.preventDefault()
		e.stopPropagation()
		setIsDragging(true)
	}, [])

	const handleDragLeave = useCallback((e: DragEvent) => {
		if (!hasFiles(e)) return
		e.preventDefault()
		e.stopPropagation()
		setIsDragging(false)
	}, [])

	const handleDrop = useCallback(async (e: DragEvent) => {
		// Only handle external file drops — let ProseMirror handle internal drags (e.g. node reorder)
		if (!hasFiles(e)) return

		e.preventDefault()
		e.stopPropagation()
		setIsDragging(false)

		const files = e.dataTransfer?.files
		if (!files || files.length === 0) return

		const file = files[0]
		if (!file || !file.type.startsWith('image/')) {
			showToast(STRINGS.media.imageRequired, 'error')
			return
		}

		// Upload the image
		setUploadProgress(0)
		try {
			const result = await uploadMedia(config.value, file, (percent) => {
				setUploadProgress(percent)
			})

			if (result.success && result.url) {
				// Empty rather than the file name, which does not describe the image.
				const alt = result.annotation ?? ''
				const imageMarkdown = `\n\n![${alt}](${result.url})\n\n`

				// Insert at cursor position
				if (editorInstanceRef.current) {
					try {
						editorInstanceRef.current.action(insert(imageMarkdown))
						showToast(STRINGS.media.imageInserted, 'success')
					} catch (error) {
						console.error('Failed to insert image:', error)
					}
				}
			} else {
				showToast(result.error || STRINGS.media.uploadFailed, 'error')
			}
		} catch (error) {
			showToast(STRINGS.media.uploadFailed, 'error')
		} finally {
			setUploadProgress(null)
		}
	}, [])

	// Handle paste for images
	const handlePaste = useCallback(async (e: ClipboardEvent) => {
		const items = e.clipboardData?.items
		if (!items) return

		for (const item of items) {
			if (item.type.startsWith('image/')) {
				e.preventDefault()
				const file = item.getAsFile()
				if (!file) continue

				setUploadProgress(0)
				try {
					const result = await uploadMedia(config.value, file, (percent) => {
						setUploadProgress(percent)
					})

					if (result.success && result.url) {
						const alt = result.annotation || 'Pasted image'
						const imageMarkdown = `\n\n![${alt}](${result.url})\n\n`

						if (editorInstanceRef.current) {
							editorInstanceRef.current.action(insert(imageMarkdown))
							showToast(STRINGS.media.imageInserted, 'success')
						}
					} else {
						showToast(result.error || STRINGS.media.uploadFailed, 'error')
					}
				} catch (error) {
					showToast(STRINGS.media.uploadFailed, 'error')
				} finally {
					setUploadProgress(null)
				}
				break
			}
		}
	}, [])

	return (
		<div
			class="markdown-inline-editor flex flex-col h-full min-h-0"
			data-cms-ui
			data-element-id={elementId}
		>
			{/* Formatting Toolbar. No backdrop blur here: inside the blurred overlay, Chrome left the whole bar unpainted. */}
			<div class="flex items-center gap-1 px-4 py-3 border-b border-white/10 bg-cms-dark/50 flex-wrap shrink-0 sticky top-0 z-50">
				{/* Text Formatting */}
				<div class="flex items-center gap-0.5 mr-2">
					<ToolbarButton
						onClick={handleBold}
						title="Bold (Ctrl+B)"
						active={activeFormats.bold}
					>
						<svg
							class="w-4 h-4"
							fill="none"
							stroke="currentColor"
							viewBox="0 0 24 24"
							stroke-width="2.5"
						>
							<path
								stroke-linecap="round"
								stroke-linejoin="round"
								d="M6 4h8a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"
							/>
							<path
								stroke-linecap="round"
								stroke-linejoin="round"
								d="M6 12h9a4 4 0 0 1 4 4 4 4 0 0 1-4 4H6z"
							/>
						</svg>
					</ToolbarButton>
					<ToolbarButton
						onClick={handleItalic}
						title="Italic (Ctrl+I)"
						active={activeFormats.italic}
					>
						<svg
							class="w-4 h-4"
							fill="none"
							stroke="currentColor"
							viewBox="0 0 24 24"
							stroke-width="2"
						>
							<line x1="19" y1="4" x2="10" y2="4" />
							<line x1="14" y1="20" x2="5" y2="20" />
							<line x1="15" y1="4" x2="9" y2="20" />
						</svg>
					</ToolbarButton>
					<ToolbarButton
						onClick={handleStrikethrough}
						title="Strikethrough"
						active={activeFormats.strikethrough}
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
								d="M6 12h12M6 12a4 4 0 0 1 4-4h4a4 4 0 0 1 0 8H10a4 4 0 0 1-4-4z"
							/>
						</svg>
					</ToolbarButton>
				</div>

				{/* Divider */}
				<div class="w-px h-5 bg-white/20 mx-1" />

				{/* Headings */}
				<div class="flex items-center gap-0.5 mr-2">
					<ToolbarButton
						onClick={() => handleInsertHeading(1)}
						title="Heading 1"
						active={activeFormats.heading === 1}
						compact
					>
						<span class="text-xs font-bold">H1</span>
					</ToolbarButton>
					<ToolbarButton
						onClick={() => handleInsertHeading(2)}
						title="Heading 2"
						active={activeFormats.heading === 2}
						compact
					>
						<span class="text-xs font-bold">H2</span>
					</ToolbarButton>
					<ToolbarButton
						onClick={() => handleInsertHeading(3)}
						title="Heading 3"
						active={activeFormats.heading === 3}
						compact
					>
						<span class="text-xs font-bold">H3</span>
					</ToolbarButton>
					<ToolbarButton
						onClick={() => handleInsertHeading(4)}
						title="Heading 4"
						active={activeFormats.heading === 4}
						compact
					>
						<span class="text-xs font-bold">H4</span>
					</ToolbarButton>
				</div>

				{/* Divider */}
				<div class="w-px h-5 bg-white/20 mx-1" />

				{/* Lists & Quote */}
				<div class="flex items-center gap-0.5 mr-2">
					<ToolbarButton
						onClick={handleBulletList}
						title="Bullet List"
						active={activeFormats.bulletList}
					>
						<svg
							class="w-4 h-4"
							fill="none"
							stroke="currentColor"
							viewBox="0 0 24 24"
							stroke-width="2"
						>
							<line x1="9" y1="6" x2="20" y2="6" />
							<line x1="9" y1="12" x2="20" y2="12" />
							<line x1="9" y1="18" x2="20" y2="18" />
							<circle cx="4" cy="6" r="1.5" fill="currentColor" />
							<circle cx="4" cy="12" r="1.5" fill="currentColor" />
							<circle cx="4" cy="18" r="1.5" fill="currentColor" />
						</svg>
					</ToolbarButton>
					<ToolbarButton
						onClick={handleOrderedList}
						title="Numbered List"
						active={activeFormats.orderedList}
					>
						<svg
							class="w-4 h-4"
							fill="none"
							stroke="currentColor"
							viewBox="0 0 24 24"
							stroke-width="2"
						>
							<line x1="10" y1="6" x2="21" y2="6" />
							<line x1="10" y1="12" x2="21" y2="12" />
							<line x1="10" y1="18" x2="21" y2="18" />
							<text x="3" y="8" font-size="7" fill="currentColor" stroke="none">
								1
							</text>
							<text
								x="3"
								y="14"
								font-size="7"
								fill="currentColor"
								stroke="none"
							>
								2
							</text>
							<text
								x="3"
								y="20"
								font-size="7"
								fill="currentColor"
								stroke="none"
							>
								3
							</text>
						</svg>
					</ToolbarButton>
					{listStyles.length > 0 && (
						<select
							class={cn(
								'h-8 max-w-40 rounded-cms-sm border border-white/15 bg-cms-dark px-2 text-xs text-white/90 outline-none transition-colors',
								'hover:bg-white/10 focus:border-cms-primary focus:ring-1 focus:ring-cms-primary',
								!activeFormats.bulletList && 'opacity-60',
							)}
							title="List style"
							value={activeFormats.listStyle ?? ''}
							onChange={(event) => handleListStyle((event.currentTarget as HTMLSelectElement).value || null)}
						>
							<option value="">Default</option>
							{listStyles.map(style => <option key={style.class} value={style.class}>{style.label}</option>)}
						</select>
					)}
					<ToolbarButton
						onClick={handleQuote}
						title="Quote"
						active={activeFormats.blockquote}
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
								d="M3 6v12M7 6v12M11 6h10M11 12h7M11 18h4"
							/>
						</svg>
					</ToolbarButton>
				</div>

				{/* Divider */}
				<div class="w-px h-5 bg-white/20 mx-1" />

				{/* Links & Images */}
				<div class="flex items-center gap-0.5">
					<ToolbarButton
						onClick={toggleLinkPopover}
						title={activeFormats.link ? 'Edit Link' : 'Insert Link'}
						active={activeFormats.link || linkPopoverOpen}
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
								d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1"
							/>
						</svg>
					</ToolbarButton>
					<ToolbarButton onClick={handleInsertImage} title="Insert Image">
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
								d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
							/>
						</svg>
					</ToolbarButton>
					{isMdx && (
						<>
							{/* Divider */}
							<div class="w-px h-5 bg-white/20 mx-1" />
							<ToolbarButton onClick={handleOpenMdxPicker} title="Insert Component">
								<MdxComponentIcon size="md" />
							</ToolbarButton>
						</>
					)}
				</div>
			</div>

			{/* Editor */}
			<div
				class={`flex-1 min-h-0 overflow-auto relative transition-colors ${isDragging ? 'bg-cms-primary/10' : ''}`}
				onDragOver={handleDragOver}
				onDragLeave={handleDragLeave}
				onDrop={handleDrop}
				onPaste={handlePaste}
			>
				{/* Link edit popover — overlays the top of the editor so it doesn't push content */}
				{linkPopoverState && (
					<div class="absolute top-0 left-0 right-0 z-40">
						<LinkEditPopover
							initialUrl={linkPopoverState.href}
							suggestions={pageSuggestions}
							onApply={applyLink}
							onRemove={linkPopoverState.isEdit ? removeLink : undefined}
							onClose={closeLinkPopover}
						/>
					</div>
				)}
				<div
					ref={editorRef}
					class="milkdown-editor milkdown-dark prose prose-invert prose-sm max-w-none p-6 min-h-75 focus:outline-none"
					data-cms-ui
				/>

				{/* Drag overlay */}
				{isDragging && (
					<div class="absolute inset-0 flex items-center justify-center bg-cms-primary/10 border-2 border-dashed border-cms-primary rounded-lg pointer-events-none">
						<div class="flex flex-col items-center gap-2 text-cms-primary">
							<svg
								class="w-10 h-10"
								fill="none"
								stroke="currentColor"
								viewBox="0 0 24 24"
								stroke-width="1.5"
							>
								<path
									stroke-linecap="round"
									stroke-linejoin="round"
									d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z"
								/>
							</svg>
							<span class="font-medium">Drop image to upload</span>
						</div>
					</div>
				)}

				{/* Upload progress */}
				{uploadProgress !== null && (
					<div class="absolute inset-0 flex items-center justify-center bg-cms-dark/80">
						<div class="flex flex-col items-center gap-3">
							<div class="w-48 h-2 bg-white/10 rounded-full overflow-hidden">
								<div
									class="h-full bg-cms-primary transition-all duration-200 rounded-full"
									style={{ width: `${uploadProgress}%` }}
								/>
							</div>
							<span class="text-sm text-white font-medium">
								Uploading... {uploadProgress}%
							</span>
						</div>
					</div>
				)}

				{/* Loading state */}
				{!isReady && (
					<div class="absolute inset-0 flex items-center justify-center bg-cms-dark/80">
						<Spinner size="lg" className="text-cms-primary" />
					</div>
				)}
			</div>

			{/* MDX Component Picker */}
			{isMdx && <MdxComponentPicker onInsert={handleInsertMdxComponent} />}
		</div>
	)
}

interface ToolbarButtonProps {
	onClick: () => void
	title: string
	children: preact.ComponentChildren
	active?: boolean
	/** Use tighter padding suitable for text-only labels like H1/H2 */
	compact?: boolean
}

function ToolbarButton({
	onClick,
	title,
	children,
	active,
	compact,
}: ToolbarButtonProps) {
	return (
		<button
			type="button"
			onClick={onClick}
			class={cn(
				'rounded-cms-sm transition-colors',
				compact ? 'px-2 pt-0.5 pb-1' : 'p-2',
				active
					? 'bg-cms-primary text-cms-primary-text'
					: 'hover:bg-white/10 text-white/70 hover:text-white',
			)}
			title={title}
			data-cms-ui
		>
			{children}
		</button>
	)
}
