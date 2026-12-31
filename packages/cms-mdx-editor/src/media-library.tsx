/**
 * Media library modal — browse folders, filter/search, upload (button + drag-drop),
 * create folders, and select an asset. React port of `@nuasite/cms`'s in-iframe
 * `media-library.tsx`, driven by an injected `MediaSource` (the host's CmsClient)
 * instead of the old signals/markdown-api globals. Self-contained light-theme
 * inline styles so it renders in any host.
 *
 * Opened from the body/slot toolbar (insert an image into prose) and from `image`
 * props in the block card. An item whose source stores annotations gets a separate
 * "Alt" action for its default alt text (`MediaAnnotationEditor`), apart from the
 * tile itself, so editing it never inserts the image. Degrades gracefully when the
 * sidecar has no media adapter (`501`): the gallery shows an "unavailable" hint and
 * the manual-URL path stays usable upstream.
 *
 * The listing is paged: each folder is read one `PAGE_SIZE` page at a time and the
 * rest is pulled in by an explicit "Load more".
 *
 * The type tabs are a server filter (`?type=`), so switching one starts a fresh
 * listing rather than narrowing the loaded pages — its first page is already the
 * answer. Search is not, and an endpoint that does not know `?type=` says so by
 * omitting `appliedType`; either case falls back to filtering here, which means
 * draining the remaining pages first so a match on page 3 is not reported missing.
 * See `Listing` and the drain effect for how that stays bounded and cancellable.
 */
import {
	filterMediaItems,
	type MediaFolderItem,
	type MediaItem,
	type MediaListResult,
	type MediaTypeFilter,
	VIDEO_UPLOAD_ACCEPT,
} from '@nuasite/cms-types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MediaAnnotationEditor } from './media-annotation-editor'
import { isMediaUnavailableError, type MediaContext, type MediaSource } from './media-source'

/**
 * Items per listing request. Above the server's default of 50 so most folders are
 * one page, low enough that the first paint does not fetch hundreds of thumbnails.
 */
const PAGE_SIZE = 60

/**
 * Items per request while a filter is draining the folder. The filter runs over loaded
 * items only, so turning one on pulls every remaining page — at `PAGE_SIZE` that is one
 * round trip per 60 files, and against the hosted BFF each of those makes the sidecar
 * re-walk the project for its image scan. 200 is the tightest cap on the way (the BFF's),
 * so asking for more only gets clamped.
 */
const DRAIN_PAGE_SIZE = 200

/**
 * Hard cap on the pages followed for one folder. The cursor checks below already
 * stop a server that repeats or drops its cursor; this is the backstop for one that
 * keeps minting fresh ones — a client-side infinite loop must not be reachable.
 */
const MAX_PAGES = 200

/**
 * Paging state for one folder. A folder switch replaces the whole object, so its
 * identity doubles as the request token: a response whose listing is no longer
 * `listingRef.current` belongs to a folder the user has left and is dropped.
 */
interface Listing {
	folder: string
	/**
	 * The tab this listing was requested under. It travels with the listing because the server may
	 * have filtered by it, which makes the pages — and their cursors — specific to it: switching
	 * tabs starts a new listing rather than re-filtering the loaded one.
	 */
	type: MediaTypeFilter
	/** Cursor for the next page; `undefined` once the listing is exhausted. */
	cursor: string | undefined
	/** Cursors already followed — one coming back means the server is not advancing. */
	seen: Set<string>
	pages: number
	/** A request is in flight for this listing (guards double-clicks and re-entry). */
	busy: boolean
	/** The last page failed; the drain stops until the user retries. */
	failed: boolean
}

function createListing(folder: string, type: MediaTypeFilter): Listing {
	return { folder, type, cursor: undefined, seen: new Set(), pages: 0, busy: false, failed: false }
}

/**
 * The cursor to follow after `result`, or `undefined` when the listing ends.
 * `stalled` marks an end nobody asked for: the page claims more but hands back no
 * usable cursor (missing, or one already followed), or the page cap is reached.
 */
function advance(result: MediaListResult, listing: Listing): { cursor: string | undefined; stalled: boolean } {
	if (!result.hasMore) return { cursor: undefined, stalled: false }
	const cursor = result.cursor
	if (cursor === undefined || listing.seen.has(cursor) || listing.pages >= MAX_PAGES) return { cursor: undefined, stalled: true }
	listing.seen.add(cursor)
	return { cursor, stalled: false }
}

/**
 * Fold a page's folder list into the one on screen. Every page is supposed to carry
 * the full list for the listed directory, so after page 1 this is normally a no-op.
 * Merging rather than replacing keeps the list intact when a page omits it, and
 * keeps a folder the user just created from being wiped by the next page.
 */
function mergeFolders(current: MediaFolderItem[], incoming: MediaFolderItem[]): MediaFolderItem[] {
	if (incoming.length === 0) return current
	const merged = new Map(current.map(folder => [folder.path, folder]))
	let added = false
	for (const folder of incoming) {
		if (merged.has(folder.path)) continue
		merged.set(folder.path, folder)
		added = true
	}
	return added ? [...merged.values()].sort((a, b) => a.name.localeCompare(b.name)) : current
}

const TYPE_FILTERS: Array<{ value: MediaTypeFilter; label: string }> = [
	{ value: 'all', label: 'All' },
	{ value: 'photo', label: 'Photos' },
	{ value: 'graphic', label: 'Graphics' },
	{ value: 'video', label: 'Videos' },
	{ value: 'document', label: 'Documents' },
]

export interface MediaLibraryProps {
	media: MediaSource
	context?: MediaContext
	/** Field name uploads are filed under (e.g. the image prop name, or 'body'). */
	field?: string
	/** File-input `accept`. Defaults to images, PDF and MP4/WebM video. */
	accept?: string
	/**
	 * `alt` is what to prefill — the item's default alt text, else its file name. `annotation` is
	 * the default alt text alone, absent when none was ever set, for a caller that must not take a
	 * file name for a description.
	 */
	onSelect: (url: string, alt?: string, annotation?: string) => void
	onClose: () => void
}

// ---- inline styles (light theme) ----
const backdrop: React.CSSProperties = {
	position: 'fixed',
	inset: 0,
	background: 'rgba(0,0,0,0.45)',
	display: 'flex',
	alignItems: 'center',
	justifyContent: 'center',
	zIndex: 1100,
}
const modal: React.CSSProperties = {
	width: 'min(760px, 94vw)',
	maxHeight: '82vh',
	display: 'flex',
	flexDirection: 'column',
	background: '#fff',
	border: '1px solid #d4d4d8',
	borderRadius: 12,
	boxShadow: '0 16px 48px rgba(0,0,0,0.28)',
	overflow: 'hidden',
	fontSize: 13,
	color: '#27272a',
}
const headerBar: React.CSSProperties = {
	display: 'flex',
	alignItems: 'center',
	justifyContent: 'space-between',
	padding: '12px 16px',
	borderBottom: '1px solid #ececed',
}
const controls: React.CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10, padding: '12px 16px', borderBottom: '1px solid #ececed' }
const row: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 8 }
// The buttons do not shrink, so on a phone the row wraps instead of running out of the modal.
const wrappingRow: React.CSSProperties = { ...row, flexWrap: 'wrap' }
const input: React.CSSProperties = {
	flex: '1 1 120px',
	// Without it the field keeps the browser's default width and pushes the buttons out.
	minWidth: 0,
	border: '1px solid #d4d4d8',
	borderRadius: 6,
	padding: '6px 10px',
	font: 'inherit',
	outline: 'none',
}
const btn: React.CSSProperties = {
	border: '1px solid #d4d4d8',
	background: '#fff',
	borderRadius: 6,
	padding: '6px 12px',
	font: 'inherit',
	cursor: 'pointer',
	color: '#3f3f46',
	whiteSpace: 'nowrap',
}
const primaryBtn: React.CSSProperties = { ...btn, background: '#2563eb', borderColor: '#2563eb', color: '#fff' }
// `gridAutoRows: max-content` is load-bearing, not tidying. This grid is BOTH the modal's
// scrolling pane and the grid, so the flex layout hands it a definite height — and an
// implicit `auto` row then takes an equal share of that height instead of sizing to its
// items, because a tile's `aspect-ratio` height does not contribute to track sizing. The
// tiles still resolved to a square from their width, so every one of them overflowed a row
// a third of its height and painted over its neighbours (a 780px pane gave 10 rows of 66px
// to 175px tiles). Sizing rows to their content decouples them from the pane's height.
// `align-content` does not help — measured. The sibling library in `@nuasite/cms` avoids
// this by keeping the scroller and the grid as separate elements.
const grid: React.CSSProperties = {
	display: 'grid',
	gridTemplateColumns: 'repeat(4, 1fr)',
	gridAutoRows: 'max-content',
	gap: 10,
	padding: 16,
	overflowY: 'auto',
}
const tileCell: React.CSSProperties = { position: 'relative' }
const tile: React.CSSProperties = {
	position: 'relative',
	width: '100%',
	aspectRatio: '1 / 1',
	border: '1px solid #e4e4e7',
	borderRadius: 8,
	overflow: 'hidden',
	cursor: 'pointer',
	background: '#fafafa',
	padding: 0,
	display: 'flex',
	flexDirection: 'column',
	alignItems: 'center',
	justifyContent: 'center',
	gap: 6,
}
const altAction: React.CSSProperties = {
	position: 'absolute',
	top: 6,
	right: 6,
	border: '1px solid #d4d4d8',
	background: 'rgba(255,255,255,0.92)',
	borderRadius: 4,
	padding: '1px 6px',
	font: 'inherit',
	fontSize: 11,
	color: '#3f3f46',
	cursor: 'pointer',
}
const emptyPanel: React.CSSProperties = { padding: 32, textAlign: 'center', color: '#a1a1aa' }
const pagerBar: React.CSSProperties = {
	display: 'flex',
	alignItems: 'center',
	justifyContent: 'center',
	gap: 8,
	padding: '8px 16px',
	borderTop: '1px solid #ececed',
	fontSize: 12,
	color: '#71717a',
}
const tileCaption: React.CSSProperties = {
	position: 'absolute',
	left: 0,
	right: 0,
	bottom: 0,
	padding: '4px 6px',
	fontSize: 11,
	color: '#fff',
	background: 'linear-gradient(to top, rgba(0,0,0,0.65), transparent)',
	textAlign: 'left',
	whiteSpace: 'nowrap',
	overflow: 'hidden',
	textOverflow: 'ellipsis',
}

export function MediaLibrary(
	{ media, context, field, accept = `image/*,application/pdf,${VIDEO_UPLOAD_ACCEPT}`, onSelect, onClose }: MediaLibraryProps,
) {
	const [items, setItems] = useState<MediaItem[]>([])
	const [folders, setFolders] = useState<MediaFolderItem[]>([])
	const [currentFolder, setCurrentFolder] = useState('')
	const [searchQuery, setSearchQuery] = useState('')
	const [typeFilter, setTypeFilter] = useState<MediaTypeFilter>('all')
	/** First page of the current folder — the grid is replaced by a placeholder. */
	const [loading, setLoading] = useState(false)
	/** A follow-up page — the grid stays on screen underneath. */
	const [loadingMore, setLoadingMore] = useState(false)
	const [hasMore, setHasMore] = useState(false)
	/** The server said it applied the tab (`appliedType`), so these pages need no filtering here. */
	const [serverFiltered, setServerFiltered] = useState(false)
	/**
	 * The last page was server filtered yet came back short of what was asked for. A server bounds
	 * the work one filtered page may do, so a sparse tab can end a page early (even empty) with
	 * more still to come; the gallery keeps pulling rather than show a short page as the answer.
	 */
	const [shortPage, setShortPage] = useState(false)
	/**
	 * How many pages have landed, ever. The drain effect's trigger: it has to re-run once per page,
	 * and neither `items` nor the loading flags can carry that. A page whose items are the same
	 * array React already holds re-renders nothing (`Object.is` bails the update out), and a flag
	 * can flip back before React re-renders at all. A number that only ever goes up cannot do
	 * either — including across the reset a folder or tab switch performs.
	 */
	const [pagesLanded, setPagesLanded] = useState(0)
	const [unavailable, setUnavailable] = useState(false)
	const [uploading, setUploading] = useState(false)
	const [errorMsg, setErrorMsg] = useState<string | null>(null)
	const [showNewFolder, setShowNewFolder] = useState(false)
	const [newFolderName, setNewFolderName] = useState('')
	const [annotating, setAnnotating] = useState<MediaItem | null>(null)
	const fileInputRef = useRef<HTMLInputElement>(null)
	const listingRef = useRef<Listing>(createListing('', 'all'))
	const mountedRef = useRef(true)

	useEffect(() => {
		mountedRef.current = true
		return () => {
			mountedRef.current = false
		}
	}, [])

	/**
	 * Fetch one page for `listing` and append it. Everything that touches state is
	 * gated on the listing still being the current one and the modal still being
	 * mounted, so a response that arrives after a folder switch or an unmount is
	 * dropped instead of landing in the wrong list.
	 */
	const loadPage = useCallback(async (listing: Listing, pageSize = PAGE_SIZE) => {
		if (listing.busy || listingRef.current !== listing) return
		const first = listing.pages === 0
		listing.busy = true
		listing.failed = false
		if (first) setLoading(true)
		else setLoadingMore(true)
		setErrorMsg(null)
		try {
			const result = await media.listMedia({
				folder: listing.folder || undefined,
				limit: pageSize,
				cursor: listing.cursor,
				type: listing.type,
			})
			if (!mountedRef.current || listingRef.current !== listing) return
			listing.pages += 1
			setPagesLanded(landed => landed + 1)
			setServerFiltered(result.appliedType === listing.type)
			setShortPage(result.appliedType === listing.type && result.items.length < pageSize)
			setFolders(prev => mergeFolders(prev, result.folders))
			setItems(prev => (first ? result.items : [...prev, ...result.items]))
			const next = advance(result, listing)
			listing.cursor = next.cursor
			setHasMore(next.cursor !== undefined)
			if (next.stalled) setErrorMsg('Stopped loading this folder early — some files are not shown.')
		} catch (err: unknown) {
			if (!mountedRef.current || listingRef.current !== listing) return
			listing.failed = true
			if (isMediaUnavailableError(err)) {
				setUnavailable(true)
				setHasMore(false)
			} else {
				// Keep the cursor: the pager stays on screen and doubles as a retry.
				setErrorMsg(err instanceof Error ? err.message : 'Failed to load media')
			}
		} finally {
			listing.busy = false
			if (mountedRef.current && listingRef.current === listing) {
				setLoading(false)
				setLoadingMore(false)
			}
		}
	}, [media])

	// A folder or tab switch starts a brand-new listing; the old one is abandoned mid-flight. The
	// tab is part of the request, so its pages and cursors belong to it and cannot be reused.
	useEffect(() => {
		const listing = createListing(currentFolder, typeFilter)
		listingRef.current = listing
		setItems([])
		setFolders([])
		setHasMore(false)
		setServerFiltered(false)
		setShortPage(false)
		void loadPage(listing)
	}, [currentFolder, typeFilter, loadPage])

	const query = searchQuery.trim().toLowerCase()
	const filterActive = query !== '' || typeFilter !== 'all'
	/** What the loaded pages still have to be narrowed by here, on top of whatever the server did. */
	const clientFilter = query !== '' || (typeFilter !== 'all' && !serverFiltered)

	/**
	 * A filter this side of the wire only sees what is loaded, so on a paged listing it would
	 * report "no matches" for a file sitting on page 3. Drain the remaining pages while one is
	 * on — one page per landed page (see `pagesLanded`), so the drain is interruptible by a folder
	 * switch, stops on error and never runs unbounded.
	 *
	 * A tab the server filtered needs none of this: a full page is already the answer, and the
	 * pager pulls the rest the ordinary way. Only a search, or a tab against an endpoint that does
	 * not know `?type=`, still drains. A server-filtered page that came back short with more to
	 * come (see `shortPage`) is topped up the same way, one ordinary page at a time, until a full
	 * one lands or the listing ends; `MAX_PAGES` bounds it like any other listing.
	 */
	const drain = filterActive && clientFilter
	useEffect(() => {
		if (!drain && !shortPage) return
		const listing = listingRef.current
		if (listing.busy || listing.failed || listing.cursor === undefined) return
		void loadPage(listing, drain ? DRAIN_PAGE_SIZE : PAGE_SIZE)
	}, [drain, shortPage, pagesLanded, loadPage])

	const navigateToFolder = (folder: string) => {
		setSearchQuery('')
		setCurrentFolder(folder)
	}

	const handleUpload = async (file: File) => {
		setUploading(true)
		setErrorMsg(null)
		try {
			const result = await media.uploadMedia(file, { ...context, field, folder: currentFolder || undefined })
			if (result.success && result.url) {
				// Astro image() uploads return entry-relative paths (`./foo.jpg`) that live
				// under src/content, not the media adapter — select directly, don't list.
				if (result.url.startsWith('./')) {
					onSelect(result.url, result.annotation ?? '', result.annotation)
					return
				}
				const newItem: MediaItem = {
					id: result.id ?? result.url,
					url: result.url,
					filename: result.filename ?? file.name,
					annotation: result.annotation,
					annotationEditable: result.annotationEditable,
					contentType: file.type || 'application/octet-stream',
					folder: currentFolder || undefined,
				}
				setItems(prev => [newItem, ...prev])
			} else {
				setErrorMsg(result.error ?? 'Upload failed')
			}
		} catch (err: unknown) {
			if (isMediaUnavailableError(err)) setUnavailable(true)
			else setErrorMsg(err instanceof Error ? err.message : 'Upload failed')
		} finally {
			setUploading(false)
		}
	}

	const handleCreateFolder = async () => {
		const name = newFolderName.trim()
		if (!name || !media.createFolder) return
		if (/[/\\:*?"<>|]/.test(name)) {
			setErrorMsg('Invalid folder name')
			return
		}
		const folderPath = currentFolder ? `${currentFolder}/${name}` : name
		try {
			const result = await media.createFolder(folderPath)
			if (result.success) {
				setFolders(prev => [...prev, { name, path: folderPath }].sort((a, b) => a.name.localeCompare(b.name)))
			} else {
				setErrorMsg(result.error ?? 'Failed to create folder')
			}
		} catch (err: unknown) {
			setErrorMsg(err instanceof Error ? err.message : 'Failed to create folder')
		}
		setNewFolderName('')
		setShowNewFolder(false)
	}

	const updateAnnotation = media.updateMediaAnnotation?.bind(media)

	const annotationSaved = (id: string, annotation: string) => {
		setItems(prev => prev.map(item => (item.id === id ? { ...item, annotation } : item)))
		setAnnotating(null)
	}

	// Applied even when the server already did: it is the same shared predicate, so it is a no-op
	// on a filtered page, and depending on `serverFiltered` here would only add a way to be wrong.
	const filteredItems = useMemo(() => {
		const byType = filterMediaItems(items, typeFilter)
		return query === '' ? byType : byType.filter(i => i.filename.toLowerCase().includes(query))
	}, [items, typeFilter, query])

	const breadcrumbs = useMemo(() => {
		if (!currentFolder) return []
		const parts = currentFolder.split('/')
		return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }))
	}, [currentFolder])

	/**
	 * Folders are hidden while a filter is on — a filter describes files, and a folder cannot
	 * match one. The empty check below reads this rather than `folders`, or a filtered listing
	 * with no matches but a folder in the tree would take the grid branch and render an empty
	 * one: a few pixels of padding where the "Searching…" panel belongs.
	 */
	const visibleFolders = filterActive ? [] : folders

	return (
		<div style={backdrop} onMouseDown={onClose} data-cms-ui="">
			<div
				style={modal}
				onMouseDown={e => e.stopPropagation()}
				onDrop={e => {
					e.preventDefault()
					const file = e.dataTransfer.files[0]
					if (file) void handleUpload(file)
				}}
				onDragOver={e => e.preventDefault()}
			>
				<div style={headerBar}>
					<strong style={{ fontSize: 15 }}>Media Library</strong>
					<button type="button" style={{ ...btn, border: 'none', fontSize: 18, lineHeight: 1, padding: 2 }} onClick={onClose} aria-label="Close">×</button>
				</div>

				<div style={controls}>
					{breadcrumbs.length > 0
						? (
							<div style={{ ...row, gap: 4, fontSize: 12, color: '#71717a' }}>
								<button type="button" style={{ ...btn, border: 'none', padding: '0 2px' }} onClick={() => navigateToFolder('')}>root</button>
								{breadcrumbs.map((c, i) => (
									<span key={c.path} style={row}>
										<span>/</span>
										{i === breadcrumbs.length - 1
											? <span style={{ color: '#27272a', fontWeight: 600 }}>{c.name}</span>
											: <button type="button" style={{ ...btn, border: 'none', padding: '0 2px' }} onClick={() => navigateToFolder(c.path)}>{c.name}</button>}
									</span>
								))}
							</div>
						)
						: null}

					<div style={wrappingRow}>
						<input style={input} placeholder="Search files…" value={searchQuery} onChange={e => setSearchQuery(e.target.value)} />
						{media.createFolder ? <button type="button" style={btn} onClick={() => setShowNewFolder(v => !v)}>New folder</button> : null}
						<button type="button" style={primaryBtn} disabled={unavailable || uploading} onClick={() => fileInputRef.current?.click()}>
							{uploading ? 'Uploading…' : 'Upload'}
						</button>
						<input
							ref={fileInputRef}
							type="file"
							accept={accept}
							style={{ display: 'none' }}
							onChange={e => {
								const file = e.target.files?.[0]
								if (file) void handleUpload(file)
								e.target.value = ''
							}}
						/>
					</div>

					<div style={{ ...wrappingRow, gap: 4 }}>
						{TYPE_FILTERS.map(f => (
							<button
								key={f.value}
								type="button"
								style={{
									...btn,
									// Narrower on a phone, so the tabs stay on one line down to 360 px.
									padding: '3px min(10px, 1.9vw)',
									fontSize: 12,
									// Same shorthand as `btn`, not `borderColor` — mixing the two makes React
									// warn when the selection moves and it has to drop the longhand again.
									...(typeFilter === f.value ? { background: '#2563eb', border: '1px solid #2563eb', color: '#fff' } : {}),
								}}
								onClick={() => setTypeFilter(f.value)}
							>
								{f.label}
							</button>
						))}
					</div>

					{showNewFolder && media.createFolder
						? (
							<div style={row}>
								<input
									style={input}
									autoFocus
									placeholder="Folder name…"
									value={newFolderName}
									onChange={e => setNewFolderName(e.target.value)}
									onKeyDown={e => {
										if (e.key === 'Enter') void handleCreateFolder()
										if (e.key === 'Escape') {
											setShowNewFolder(false)
											setNewFolderName('')
										}
									}}
								/>
								<button type="button" style={primaryBtn} onClick={() => void handleCreateFolder()}>Create</button>
							</div>
						)
						: null}

					{unavailable ? <div style={{ fontSize: 12, color: '#a16207' }}>Media uploads are not configured for this project.</div> : null}
					{errorMsg ? <div style={{ fontSize: 12, color: '#dc2626' }}>{errorMsg}</div> : null}
				</div>

				{annotating && updateAnnotation
					? (
						<MediaAnnotationEditor
							item={annotating}
							save={annotation => updateAnnotation(annotating.id, annotation)}
							onSaved={annotation => annotationSaved(annotating.id, annotation)}
							onCancel={() => setAnnotating(null)}
						/>
					)
					: loading
					? <div style={emptyPanel}>Loading…</div>
					: visibleFolders.length === 0 && filteredItems.length === 0
					? (
						// Never claim "no matches" while more pages are still coming in.
						<div style={emptyPanel}>
							{loadingMore
								? (filterActive ? 'Searching…' : 'Loading…')
								: filterActive && hasMore
								? 'No matches loaded yet.'
								: filterActive
								? 'No matching files.'
								: 'No files yet. Upload one to get started.'}
						</div>
					)
					: (
						<div style={grid}>
							{visibleFolders.map(folder => (
								<button
									key={folder.path}
									type="button"
									style={tile}
									onClick={() => navigateToFolder(folder.path)}
									title={folder.name}
									data-cms-media-folder={folder.path}
								>
									<span style={{ fontSize: 30 }}>📁</span>
									<span style={{ fontSize: 12, color: '#52525b', maxWidth: '90%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
										{folder.name}
									</span>
								</button>
							))}
							{filteredItems.map(item => (
								<div key={item.id} style={tileCell}>
									<button
										type="button"
										style={tile}
										title={item.filename}
										data-cms-media-item={item.id}
										// `??`, not `||`: an annotation of '' is a deliberately empty alt.
										onClick={() => onSelect(item.url, item.annotation ?? (item.filename || 'Image'), item.annotation)}
									>
										{item.contentType.startsWith('image/')
											? (
												<img
													src={item.thumbnailUrl ?? item.url}
													alt={item.annotation || item.filename}
													// `contain`, not `cover`: this grid exists to tell one asset from another, and a
													// square crop of a wide photo throws away the part that identifies it.
													style={{ width: '100%', height: '100%', objectFit: 'contain' }}
												/>
											)
											: item.contentType.startsWith('video/')
											? (
												<video
													src={item.thumbnailUrl ?? item.url}
													muted
													playsInline
													preload="metadata"
													style={{ width: '100%', height: '100%', objectFit: 'contain', background: '#000' }}
												/>
											)
											: <span style={{ fontSize: 30 }}>{item.contentType === 'application/pdf' ? '📄' : '📎'}</span>}
										<span style={tileCaption}>{item.filename}</span>
									</button>
									{item.annotationEditable && updateAnnotation && item.contentType.startsWith('image/')
										? (
											<button
												type="button"
												style={altAction}
												title="Edit the default alt text"
												data-cms-media-alt={item.id}
												onClick={() => setAnnotating(item)}
											>
												Alt
											</button>
										)
										: null}
								</div>
							))}
						</div>
					)}

				{!loading && !annotating && hasMore
					? (
						<div style={pagerBar}>
							{loadingMore
								? <span>{drain ? `Searching the whole folder… ${items.length} files scanned` : filterActive ? 'Searching…' : 'Loading…'}</span>
								: (
									<button type="button" style={btn} onClick={() => void loadPage(listingRef.current)}>
										Load more
									</button>
								)}
						</div>
					)
					: null}

				<div style={{ padding: '10px 16px', borderTop: '1px solid #ececed', fontSize: 12, color: '#a1a1aa', textAlign: 'center' }}>
					Drag and drop a file here to upload{currentFolder ? ` to ${currentFolder}` : ''}.
				</div>
			</div>
		</div>
	)
}
