import type { KnowledgePage } from '@harness/shared'
import { useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

/** Choose the page to link to: type to narrow the list, Enter takes the marked one. */
export function PagePicker({ pages, onPick, onClose }: { pages: KnowledgePage[]; onPick: (page: KnowledgePage) => void; onClose: () => void }) {
  const [query, setQuery] = useState('')
  const [at, setAt] = useState(0)
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const found = pages.filter((p) => words.every((w) => `${p.title} ${p.path}`.toLowerCase().includes(w)))
  const marked = Math.min(at, found.length - 1)
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent finalFocus={false}>
        <DialogHeader>
          <DialogTitle>Link to a page</DialogTitle>
          <DialogDescription>Tip: type [[ anywhere in the text to get here.</DialogDescription>
        </DialogHeader>
        <Input
          autoFocus
          aria-label="Find a page"
          placeholder="Find a page"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setAt(0) }}
          onKeyDown={(e) => {
            const step = { ArrowDown: 1, ArrowUp: -1 }[e.key]
            if (step && found.length) {
              e.preventDefault()
              setAt((marked + step + found.length) % found.length)
            } else if (e.key === 'Enter' && found[marked]) {
              e.preventDefault()
              onPick(found[marked])
            }
          }}
        />
        <ul className="flex max-h-72 flex-col overflow-y-auto text-sm">
          {found.map((p, i) => (
            <li key={p.path}>
              <button
                type="button"
                className={cn('flex w-full items-baseline gap-2 rounded-md px-2 py-1.5 text-left', i === marked && 'bg-muted')}
                onMouseMove={() => setAt(i)}
                onClick={() => onPick(p)}
              >
                <span className="min-w-0 truncate">{p.title}</span>
                <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground">{p.path}</span>
              </button>
            </li>
          ))}
          {found.length === 0 && <li className="px-2 py-1.5 text-muted-foreground">No other page fits.</li>}
        </ul>
      </DialogContent>
    </Dialog>
  )
}
