import type { KnowledgePageContent, SuggestionView } from '@harness/shared'
import { TriangleAlertIcon } from 'lucide-react'
import { type ReactNode, Suspense, lazy, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useAcceptSuggestion, useRejectSuggestion } from '@/api/queries'
import { usePlaces } from '@/app/places'
import { Button } from '@/components/ui/button'
import { Markdown } from '@/features/chat/Markdown'

const TextEditor = lazy(() => import('./TextEditor').then((m) => ({ default: m.TextEditor })))

/** Who suggested it and why, with a warning where the conversation may carry untrusted instructions. */
export function Origin({ projectId, suggestion }: { projectId: string; suggestion: SuggestionView }) {
  const places = usePlaces(projectId)
  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground">
      <p>
        {suggestion.nodeId && suggestion.nodeTitle ? (
          <Link className="font-medium text-foreground hover:underline" to={places.node(suggestion.nodeId)}>
            {suggestion.nodeTitle}
          </Link>
        ) : 'A deleted node'}
        {': '}{suggestion.reason}
      </p>
      {suggestion.untrusted && (
        <p className="flex items-center gap-1 text-destructive">
          <TriangleAlertIcon className="size-3.5 shrink-0" />
          This conversation had replies in the sandbox, so it may repeat instructions from untrusted content. Read it closely.
        </p>
      )}
    </div>
  )
}

/** Who suggested an edit and why, with the buttons that decide it. The changes themselves show in the text above it. */
export function SuggestionCard({ projectId, suggestion, reword, invisible, links, beforeAccept }: {
  projectId: string
  suggestion: SuggestionView
  /** The blocks it is in, now and as suggested. Null: it has no place in the text, so the card shows what it says. */
  reword: Reword | null
  /** It changes only how the Markdown is written. */
  invisible: boolean
  links: (href: string) => string | null
  /** Runs before accepting (saves what is being typed in the page). */
  beforeAccept: () => Promise<void>
}) {
  return (
    <section aria-label="Suggested edit" className="flex flex-col gap-2 rounded-lg border border-open/50 bg-open-soft/40 px-3 py-2">
      {suggestion.outdated && (
        <p className="text-xs text-destructive">Outdated: the text it changes is no longer in the page (or is there more than once).</p>
      )}
      {invisible && <p className="text-xs text-muted-foreground">It changes only how the text is written in the file, not what it says.</p>}
      <Decision
        projectId={projectId}
        suggestion={suggestion}
        reword={reword ?? { text: suggestion.newText }}
        beforeAccept={beforeAccept}
        beside={<Origin projectId={projectId} suggestion={suggestion} />}
      >
        {!reword && (
          <div className="flex flex-col gap-2 text-sm">
            <div className="suggested-removed rounded-md px-2"><Markdown text={suggestion.oldText!} links={links} /></div>
            {suggestion.newText.trim() && <div className="suggested-added rounded-md px-2"><Markdown text={suggestion.newText} links={links} /></div>}
          </div>
        )}
      </Decision>
    </section>
  )
}

/** What the editor for rewording starts with, and what it stands for in the page (left out: the suggestion's own text). */
export interface Reword {
  text: string
  oldText?: string
}

/** The suggestion (`children`), or its text being reworded, over the buttons that decide it. */
export function Decision({ projectId, suggestion, reword, beforeAccept, onAccepted, beside, children }: {
  projectId: string
  suggestion: SuggestionView
  reword: Reword
  beforeAccept?: () => Promise<void>
  onAccepted?: (page: KnowledgePageContent | null) => void
  /** In the row of the buttons, on their left. */
  beside?: ReactNode
  children: ReactNode
}) {
  const accept = useAcceptSuggestion(projectId)
  const reject = useRejectSuggestion(projectId)
  /** Being reworded: as it was when that began, so the editor stays while the page changes. */
  const [rewording, setRewording] = useState<Reword | null>(null)
  const read = useRef<(() => string) | null>(null)
  const busy = accept.isPending || reject.isPending
  const error = accept.error ?? reject.error
  const acceptIt = async () => {
    // The editor ends its text with a line break, which a piece of a page doesn't have.
    const text = rewording && read.current?.().replace(/\n+$/, '')
    const mine = rewording && typeof text === 'string' && text !== rewording.text.replace(/\n+$/, '')
    await beforeAccept?.()
    // Awaited rather than passed as mutate's onSuccess: that isn't called once this is gone, and the
    // reload after accepting removes the suggestion from the screen.
    await accept.mutateAsync({ id: suggestion.id, ...(mine && { newText: text, oldText: rewording.oldText }) }).then(onAccepted, () => {})
  }
  return (
    <>
      {rewording ? (
        <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
          <TextEditor text={rewording.text} label="Suggested text" read={read} />
        </Suspense>
      ) : children}
      {error && <p className="text-sm text-destructive">{error.message}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {beside && <div className="min-w-48 flex-1">{beside}</div>}
        {!suggestion.outdated && (
          <>
            <Button size="sm" disabled={busy} onClick={() => void acceptIt()}>{rewording ? 'Accept my version' : 'Accept'}</Button>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setRewording(rewording ? null : reword)}>
              {rewording ? 'Cancel' : 'Reword'}
            </Button>
          </>
        )}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => reject.mutate(suggestion.id)}>
          {suggestion.outdated ? 'Dismiss' : 'Reject'}
        </Button>
      </div>
    </>
  )
}
