import type { FieldDefinition } from '@nuasite/cms-types'
import { useEffect, useState } from 'preact/hooks'
import { Z_INDEX } from '../constants.ts'
import { cn } from '../lib/cn.ts'
import { type PageSection, readValue, type SectionValue, settingsFields } from '../section-editing.ts'
import { formatFieldLabel, SchemaFrontmatterField } from './frontmatter-fields.tsx'
import { CancelButton, CloseButton, PrimaryButton } from './modal-shell.tsx'

/** Closed choices up to this many are shown side by side instead of in a list. */
const MAX_BUTTONS = 4

/** The settings of one section: a form made of the fields its type declares, beside the page (below it on a phone). */
export function SectionSettings({ apiBase, section, busy, onSave, onClose }: {
	apiBase: string
	section: PageSection
	busy: boolean
	onSave: (value: SectionValue) => void
	onClose: () => void
}) {
	const [value, setValue] = useState<SectionValue | null>(null)
	const [failed, setFailed] = useState(false)
	useEffect(() => {
		readValue(apiBase, section.address).then(
			read => read && typeof read === 'object' ? setValue(read as SectionValue) : setFailed(true),
			() => setFailed(true),
		)
	}, [apiBase, section.address])

	const fields = section.definition ? settingsFields(section.definition) : []
	let group: string | undefined

	return (
		<div
			class="fixed inset-x-0 bottom-0 flex max-h-[70vh] flex-col rounded-t-cms-xl border border-white/10 bg-cms-dark shadow-[0_8px_32px_rgba(0,0,0,0.4)] sm:inset-y-3 sm:left-auto sm:right-3 sm:max-h-none sm:w-[340px] sm:rounded-cms-xl"
			// Over the editor's bottom bar, which would cover the form's buttons.
			style={{ zIndex: Z_INDEX.MODAL }}
			data-cms-ui
		>
			<div class="flex items-center gap-3 border-b border-white/10 px-4 py-3">
				<h2 class="flex-1 truncate text-base font-semibold text-white">{section.definition?.label ?? section.type}</h2>
				<CloseButton onClick={onClose} />
			</div>
			<div class="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
				{failed && <p class="text-sm text-white/60">The section could not be read. Reload the page and try again.</p>}
				{value && fields.map(field => {
					const heading = field.group !== group ? field.group ?? 'Content' : undefined
					group = field.group
					const onChange = (next: unknown) => setValue({ ...value, [field.name]: next })
					return (
						<div key={field.name} class="flex flex-col gap-4">
							{heading && <h3 class="text-xs font-medium uppercase tracking-wider text-white/40">{heading}</h3>}
							{isButtonChoice(field)
								? <ChoiceButtons field={field} value={value[field.name]} onChange={onChange} />
								: <SchemaFrontmatterField field={field} value={value[field.name]} onChange={onChange} />}
						</div>
					)
				})}
			</div>
			<div class="flex justify-end gap-2 border-t border-white/10 px-4 py-3">
				<CancelButton onClick={onClose} />
				<PrimaryButton onClick={() => value && onSave(value)} disabled={busy || !value}>Save</PrimaryButton>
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
							'flex-1 rounded-cms-sm px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer',
							value === option ? 'bg-white text-black' : 'text-white/70 hover:text-white',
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
