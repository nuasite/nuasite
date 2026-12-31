import type { FieldDefinition } from '@nuasite/cms-types'
import { useEffect, useRef, useState } from 'preact/hooks'
import { Z_INDEX } from '../constants.ts'
import { cn } from '../lib/cn.ts'
import { type PageSection, readValue, renderedVersion, type SectionChanges, type SectionValue, settingsFields } from '../section-editing.ts'
import { showToast } from '../signals.ts'
import { STRINGS } from '../strings.ts'
import { clearedRequiredField, formatFieldLabel, SchemaFrontmatterField } from './frontmatter-fields.tsx'
import { CancelButton, CloseButton, PrimaryButton } from './modal-shell.tsx'

const TEXTS = STRINGS.section

/** Closed choices up to this many are shown side by side instead of in a list. */
const MAX_BUTTONS = 4

const isSame = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other)

/** The fields the form changed. */
function changesOf(before: SectionValue, after: SectionValue): SectionChanges {
	const names = Object.keys({ ...before, ...after }).filter(name => !isSame(before[name], after[name]))
	const without = names.filter(name => after[name] === undefined)
	return { values: Object.fromEntries(names.filter(name => !without.includes(name)).map(name => [name, after[name]])), without }
}

/** The settings of one section: a form made of the fields its type declares, beside the page (below it on a phone). It stays open after a save. */
export function SectionSettings({ apiBase, section, onSave, onClose }: {
	apiBase: string
	section: PageSection
	onSave: (changes: SectionChanges) => Promise<boolean>
	onClose: () => void
}) {
	/** What the file says, and what the form does. */
	const [saved, setSaved] = useState<SectionValue | null>(null)
	const [value, setValue] = useState<SectionValue | null>(null)
	const [failed, setFailed] = useState(false)
	const panelRef = useRef<HTMLDivElement>(null)
	const isChanged = value !== null && saved !== null && !isSame(value, saved)
	const isChangedRef = useRef(isChanged)
	isChangedRef.current = isChanged

	// An undo or a text saved in the page changes the values under the open form.
	const version = renderedVersion.value
	useEffect(() => {
		let isLatest = true
		readValue(apiBase, section.address).then(
			read => {
				if (!isLatest || isChangedRef.current) return
				if (!read || typeof read !== 'object') return setFailed(true)
				setSaved(read as SectionValue)
				setValue(read as SectionValue)
			},
			() => isLatest && setFailed(true),
		)
		return () => {
			isLatest = false
		}
		// The section's place can change while the form is open; its values do not change with it.
	}, [apiBase, version])

	useEffect(() => panelRef.current?.focus(), [])

	const fields = section.definition ? settingsFields(section.definition) : []
	const label = section.definition?.label ?? section.type
	let group: string | undefined

	return (
		<div
			ref={panelRef}
			role="dialog"
			aria-label={TEXTS.settingsOf(label)}
			tabIndex={-1}
			onKeyDown={event => {
				if (event.key === 'Escape' && !event.defaultPrevented) onClose()
			}}
			class="fixed inset-x-0 bottom-0 flex max-h-[60vh] flex-col rounded-t-cms-xl border border-white/10 bg-cms-dark shadow-cms-lg outline-none sm:inset-y-3 sm:left-auto sm:right-3 sm:max-h-none sm:w-[340px] sm:rounded-cms-xl"
			// Over the editor's bottom bar, which would cover the form's buttons.
			style={{ zIndex: Z_INDEX.MODAL }}
			data-cms-ui
		>
			<div class="flex items-center gap-3 border-b border-white/10 px-4 py-3">
				<h2 class="flex-1 truncate text-base font-semibold text-white">{label}</h2>
				<CloseButton onClick={onClose} />
			</div>
			<div class="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
				{failed && <p class="text-sm text-white/60">{TEXTS.notRead}</p>}
				{value && fields.map(field => {
					const heading = field.group !== group ? field.group ?? TEXTS.content : undefined
					group = field.group
					const onChange = (next: unknown) => setValue({ ...value, [field.name]: next })
					return (
						<div key={field.name} class="flex flex-col gap-4">
							{heading && <h3 class="text-xs font-medium uppercase tracking-wider text-white/60">{heading}</h3>}
							{isButtonChoice(field)
								? <ChoiceButtons field={field} value={value[field.name]} onChange={onChange} />
								: <SchemaFrontmatterField field={field} value={value[field.name]} onChange={onChange} />}
						</div>
					)
				})}
			</div>
			<div class="flex justify-end gap-2 border-t border-white/10 px-4 py-3">
				<CancelButton label={TEXTS.close} onClick={onClose} />
				<PrimaryButton
					onClick={() => {
						if (!value || !saved) return
						const cleared = clearedRequiredField(fields, value)
						if (cleared !== null) return showToast(STRINGS.markdown.fieldRequired(cleared), 'error')
						setSaved(value)
						// Refused, the values stay in the form to be saved again.
						void onSave(changesOf(saved, value)).then(isWritten => isWritten || setSaved(saved))
					}}
					disabled={!isChanged}
				>
					{TEXTS.save}
				</PrimaryButton>
			</div>
		</div>
	)
}

function isButtonChoice(field: FieldDefinition): boolean {
	return field.type === 'select' && field.optionsClosed === true && !!field.options && field.options.length <= MAX_BUTTONS
}

function ChoiceButtons({ field, value, onChange }: { field: FieldDefinition; value: unknown; onChange: (value: string) => void }) {
	const label = field.label ?? formatFieldLabel(field.name)
	return (
		<div class="flex flex-col gap-1.5" role="group" aria-label={label}>
			<span class="text-xs font-medium text-white/60">{label}</span>
			<div class="flex gap-1 rounded-cms-md bg-white/10 p-1">
				{field.options?.map(option => (
					<button
						key={option}
						type="button"
						aria-pressed={value === option}
						onClick={() => onChange(option)}
						class={cn(
							'flex-1 cursor-pointer rounded-cms-sm px-2 py-1.5 text-xs font-medium transition-colors pointer-coarse:py-2.5',
							value === option ? 'bg-cms-primary text-cms-primary-text' : 'text-white/70 hover:text-white',
						)}
						data-cms-ui
					>
						{formatFieldLabel(option)}
					</button>
				))}
			</div>
		</div>
	)
}
