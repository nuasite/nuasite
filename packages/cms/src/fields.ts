/**
 * Schema helpers for content collections, with nothing that needs Node.
 *
 * Served as `@nuasite/cms/fields`, and as `@nuasite/cms` itself under the `workerd` export
 * condition, so a content config written against either keeps working when a host evaluates
 * it outside Node (a Cloudflare Worker, for example). Everything here must stay importable
 * there: no `node:*` built-ins and no Astro integration code.
 */
export { editable, FIELD_TYPES, fieldsOf, isFieldType, isListRef, itemAddress, parseFieldAddress, propsOf } from '@nuasite/cms-types'
export type { FieldEntry, FieldRef, FieldsOfOptions, FieldTree, ListRef, LocalizedData, PropRef, PropRefs, SectionProps } from '@nuasite/cms-types'
export type { CollectionLayout, CollectionLayoutSection, PathnameSegment, PathnameSpec } from '@nuasite/cms-types'
export { defineCmsCollection, defineCmsSingleton, n } from './field-types.ts'
export type {
	DateHints,
	FileHints,
	GroupHints,
	ImageHints,
	LayoutHints,
	NumberHints,
	SectionOptions,
	SectionType,
	TextareaHints,
	TextHints,
	VideoHints,
} from './field-types.ts'
export type { Color, Date, DateTime, Email, Image, Reference, Textarea, Time, Url } from './prop-types.ts'
