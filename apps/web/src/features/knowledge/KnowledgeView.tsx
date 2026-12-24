import { type KnowledgePage, type SuggestionView, MAIN_PAGE, joinPath } from '@harness/shared'
import { CodeXmlIcon, Trash2Icon } from 'lucide-react'
import { type ReactNode, Suspense, lazy, useCallback, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { useKnowledge, useKnowledgePage, useOpenKnowledge } from '@/api/queries'
import { usePlaces } from '@/app/places'
import { Button } from '@/components/ui/button'
import { Markdown } from '@/features/chat/Markdown'
import { cn } from '@/lib/utils'
import { Count, PageTree, SuggestedMoves } from './PageTree'
import { followMove, pageLink } from './pieces'
import { DeleteDialog } from './PlaceDialog'
import { Decision, Origin } from './Suggestion'

// The editor is large, so it loads the first time a page is shown.
const PageEditor = lazy(() => import('./PageEditor').then((m) => ({ default: m.PageEditor })))

/** How a suggested page is named where a page path is expected (no path contains a colon on Windows, none starts so elsewhere). */
const SUGGESTED = 'suggested:'

/**
 * The knowledge base: the pages in their folders on the left, the chosen one on the right with the changes the model
 * suggested shown in place. Shown on its own screen and as a view of each chat.
 */
export function KnowledgeView({ projectId, selected, urlOf, active = true }: {
  projectId: string
  /** The page shown: its path, or `suggested:<id>` for a suggested page. */
  selected: string | null
  /** The address that shows a page here. */
  urlOf: (page: string) => string
  /** On screen (it then reloads now and then: a reply may suggest something, or the files change). */
  active?: boolean
}) {
  const base = useKnowledge(projectId, active)
  const navigate = useNavigate()
  const openFolder = useOpenKnowledge(projectId)
  /** The page shown while none is chosen: it stays, also once its suggestions are decided. */
  const [initial, setInitial] = useState<string | null>(null)

  if (base.isError) return <p className="p-6 text-sm text-destructive">Could not load the knowledge base: {base.error.message}</p>
  if (!base.data) return <p className="p-6 text-sm text-muted-foreground">Loading…</p>

  const { pages, suggestions } = base.data
  const suggestedPages = suggestions.filter((s) => s.kind === 'page')
  const moves = suggestions.filter((s) => s.kind === 'move' || s.kind === 'folder')
  const suggestion = suggestedPages.find((s) => `${SUGGESTED}${s.id}` === selected)
  const waiting = (path: string) => suggestions.filter((s) => s.kind === 'edit' && s.page === path).length
  const first = pages.find((p) => p.path === initial) ?? pages.find((p) => waiting(p.path) > 0) ?? pages.find((p) => p.path === MAIN_PAGE)
  // Nothing chosen: a page with something to review, else the main page.
  const page = suggestion ? undefined : selected ? pages.find((p) => p.path === selected) : first
  if (page && !selected && page.path !== initial) setInitial(page.path)
  /** Show a new page, or go on showing the page that moved. */
  const placed = (from: string | null, to: string) => {
    if (from === null) return void navigate(urlOf(to))
    const next = page && followMove(page.path, from, to)
    if (next && next !== page.path) void navigate(urlOf(next), { replace: true })
  }

  return (
    <div className="@container min-h-0 flex-1">
      {/* The list is beside the page, or above it where there is little room (split view). */}
      <div className="flex h-full flex-col @2xl:flex-row">
      <nav aria-label="Pages" className="flex max-h-56 shrink-0 flex-col gap-3 overflow-y-auto border-b p-3 text-sm @2xl:max-h-none @2xl:w-48 @2xl:border-r @2xl:border-b-0 @4xl:w-64">
        <SuggestedMoves projectId={projectId} base={base.data} suggestions={moves} onPlaced={placed} />
        {suggestedPages.length > 0 && (
          <div>
            <h2 className="px-2 pb-1 text-xs font-medium text-muted-foreground">Suggested pages</h2>
            <ul className="flex flex-col">
              {suggestedPages.map((s) => (
                <li key={s.id}>
                  <SuggestedLink to={urlOf(`${SUGGESTED}${s.id}`)} current={s === suggestion}>{s.title}</SuggestedLink>
                </li>
              ))}
            </ul>
          </div>
        )}
        <PageTree
          projectId={projectId}
          base={base.data}
          current={page?.path ?? null}
          urlOf={urlOf}
          waiting={waiting}
          onPlaced={placed}
          onDeleted={(path) => path === page?.path && void navigate(urlOf(''), { replace: true })}
        />
        <div className="flex">
          <Button
            className="flex-1"
            variant="outline"
            size="sm"
            title={`The pages are Markdown files in ${base.data.folder}`}
            disabled={openFolder.isPending}
            onClick={() => openFolder.mutate()}
          >
            <CodeXmlIcon /> Open in VS Code
          </Button>
        </div>
      </nav>

      <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-3 py-4 @2xl:px-6 @2xl:py-6">
          {suggestion ? (
            <SuggestedPage key={suggestion.id} projectId={projectId} suggestion={suggestion} urlOf={urlOf} />
          ) : page ? (
            <PageView
              key={page.path}
              projectId={projectId}
              path={page.path}
              pages={pages}
              suggestions={suggestions.filter((s) => s.kind === 'edit' && s.page === page.path)}
              urlOf={urlOf}
            />
          ) : (
            <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
              This page does not exist (any more). Choose one from the list.
            </p>
          )}
        </div>
      </div>

      </div>
    </div>
  )
}

function SuggestedLink({ to, current, children }: { to: string; current: boolean; children: ReactNode }) {
  return (
    <Link
      to={to}
      aria-current={current ? 'page' : undefined}
      className={cn('flex items-center gap-2 rounded-md px-2 py-1', current ? 'bg-muted font-medium' : 'hover:bg-muted/60')}
    >
      <span className="min-w-0 truncate">{children}</span>
      <Count n={1} />
    </Link>
  )
}

function PageView({ projectId, path, pages, suggestions, urlOf }: {
  projectId: string
  path: string
  pages: KnowledgePage[]
  suggestions: SuggestionView[]
  urlOf: (page: string) => string
}) {
  const page = useKnowledgePage(projectId, path)
  const navigate = useNavigate()
  const [deleting, setDeleting] = useState(false)
  const links = usePageLinks(projectId, path, urlOf)

  if (page.isError && !page.data) return <p className="text-sm text-destructive">Could not load this page: {page.error.message}</p>
  if (!page.data) return <p className="text-sm text-muted-foreground">Loading…</p>
  return (
    <>
      <Suspense fallback={<p className="text-sm text-muted-foreground">Loading…</p>}>
        <PageEditor
          projectId={projectId}
          page={page.data}
          pages={pages}
          suggestions={suggestions}
          links={links}
          actions={path !== MAIN_PAGE &&
            <Button variant="ghost" size="icon-sm" aria-label="Delete page" title="Delete page" onClick={() => setDeleting(true)}>
              <Trash2Icon />
            </Button>
          }
        />
      </Suspense>
      {deleting && (
        <DeleteDialog
          projectId={projectId}
          item={{ ...page.data, folder: false }}
          onDeleted={() => navigate(urlOf(''), { replace: true })}
          onClose={() => setDeleting(false)}
        />
      )}
    </>
  )
}

function SuggestedPage({ projectId, suggestion, urlOf }: {
  projectId: string
  suggestion: SuggestionView
  urlOf: (page: string) => string
}) {
  const navigate = useNavigate()
  // Its links are relative to where it will be.
  const links = usePageLinks(projectId, joinPath(suggestion.page ?? '', 'new.md'), urlOf)
  return (
    <section aria-label="Suggested page" className="flex flex-col gap-4 rounded-lg border border-open/50 bg-open-soft/40 p-4">
      <div className="flex flex-col gap-1">
        <p className="text-xs font-medium text-open">Suggested page{suggestion.page && ` in ${suggestion.page}/`}</p>
        <h1 className="text-xl font-semibold">{suggestion.title}</h1>
      </div>
      <Origin projectId={projectId} suggestion={suggestion} />
      <Decision projectId={projectId} suggestion={suggestion} reword={{ text: suggestion.newText }} onAccepted={(page) => page && navigate(urlOf(page.path), { replace: true })}>
        <Markdown text={suggestion.newText} links={links} />
      </Decision>
    </section>
  )
}

/** Turns links to pages, nodes and nodes' files into addresses of the app (null: an ordinary link). */
function usePageLinks(projectId: string, from: string, urlOf: (page: string) => string) {
  // Stands for `urlOf`, so the function stays the same between renders.
  const prefix = urlOf('')
  const places = usePlaces(projectId)
  return useCallback((href: string) => {
    const target = pageLink(href, from)
    if (!target) return null
    if ('page' in target) return urlOf(target.page)
    return places.node(target.node, target.file)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `urlOf` is rebuilt every render; `prefix` says when it changes
  }, [places, from, prefix])
}
