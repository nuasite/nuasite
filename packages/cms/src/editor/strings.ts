/**
 * Central catalog of editor UI strings. Step 1 of i18n groundwork — no locale
 * switching yet. Parametrized messages are functions so a future `t(key, vars)`
 * helper can swap them in without touching call sites.
 */
import type { SplitListReason } from '../list-item.ts'
import type { PropLock } from '../types.ts'
import type { InsertPosition } from './types.ts'

export const STRINGS = {
	dialog: {
		defaults: {
			title: 'Confirm',
			confirm: 'Confirm',
			cancel: 'Cancel',
		},
		discardAll: {
			title: 'Discard Changes',
			message: 'Discard all changes? This cannot be undone.',
			confirm: 'Discard',
			cancel: 'Cancel',
		},
		discardMarkdown: {
			title: 'Discard changes?',
			message: 'You have unsaved changes. Discard them and close?',
			confirm: 'Discard',
			cancel: 'Keep editing',
		},
	},

	toolbar: {
		selectElement: 'Select Element',
	},

	editingMode: {
		enabled: 'CMS editing enabled',
		disabled: 'CMS editing disabled',
	},

	editor: {
		formattingBlocked: "Formatting isn't available — this text is used as a plain value",
		unsupportedPaste: "Only text can be pasted here — images and files aren't supported",
		lockedImage: "This image can't be replaced here: it isn't certain which place in the source it comes from",
		lockedElement: "This text can't be edited here: it isn't certain which place in the source it comes from",
		/** By `PropLock`. */
		propLock: {
			expression: prop => `This text can't be edited here: the page's code works out "${prop}" of the component`,
			spread: prop => `This text can't be edited here: "${prop}" can come to the component with others at once ({...})`,
			default: prop => `This text can't be edited here: it is the component's own default, "${prop}" is not set on this page`,
			'other-text': prop => `This text can't be edited here: the component shows something else than its "${prop}"`,
			place: () => "This text can't be edited here: it isn't certain which use of the component it belongs to",
		} satisfies Record<PropLock, (prop: string) => string>,
		/** By `SplitListReason`. */
		splitList: {
			link: "Items can't be added here: this list has a link in it, so each item is edited on its own",
			nested: "Items can't be added here: this list has another list in it, or is in one, so each item is edited on its own",
			content: "Items can't be added here: this list has more than text in it, so each item is edited on its own",
			code: "Items can't be added here: the page's code puts this list together",
			around: "Items can't be added here: the list shares its block with other text, so each item is edited on its own",
			uncertain: "Items can't be added here: it isn't certain which place in the source this list comes from",
		} satisfies Record<SplitListReason, string>,
		editLostToUpdate: 'The page changed and an unsaved edit no longer has a place on it',
		editedElsewhere: 'Something you are editing was also changed elsewhere. Saving will replace that change with yours',
		manifestNotLoaded: 'The page changed and could not be loaded again. Your edits are kept, try saving once more',
		unsavedEditDropped: 'An unsaved change was dropped: this page has changed since you made it',
		earlierEditsBack: 'The editor was updated. The changes you had not saved are back on the page: check them, then save',
		earlierEditsLeft: 'The editor was updated and could not put these unsaved changes back on this page. Copy what you need before you close this',
		earlierEditRemoved: (what: string) => `Removed: ${what}`,
		linkReplaced: 'The page changed and this link was replaced. Copy the address, close this and open the link again',
		copyText: 'Copy your text',
		textCopied: 'Copied',
		markdownNotInManifest: 'Markdown element not found in manifest',
		noMarkdownPath: 'No markdown file path configured for this element',
		markdownPageUpdated: 'The page has just been updated. Click the content once more to edit it',
		markdownContentMissing: 'Markdown content not found',
		markdownLoadFailed: (message: string) => `Failed to load markdown: ${message}`,
	},

	save: {
		success: (updated: number) => `Saved ${updated} change(s) successfully!`,
		failed: (details: string) => `Save failed: ${details}`,
		discarded: 'All changes discarded',
		noCollectionContent: 'No collection content found on this page',
	},

	block: {
		propsPreviewOnly: 'Props updated (preview only)',
		insertItem: (position: InsertPosition) => `Item added ${position} current item`,
		insertComponent: (componentName: string, position: InsertPosition) => `${componentName} inserted ${position} component`,
		insertItemFailed: 'Failed to add array item',
		insertComponentFailed: 'Failed to insert component',
		removeItem: 'Item removed',
		removeComponent: 'Component removed',
		removeItemFailed: 'Failed to remove item',
		removeComponentFailed: 'Failed to remove component',
	},

	/** Sections of a page (experimental). */
	section: {
		toolbar: (label: string) => `Section ${label}`,
		hidden: '(hidden)',
		settings: 'Settings',
		settingsOf: (label: string) => `Settings of ${label}`,
		content: 'Content',
		notRead: 'The section could not be read. Reload the page and try again.',
		moveUp: 'Move up',
		moveDown: 'Move down',
		duplicate: 'Duplicate',
		hide: 'Hide',
		show: 'Show',
		remove: 'Remove',
		removeTitle: 'Remove section',
		removeMessage: 'Remove this whole section from the page? Hide it instead to keep its content.',
		add: '+ Add section',
		addBelow: 'Add a section below',
		pickerTitle: 'Add a section',
		undo: 'Undo',
		close: 'Close',
		save: 'Save',
		done: {
			up: 'Section moved up',
			down: 'Section moved down',
			duplicate: 'Section duplicated',
			remove: 'Section removed',
			hide: 'Section hidden',
			show: 'Section shown',
			set: 'Section changed',
			add: (label: string) => `${label} added`,
		},
		nothingToUndo: 'The page changed meanwhile, so there is nothing to undo',
		notChanged: 'The page was not changed',
		hashMissing: 'The page could not be read when it loaded. Reload it and try again',
	},

	/** By the project's language, or the browser's when the project names none. */
	sectionsHint: {
		en: { lang: 'en', noSections: 'This page is not made of sections.', pages: 'Pages that are:', close: 'Close' },
		cs: { lang: 'cs', noSections: 'Tato stránka není složená ze sekcí.', pages: 'Stránky ze sekcí:', close: 'Zavřít' },
	},

	reference: {
		updated: 'Reference updated',
		updateFailed: 'Failed to update reference',
	},

	markdown: {
		saveSuccess: 'Content saved',
		saveFailed: 'Failed to save markdown',
		saveFailedDetails: (message: string) => `Save failed: ${message}`,
		initFailed: 'Failed to initialize markdown editor',
		titleRequired: 'Please enter a title',
		slugRequired: 'Please enter a slug',
		fieldRequired: (field: string) => `Field "${field}" is required`,
		fieldsNotClearable: (fields: string[], isRestored: boolean) =>
			`Cannot be cleared on this site: ${fields.map(field => `"${field}"`).join(', ')}. `
			+ (isRestored
				? 'The old value is back and nothing was saved. Save again to keep your other changes.'
				: 'Nothing was saved. Save again to keep your changes.'),
		pageCreated: 'Page created',
		createFailed: 'Failed to create page',
		createFailedDetails: (message: string) => `Create failed: ${message}`,
		deleteFailed: 'Failed to delete entry',
		previewElementMissing: 'Could not find page element to preview',
		previewGenerationFailed: 'Failed to generate preview',
	},

	media: {
		notConfigured: 'CMS not configured',
		loadFailed: 'Failed to load media library',
		imageRequired: 'Please drop an image file',
		fileTypeNotAccepted: 'This file type cannot be uploaded here',
		uploadSucceeded: 'File uploaded successfully',
		uploadedNextToEntry: 'Uploaded next to entry',
		copyToEntryFailed: 'This file could not be copied next to the entry. Nothing was changed: try to upload it from your computer.',
		fileUploaded: 'File uploaded',
		imageInserted: 'Image uploaded and inserted',
		uploadFailed: 'Upload failed',
		invalidFolderName: 'Invalid folder name',
		folderCreated: 'Folder created',
		folderCreateFailed: 'Failed to create folder',
	},

	redirects: {
		updated: 'Redirect updated',
		updateFailed: 'Failed to update',
		deleted: 'Redirect deleted',
		deleteFailed: 'Failed to delete',
		added: 'Redirect added',
		addFailed: 'Failed to add redirect',
	},

	slug: {
		updated: 'Slug updated',
		renameFailed: 'Failed to rename',
	},

	page: {
		deleted: 'Page deleted',
		deleteFailed: 'Failed to delete page',
	},

	seo: {
		saveSuccess: (updated: number) => `Saved ${updated} SEO change(s) successfully!`,
		saveFailed: (details: string) => `SEO save failed: ${details}`,
		saveFailedFallback: 'Failed to save SEO changes',
	},
} as const
