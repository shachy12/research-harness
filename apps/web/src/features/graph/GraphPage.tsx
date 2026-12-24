import type { NodeSummary } from '@harness/shared'
import {
  Background,
  Controls,
  type Edge,
  MarkerType,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  useStore,
} from '@xyflow/react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useGraph, useRefreshAll } from '@/api/queries'
import { api } from '@/api/client'
import { usePlaces } from '@/app/places'
import { UsageBanner } from '@/components/UsageBanner'
import { Button } from '@/components/ui/button'
import { FoldVerticalIcon, PlusIcon, RotateCcwIcon, Trash2Icon, UnfoldVerticalIcon } from 'lucide-react'
import { MergeDialog } from '@/features/merge/MergeDialog'
import { useMergeSelection } from '@/features/merge/selection'
import { RenameDialog } from '@/features/rename/RenameDialog'
import { applyFolds, type FoldedGraph, useFoldedNodes } from './folds'
import { STUB_HEIGHT, STUB_WIDTH, layoutGraph } from './layout'
import { type CardData, type CardNode, NodeCard } from './NodeCard'
import { StubCard, type StubNode } from './StubCard'
import { DeleteNodeDialog } from './DeleteNodeDialog'
import { DeletedNodesDialog } from './DeletedNodesDialog'
import { NewRootDialog } from './NewRootDialog'
import { ResetDialog } from './ResetDialog'
import { forgetView, rememberView, rememberedView } from './viewMemory'

const nodeTypes = { card: NodeCard, stub: StubCard }

export function GraphPage() {
  const projectId = useParams().projectId!
  // One React Flow per project (`key`): switching projects keeps this page mounted, and React Flow
  // applies the remembered view (`defaultViewport`) only when it mounts.
  return (
    <ReactFlowProvider key={projectId}>
      <GraphView projectId={projectId} />
    </ReactFlowProvider>
  )
}

function GraphView({ projectId }: { projectId: string }) {
  const graph = useGraph(projectId)
  const navigate = useNavigate()
  const places = usePlaces(projectId)
  const selection = useMergeSelection()
  const [shake, setShake] = useState<{ id: string; key: number } | null>(null)
  const [hint, setHint] = useState<string | null>(null)
  const [mergeOpen, setMergeOpen] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [renaming, setRenaming] = useState<NodeSummary | null>(null)
  const [deleting, setDeleting] = useState<NodeSummary | null>(null)
  const [deletedOpen, setDeletedOpen] = useState(false)
  const deleted = graph.data?.deleted ?? []
  const [retrying, setRetrying] = useState(false)
  const flow = useReactFlow()
  const width = useStore((s) => s.width)
  const height = useStore((s) => s.height)
  const size = useRef(rememberedView(projectId)?.size)
  const refresh = useRefreshAll()
  const [newRootOpen, setNewRootOpen] = useState(false)

  const summaries = useMemo(() => graph.data?.nodes ?? [], [graph.data])
  // Any node can be merged, except a merge node that hasn't started yet (it has nothing to give).
  const mergeableIds = useMemo(() => new Set(summaries.filter((n) => !n.merge).map((n) => n.id)), [summaries])

  useEffect(() => {
    if (graph.data) selection.keepOnly(mergeableIds)
  }, [graph.data, mergeableIds, selection])

  const folds = useFoldedNodes()
  const shown = useMemo(() => applyFolds(summaries, folds.ids, folds.branchIds), [summaries, folds.ids, folds.branchIds])
  // Folds of this project that are stored, including ones open by themselves for now.
  const inProject = (id: string) => summaries.some((n) => n.id === id)
  const storedFolds = folds.ids.filter(inProject)
  const storedBranchFolds = folds.branchIds.filter(inProject)

  const usage = graph.data?.usage ?? null
  const limitReached = usage?.status === 'reached'
  const { nodes, edges } = useMemo(
    () => toFlow(shown, selection.ids, shake, limitReached, {
      onRename: setRenaming,
      onDelete: setDeleting,
      onFold: folds.fold,
      onUnfold: folds.unfold,
      onFoldBranches: folds.foldBranches,
    }),
    [shown, selection.ids, shake, limitReached, folds.fold, folds.unfold, folds.foldBranches],
  )
  // Nodes whose last message got no reply (failed, stopped, or hit the limit), and merges that
  // stopped before their results were written (Retry starts them again).
  const unanswered = summaries.filter((n) => {
    const pending = n.merge ?? n.compacting
    return pending ? !pending.running : !n.running && n.lastRole === 'user'
  })
  const retryAll = async () => {
    setRetrying(true)
    await Promise.allSettled(unanswered.map((n) => api.post(`/nodes/${n.id}/retry`)))
    await refresh()
    setRetrying(false)
  }

  // Fit the view the first time, and whenever the number of nodes changed since the last visit.
  // When the graph's area changes (the tabs, the window), what was in its middle stays there.
  useEffect(() => {
    if (!width || !height) return // not measured yet
    const before = size.current
    size.current = { width, height }
    if (!before) return
    const { x, y, zoom } = flow.getViewport()
    const viewport = { x: x + (width - before.width) / 2, y: y + (height - before.height) / 2, zoom }
    void flow.setViewport(viewport)
    const remembered = rememberedView(projectId)
    if (remembered) rememberView(projectId, { ...remembered, viewport, size: size.current })
  }, [flow, width, height, projectId])

  // Each project's pan/zoom is remembered (viewMemory), so returning to it keeps the view; new or
  // removed nodes (a fork, a merge, a delete) trigger a re-fit.
  const memory = rememberedView(projectId)
  useEffect(() => {
    if (!graph.data) return
    const remembered = rememberedView(projectId)
    if (!remembered || remembered.nodeCount !== nodes.length) {
      const nodeCount = nodes.length
      requestAnimationFrame(async () => {
        await flow.fitView({ padding: 0.2, maxZoom: 1, duration: remembered ? 300 : 0 })
        rememberView(projectId, { viewport: flow.getViewport(), nodeCount, size: size.current })
      })
    }
  }, [graph.data, nodes.length, projectId, flow])

  const selectedCount = selection.ids.length

  if (graph.isError) {
    return <p className="p-6 text-sm text-destructive">Could not load the graph: {graph.error.message}</p>
  }

  return (
    <div className="h-full bg-canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        colorMode="system"
        defaultViewport={memory?.viewport}
        minZoom={0.2}
        maxZoom={1.6}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        onNodeClick={(_, node) => {
          // A stub shows the done branches it stands for again.
          if (node.type === 'stub') folds.unfoldBranches([(node as StubNode).data.stub.parentId])
          else navigate(places.node(node.id))
        }}
        onNodeContextMenu={(event, node) => {
          event.preventDefault()
          if (node.type === 'stub') return
          if (mergeableIds.has(node.id)) {
            setHint(null)
            selection.toggle(node.id)
          } else {
            setHint('This merge has not started yet, so it has nothing to merge.')
            setShake((s) => ({ id: node.id, key: (s?.key ?? 0) + 1 }))
          }
        }}
        onPaneContextMenu={(event) => event.preventDefault()}
        onMoveEnd={(_, viewport) => rememberView(projectId, { viewport, nodeCount: nodes.length, size: size.current })}
      >
        <Background gap={20} size={1.2} color="var(--edge)" />
        <Controls showInteractive={false} position="top-right" />
        {(usage || unanswered.length > 1) && (
          <Panel position="top-center" className="max-w-[min(640px,calc(100vw-2rem))]">
            {usage ? (
              <UsageBanner usage={usage} className="bg-card shadow-sm">
                {unanswered.length > 0 && limitReached && <RetryAll count={unanswered.length} busy={retrying} onClick={retryAll} />}
              </UsageBanner>
            ) : (
              <div className="flex items-center gap-3 rounded-lg border bg-card px-3 py-2 text-sm shadow-sm">
                <span>{unanswered.length} nodes have no reply.</span>
                <RetryAll count={unanswered.length} busy={retrying} onClick={retryAll} />
              </div>
            )}
          </Panel>
        )}
        <Panel position="top-left" className="flex flex-col items-start gap-2">
          <div className="pointer-events-none flex flex-col gap-1 rounded-lg border bg-card px-3 py-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-2">
              <svg width="26" height="8" aria-hidden="true"><line x1="0" y1="4" x2="26" y2="4" stroke="var(--edge)" strokeWidth="2" /></svg>
              inherits full context
            </span>
            <span className="flex items-center gap-2">
              <svg width="26" height="8" aria-hidden="true"><line x1="0" y1="4" x2="26" y2="4" stroke="var(--status-merge)" strokeWidth="2" strokeDasharray="5 4" /></svg>
              passes only its result
            </span>
            <span className="flex items-center gap-2">
              <svg width="26" height="8" aria-hidden="true"><line x1="0" y1="4" x2="26" y2="4" stroke="var(--edge)" strokeWidth="2" strokeDasharray="2 3" /></svg>
              starts from a compact
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="bg-card"
            title="Start another independent conversation in this project (same folder, no shared context), on a git branch you choose"
            onClick={() => setNewRootOpen(true)}
          >
            <PlusIcon /> New root
          </Button>
          <Button variant="outline" size="sm" className="bg-card" onClick={() => setResetOpen(true)}>
            <RotateCcwIcon /> Start over
          </Button>
          {shown.foldAll.length + shown.foldAllBranches.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              className="bg-card"
              title="Fold every done branch (nothing running or unread), also under nodes that go on"
              onClick={() => {
                folds.fold(shown.foldAll)
                folds.foldBranches(shown.foldAllBranches)
              }}
            >
              <FoldVerticalIcon /> Fold done
            </Button>
          )}
          {(shown.folded.size > 0 || shown.stubs.length > 0) && (
            <Button
              variant="outline"
              size="sm"
              className="bg-card"
              onClick={() => {
                folds.unfold(storedFolds)
                folds.unfoldBranches(storedBranchFolds)
              }}
            >
              <UnfoldVerticalIcon /> Unfold all
            </Button>
          )}
          {deleted.length > 0 && (
            <Button variant="outline" size="sm" className="bg-card" onClick={() => setDeletedOpen(true)}>
              <Trash2Icon /> Deleted ({deleted.length})
            </Button>
          )}
        </Panel>
        <Panel position="bottom-left" className="flex flex-wrap items-center gap-2">
          <Button
            className="bg-merge text-white hover:bg-merge/90"
            disabled={selectedCount < 2}
            onClick={() => setMergeOpen(true)}
          >
            ⑃ Merge {selectedCount > 0 ? `${selectedCount} ` : ''}selected
          </Button>
          <span className="rounded-lg border bg-card px-3 py-1.5 text-xs text-muted-foreground">
            {hint ??
              (selectedCount === 1
                ? 'Select at least one more node to merge.'
                : 'Click a node to open its chat. Right-click nodes to select them for merge.')}
          </span>
        </Panel>
      </ReactFlow>

      {resetOpen && (
        <ResetDialog
          projectId={projectId}
          nodeCount={summaries.length}
          onDone={() => {
            selection.clear()
            setHint(null)
            // Re-fit the view to the new, single root.
            forgetView(projectId)
          }}
          onClose={() => setResetOpen(false)}
        />
      )}

      {newRootOpen && <NewRootDialog projectId={projectId} onClose={() => setNewRootOpen(false)} />}
      {renaming && <RenameDialog node={renaming} onClose={() => setRenaming(null)} />}
      {deletedOpen && <DeletedNodesDialog deleted={deleted} onClose={() => setDeletedOpen(false)} />}
      {deleting && (
        <DeleteNodeDialog
          node={deleting}
          childCount={summaries.filter((n) => n.parentIds.includes(deleting.id)).length}
          running={deleting.running}
          onDeleted={() => setHint(null)}
          onClose={() => setDeleting(null)}
        />
      )}

      {mergeOpen && (
        <MergeDialog
          projectId={projectId}
          nodes={summaries}
          parentIds={selection.ids}
          onClose={() => setMergeOpen(false)}
        />
      )}
    </div>
  )
}

function RetryAll({ count, busy, onClick }: { count: number; busy: boolean; onClick: () => void }) {
  return (
    <Button size="sm" variant="outline" className="bg-card text-foreground" disabled={busy} onClick={onClick}>
      {busy ? 'Retrying…' : count === 1 ? 'Retry it' : `Retry all ${count}`}
    </Button>
  )
}

function toFlow(
  shown: FoldedGraph,
  selected: string[],
  shake: { id: string; key: number } | null,
  limitReached: boolean,
  actions: Pick<CardData, 'onRename' | 'onDelete' | 'onFold' | 'onUnfold' | 'onFoldBranches'>,
) {
  const positions = layoutGraph([
    ...shown.visible.map(({ summary, parentIds }) => ({ id: summary.id, parentIds })),
    ...shown.stubs.map((s) => ({ id: s.id, parentIds: [s.parentId], width: STUB_WIDTH, height: STUB_HEIGHT })),
  ])
  const cards: CardNode[] = shown.visible.map(({ summary }) => ({
    id: summary.id,
    type: 'card',
    position: positions.get(summary.id)!,
    data: {
      summary,
      mergeSelected: selected.includes(summary.id),
      shakeKey: shake?.id === summary.id ? shake.key : 0,
      limitReached,
      folded: shown.folded.get(summary.id) ?? 0,
      foldable: shown.foldable.get(summary.id) ?? 0,
      branchFoldable: shown.branchFoldable.get(summary.id) ?? 0,
      ...actions,
    },
  }))
  const stubs: StubNode[] = shown.stubs.map((stub) => ({ id: stub.id, type: 'stub', position: positions.get(stub.id)!, data: { stub } }))
  const nodes: (CardNode | StubNode)[] = [...cards, ...stubs]

  // A parent hidden in a fold is replaced by the folded card or stub (`parentIds` from applyFolds).
  const stubEdges: Edge[] = shown.stubs.map((stub) => ({
    id: `${stub.parentId}->${stub.id}`,
    source: stub.parentId,
    target: stub.id,
    style: { stroke: 'var(--edge)', strokeWidth: 1.8, strokeDasharray: '4 4' },
    markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--edge)', width: 14, height: 14 },
  }))
  const cardEdges: Edge[] = shown.visible.flatMap(({ summary: child, parentIds }) =>
    parentIds.map((parentId) => {
      const isMerge = child.parentIds.length > 1
      // A compact branch gets a compact of its parent, not the whole conversation.
      const isCompact = !isMerge && child.compact
      const color = isMerge ? 'var(--status-merge)' : 'var(--edge)'
      const label = isMerge ? 'result' : isCompact ? 'compact' : null
      return {
        id: `${parentId}->${child.id}`,
        source: parentId,
        target: child.id,
        style: { stroke: color, strokeWidth: 1.8, strokeDasharray: isMerge ? '6 5' : isCompact ? '2 3' : undefined },
        markerEnd: { type: MarkerType.ArrowClosed, color, width: 14, height: 14 },
        ...(label && {
          label,
          labelStyle: { fill: isMerge ? 'var(--status-merge)' : 'var(--muted-foreground)', fontSize: 11, fontFamily: 'ui-monospace, monospace' },
          labelBgStyle: { fill: 'var(--canvas)' },
        }),
      }
    }),
  )
  return { nodes, edges: [...stubEdges, ...cardEdges] }
}
