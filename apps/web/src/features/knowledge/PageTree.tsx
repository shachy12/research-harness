import { type KnowledgeBase, type KnowledgePage, type SuggestionView, MAIN_PAGE, folderOfPath } from '@harness/shared'
import { CheckIcon, ChevronRightIcon, EllipsisIcon, FileTextIcon, FilePlusIcon, FolderIcon, FolderOpenIcon, FolderPlusIcon, HouseIcon, PencilIcon, Trash2Icon, XIcon } from 'lucide-react'
import { type DragEvent, type ReactNode, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { useAcceptSuggestion, useMovePage, useRejectSuggestion } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { type TreeRow, treeRows } from './pieces'
import { DeleteDialog, PlaceDialog, type Placing } from './PlaceDialog'
import { Origin } from './Suggestion'

/** What is being dragged in the tree (the data of a drag can't be read before it is dropped). */
let dragged: string | null = null
const MIME = 'application/x-harness-page'

/**
 * The pages in their folders. Drag a page or folder onto a folder to move it (or use its menu);
 * links to it are updated.
 */
export function PageTree({ projectId, base, current, urlOf, waiting, onPlaced, onDeleted }: {
  projectId: string
  base: KnowledgeBase
  /** The page shown. */
  current: string | null
  urlOf: (page: string) => string
  /** How many suggested edits a page has. */
  waiting: (path: string) => number
  /** Something is at `to` now that was at `from` (null: it is new). */
  onPlaced: (from: string | null, to: string) => void
  onDeleted: (path: string) => void
}) {
  const [closed, setClosed] = useClosedFolders(projectId)
  const [placing, setPlacing] = useState<Placing | null>(null)
  const [deleting, setDeleting] = useState<TreeRow | null>(null)
  const [target, setTarget] = useState<string | null>(null)
  const move = useMovePage(projectId)
  const rows = treeRows(base.pages, base.folders, closed)
  const here = current ? folderOfPath(current) : ''

  const drop = (folder: string) => ({
    onDragOver: (e: DragEvent) => {
      if (!dragged || !e.dataTransfer.types.includes(MIME)) return
      e.stopPropagation()
      if (!canDrop(dragged, folder)) return setTarget(null)
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      setTarget(folder)
    },
    onDrop: (e: DragEvent) => {
      if (!dragged || !canDrop(dragged, folder)) return
      e.preventDefault()
      e.stopPropagation()
      const from = dragged
      setTarget(null)
      void move.mutateAsync({ from, folder }).then(({ path }) => onPlaced(from, path), (err: Error) => toast.error(err.message))
    },
  })

  return (
    <>
      <div className="flex items-center gap-1">
        <h2 className="px-2 text-xs font-medium text-muted-foreground">Pages</h2>
        <Button className="ml-auto" variant="ghost" size="icon-sm" aria-label="New page" title="New page" onClick={() => setPlacing({ kind: 'new-page', folder: here })}>
          <FilePlusIcon />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="New folder" title="New folder" onClick={() => setPlacing({ kind: 'new-folder', folder: here })}>
          <FolderPlusIcon />
        </Button>
      </div>
      <ul
        className={cn('flex min-h-24 shrink-0 grow flex-col rounded-md pb-6', target === '' && 'bg-open-soft/60 ring-1 ring-open/50')}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setTarget(null)}
        {...drop('')}
      >
        {rows.map((row) => (
          <li
            key={row.path}
            className={cn('group flex items-center rounded-md pr-1', row.path === current ? 'bg-muted font-medium' : 'hover:bg-muted/60', row.folder && target === row.path && 'bg-open-soft ring-1 ring-open/50')}
            style={{ paddingLeft: row.depth * 14 }}
            draggable={row.path !== MAIN_PAGE}
            onDragStart={(e) => {
              dragged = row.folder ? `${row.path}/` : row.path
              e.dataTransfer.setData(MIME, dragged)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragEnd={() => {
              dragged = null
              setTarget(null)
            }}
            {...drop(row.folder ? row.path : folderOfPath(row.path))}
          >
            {row.folder ? (
              <button
                type="button"
                aria-expanded={!closed.has(row.path)}
                className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1 text-left"
                onClick={() => setClosed(toggled(closed, row.path))}
              >
                <ChevronRightIcon className={cn('-ml-1 size-3.5 shrink-0 transition-transform', !closed.has(row.path) && 'rotate-90')} />
                {closed.has(row.path) ? <FolderIcon className="size-4 shrink-0 text-muted-foreground" /> : <FolderOpenIcon className="size-4 shrink-0 text-muted-foreground" />}
                <span className="min-w-0 truncate" title={row.path}>{row.title}</span>
                {closed.has(row.path) && <Count n={base.pages.filter((p) => p.path.startsWith(`${row.path}/`)).reduce((n, p) => n + waiting(p.path), 0)} />}
              </button>
            ) : (
              <Link
                to={urlOf(row.path)}
                draggable={false}
                aria-current={row.path === current ? 'page' : undefined}
                className="flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1"
                title={row.path}
              >
                {row.path === MAIN_PAGE ? <HouseIcon className="size-4 shrink-0 text-muted-foreground" aria-label="Main page" /> : <FileTextIcon className="size-4 shrink-0 text-muted-foreground" />}
                <span className="min-w-0 truncate">{row.title}</span>
                <Count n={waiting(row.path)} />
              </Link>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    aria-label={`Actions for ${row.title}`}
                    className="shrink-0 rounded p-0.5 text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-background hover:text-foreground focus-visible:opacity-100 data-[popup-open]:opacity-100"
                  />
                }
              >
                <EllipsisIcon className="size-3.5" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-48">
                {row.folder && (
                  <>
                    <DropdownMenuItem onClick={() => setPlacing({ kind: 'new-page', folder: row.path })}><FilePlusIcon /> New page here…</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => setPlacing({ kind: 'new-folder', folder: row.path })}><FolderPlusIcon /> New folder here…</DropdownMenuItem>
                  </>
                )}
                <DropdownMenuItem onClick={() => setPlacing({ kind: 'move', folder: folderOfPath(row.path), item: row })}>
                  <PencilIcon /> {row.path === MAIN_PAGE ? 'Rename…' : 'Rename or move…'}
                </DropdownMenuItem>
                {row.path !== MAIN_PAGE && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onClick={() => setDeleting(row)}><Trash2Icon /> Delete…</DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        ))}
      </ul>

      {placing && (
        <PlaceDialog
          projectId={projectId}
          placing={placing}
          folders={base.folders}
          onDone={(from, to) => onPlaced(from, to)}
          onClose={() => setPlacing(null)}
        />
      )}
      {deleting && <DeleteDialog projectId={projectId} item={deleting} onDeleted={() => onDeleted(deleting.path)} onClose={() => setDeleting(null)} />}
    </>
  )
}

/** Not where it is already, and no folder into itself. */
function canDrop(from: string, folder: string): boolean {
  const path = from.replace(/\/$/, '')
  return folderOfPath(path) !== folder && !(from.endsWith('/') && `${folder}/`.startsWith(from))
}

export function Count({ n }: { n: number }) {
  if (n === 0) return null
  return (
    <span className="ml-auto shrink-0 rounded-full bg-open-soft px-1.5 text-xs font-normal text-open tabular-nums" title={`${n} ${n === 1 ? 'suggestion' : 'suggestions'} to review`}>
      {n}
    </span>
  )
}

/** The moves and folders the model suggested, each decided here. */
export function SuggestedMoves({ projectId, base, suggestions, onPlaced }: {
  projectId: string
  base: { pages: KnowledgePage[] }
  suggestions: SuggestionView[]
  onPlaced: (from: string | null, to: string) => void
}) {
  const accept = useAcceptSuggestion(projectId)
  const reject = useRejectSuggestion(projectId)
  const [busy, setBusy] = useState(false)
  if (suggestions.length === 0) return null
  const fitting = suggestions.filter((s) => !s.outdated)
  // One after the other, in the order they were suggested: a later one may build on an earlier one.
  const acceptThese = async (these: SuggestionView[]) => {
    setBusy(true)
    try {
      for (const s of these) {
        const page = await accept.mutateAsync({ id: s.id })
        if (s.kind === 'move') onPlaced(s.page, page?.path ?? s.newText)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not do this.')
    } finally {
      setBusy(false)
    }
  }
  const title = (path: string) => base.pages.find((p) => p.path === path)?.title ?? path
  return (
    <section aria-label="Suggested moves" className="flex flex-col gap-2 rounded-lg border border-open/50 bg-open-soft/40 p-2">
      <div className="flex items-center gap-2">
        <h2 className="text-xs font-medium text-open">Suggested moves</h2>
        {fitting.length > 1 && <Button className="ml-auto h-6 px-2 text-xs" size="sm" disabled={busy} onClick={() => void acceptThese(fitting)}>Accept all</Button>}
      </div>
      {suggestions.map((s) => (
        <div key={s.id} className="flex flex-col gap-1 border-t border-open/20 pt-2">
          <div className="flex items-start gap-1">
            <p className="min-w-0 flex-1 break-words">
              {s.kind === 'folder' ? <>New folder <Path>{s.page}/</Path></> : <>{title(s.page!)} → <Path>{s.newText}</Path>{s.title && <> as “{s.title}”</>}</>}
            </p>
            {!s.outdated && (
              <Icon label="Accept" disabled={busy} onClick={() => void acceptThese([s])}><CheckIcon /></Icon>
            )}
            <Icon label={s.outdated ? 'Dismiss' : 'Reject'} disabled={busy} onClick={() => reject.mutate(s.id)}><XIcon /></Icon>
          </div>
          {s.outdated && <p className="text-xs text-destructive">No longer possible: the page is gone or the place is taken.</p>}
          <Origin projectId={projectId} suggestion={s} />
        </div>
      ))}
    </section>
  )
}

const Path = ({ children }: { children: ReactNode }) => <span className="font-mono text-xs">{children}</span>

function Icon({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: ReactNode }) {
  return <Button variant="ghost" size="icon-sm" aria-label={label} title={label} disabled={disabled} onClick={onClick}>{children}</Button>
}

function toggled(set: Set<string>, item: string): Set<string> {
  const next = new Set(set)
  if (!next.delete(item)) next.add(item)
  return next
}

/** Folders closed by hand, remembered per project. */
function useClosedFolders(projectId: string) {
  const key = `harness.closedFolders.${projectId}`
  const [closed, setClosed] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) ?? '[]') as string[])
    } catch {
      return new Set()
    }
  })
  return [closed, (next: Set<string>) => {
    setClosed(next)
    localStorage.setItem(key, JSON.stringify([...next]))
  }] as const
}
