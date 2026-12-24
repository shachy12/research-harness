import { type DockviewApi, type DockviewReadyEvent, type IDockviewPanelHeaderProps, type IDockviewPanelProps, DockviewReact } from 'dockview-react'
import 'dockview-react/dist/styles/dockview.css'
import { BookOpenIcon, MessageSquareIcon, WorkflowIcon } from 'lucide-react'
import { useContext, useEffect, useMemo, useState } from 'react'
import { useLocation, useParams, useSearchParams } from 'react-router'
import { useGraph } from '@/api/queries'
import { PlacesContext, placesOf } from '@/app/places'
import { ChatPane } from '@/features/chat/ChatPage'
import { GraphPage } from '@/features/graph/GraphPage'
import { KnowledgeView } from '@/features/knowledge/KnowledgeView'
import { defaultLayout, restoreLayout, saveLayout } from './layout'
import './workspace.css'

/**
 * A project: two tabs, the graph (or the chat opened from it) and the knowledge base, that can be dragged like
 * in an editor: next to each other, above each other, or into one group. The arrangement is
 * remembered. What each tab shows is in the URL, and links inside them stay here (`PlacesContext`);
 * the address of a link also names the tab it opens in (`#graph`, `#knowledge`; none: the graph).
 */
export function WorkspacePage() {
  const projectId = useParams().projectId!
  const [params] = useSearchParams()
  const { hash, key } = useLocation()
  const query = params.toString()
  const places = useMemo(() => placesOf(projectId, query), [projectId, query])
  const [dock, setDock] = useState<DockviewApi | null>(null)

  // `key` is new for every navigation, also to the same address: the tab comes to the front again.
  useEffect(() => {
    if (hash) dock?.getPanel(hash.slice(1))?.api.setActive()
  }, [dock, hash, key])

  const ready = ({ api }: DockviewReadyEvent) => {
    if (!restoreLayout(api)) defaultLayout(api)
    api.getPanel(hash.slice(1) || 'graph')?.api.setActive()
    api.onDidLayoutChange(() => saveLayout(api))
    setDock(api)
  }

  return (
    <PlacesContext value={places}>
      <DockviewReact
        key={projectId}
        className="dock size-full"
        theme={THEME}
        components={PANELS}
        defaultTabComponent={Tab}
        // Hidden tabs stay as they are (scroll positions, a reply streaming in, text being typed).
        defaultRenderer="always"
        disableFloatingGroups
        onReady={ready}
      />
    </PlacesContext>
  )
}

const THEME = { name: 'harness', className: 'dockview-theme-harness' }

/** Whether the panel is on screen (not behind another tab). */
function useShown({ api }: IDockviewPanelProps): boolean {
  const [shown, setShown] = useState(api.isVisible)
  useEffect(() => {
    // eslint-disable-next-line react/set-state-in-effect -- it may have changed before this listens
    setShown(api.isVisible)
    const listener = api.onDidVisibilityChange((e) => setShown(e.isVisible))
    return () => listener.dispose()
  }, [api])
  return shown
}

const PANELS = {
  graph: function GraphPanel(props: IDockviewPanelProps) {
    const projectId = useParams().projectId!
    const outer = useContext(PlacesContext)!
    const shown = useShown(props)
    const places = useMemo(() => ({ ...outer, shown }), [outer, shown])
    return (
      <PlacesContext value={places}>
        {places.openNode ? <ChatPane projectId={projectId} nodeId={places.openNode} /> : <GraphPage />}
      </PlacesContext>
    )
  },
  knowledge: function KnowledgePanel(props: IDockviewPanelProps) {
    const projectId = useParams().projectId!
    const [params] = useSearchParams()
    const places = useContext(PlacesContext)!
    const shown = useShown(props)
    return (
      <div className="flex h-full flex-col">
        <KnowledgeView projectId={projectId} selected={params.get('page')} urlOf={places.page} active={shown} />
      </div>
    )
  },
}

function Tab({ api }: IDockviewPanelHeaderProps) {
  const projectId = useParams().projectId!
  const { openNode } = useContext(PlacesContext)!
  const graph = useGraph(projectId).data
  const node = openNode ? graph?.nodes.find((n) => n.id === openNode) : undefined
  const waiting = graph?.pendingSuggestions ?? 0
  const [Icon, title] = api.id === 'knowledge' ? [BookOpenIcon, 'Knowledge'] as const
    : openNode ? [MessageSquareIcon, node?.title ?? 'Chat'] as const
    : [WorkflowIcon, 'Graph'] as const
  return (
    <div className="flex h-full max-w-64 items-center gap-1.5 px-3 text-sm" title="Drag to place it beside, above or below, or in one group with the other tab">
      <Icon className="size-3.5 shrink-0" />
      <span className="truncate">{title}</span>
      {api.id === 'knowledge' && waiting > 0 && (
        <span className="rounded-full bg-open-soft px-1.5 text-xs text-open tabular-nums" title={`${waiting} to review`}>{waiting}</span>
      )}
    </div>
  )
}
