import { FolderOpenIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

const EXPLAIN =
  "No copy of its own: it edits the project folder itself, so its changes are in your files right away (no Apply). " +
  'It uses the branch checked out there and never runs in the sandbox. Only one node of the project works in the folder at a time.'

/**
 * "Work in the project folder": the node gets no copy (`DagNode.direct`). `compact`: one line for a
 * fork branch's row; otherwise a bordered box with the explanation (new-root dialog).
 */
export function DirectCheckbox({ checked, onChange, what, compact = false, disabledReason = null }: {
  checked: boolean
  onChange: (checked: boolean) => void
  /** Why it can't be ticked now (null: it can). */
  disabledReason?: string | null
  /** e.g. "the root", "this branch". */
  what: string
  compact?: boolean
}) {
  if (compact) {
    return (
      <label className={cn('flex items-center gap-1.5 text-sm', disabledReason && 'opacity-60')} title={disabledReason ?? EXPLAIN}>
        <input type="checkbox" className="size-4 accent-primary" checked={checked} disabled={disabledReason !== null} onChange={(e) => onChange(e.target.checked)} />
        Work in the project folder
      </label>
    )
  }
  return (
    <label className={cn('flex items-start gap-2 rounded-lg border px-3 py-2 text-sm', disabledReason && 'opacity-60')} title={disabledReason ?? undefined}>
      <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={checked} disabled={disabledReason !== null} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="flex items-center gap-1"><FolderOpenIcon className="size-3.5" aria-hidden="true" /> Work in the project folder</span>
        <span className="block text-xs text-muted-foreground">
          {checked ? `${what[0].toUpperCase()}${what.slice(1)} edits the project folder itself. ${EXPLAIN.slice(EXPLAIN.indexOf('It uses'))}` : `Off: ${what} gets its own copy of the files, and you apply its changes when you're happy with them.`}
        </span>
      </span>
    </label>
  )
}
