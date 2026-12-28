import type { SectionTypeDefinition } from '@nuasite/cms-types'
import { useEffect, useRef } from 'preact/hooks'
import { sectionChoices, type SectionValue } from '../section-editing.ts'
import { STRINGS } from '../strings.ts'
import { ModalBackdrop, ModalHeader } from './modal-shell.tsx'

/** The section types a page offers, each with its picture and what it is for. Choosing one adds it. */
export function SectionPicker({ types, onPick, onClose }: {
	types: SectionTypeDefinition[]
	onPick: (label: string, value: SectionValue) => void
	onClose: () => void
}) {
	const gridRef = useRef<HTMLDivElement>(null)
	useEffect(() => gridRef.current?.querySelector<HTMLElement>('button')?.focus(), [])
	return (
		<ModalBackdrop onClose={onClose} maxWidth="max-w-3xl" extraClass="max-h-[85vh] mx-3 flex flex-col overflow-hidden">
			<div
				role="dialog"
				aria-label={STRINGS.section.pickerTitle}
				class="flex min-h-0 flex-col"
				onKeyDown={event => {
					if (event.key === 'Escape') onClose()
				}}
			>
				<ModalHeader title={STRINGS.section.pickerTitle} onClose={onClose} />
				<div ref={gridRef} class="grid grid-cols-2 gap-3 overflow-y-auto p-4 sm:grid-cols-3">
					{sectionChoices(types).map(({ definition, label, value }) => (
						<button
							key={`${definition.type}:${label}`}
							type="button"
							onClick={() => onPick(label, value)}
							class="flex cursor-pointer flex-col gap-2 rounded-cms-lg border border-white/10 bg-white/5 p-2 text-left transition-colors hover:border-white/30 hover:bg-white/10"
							data-cms-ui
						>
							<span class="flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-cms-md bg-white/10">
								{definition.preview
									? <img src={definition.preview} alt="" class="h-full w-full object-cover" />
									: <span class="text-2xl text-white/30">{label.slice(0, 1)}</span>}
							</span>
							<span class="px-1 text-sm font-medium text-white">{label}</span>
							{definition.description && <span class="px-1 pb-1 text-xs text-white/60">{definition.description}</span>}
						</button>
					))}
				</div>
			</div>
		</ModalBackdrop>
	)
}
