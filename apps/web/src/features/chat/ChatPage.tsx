import { type Attachment, type DagNode, type FolderHolder, type ForkProposal, type NodeDetail, type NodeSummary, formatElapsed, toolActivity } from '@harness/shared'
import { BookPlusIcon, CodeXmlIcon, PencilIcon, Trash2Icon } from 'lucide-react'
import { Fragment, Suspense, lazy, useEffect, useEffectEvent, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { useGraph, useNodeChanges, useNodeDetail, useOpenInEditor, useReloadFiles, useRetry, useSetDone } from '@/api/queries'
import { usePlaces } from '@/app/places'
import { CompactChip, DirectChip, MergeChip, StatusChip } from '@/components/StatusChip'
import { UsageBanner } from '@/components/UsageBanner'
import { activityOf } from '@/lib/activity'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { ChangesPanel } from '@/features/editing/ChangesPanel'
import { ForkDialog } from '@/features/fork/ForkDialog'
import { ProposalBox } from '@/features/fork/ProposalBox'
import { NodeModelPicker } from '@/features/model/NodeModelPicker'
import { PluginBuildBar } from '@/features/plugins/PluginBuildBar'
import { SandboxToggle } from '@/features/sandbox/SandboxToggle'
import { DeleteNodeDialog } from '@/features/graph/DeleteNodeDialog'
import { RenameDialog } from '@/features/rename/RenameDialog'
import { describeReset, limitName } from '@/lib/limit'
import { itemTitle, resolveSelection } from '@/lib/listItems'
import { contextTokens, estimateTokens } from '@/lib/tokens'
import { useDropZone } from '@/lib/useDropZone'
import { useNow } from '@/lib/useNow'
import { cn } from '@/lib/utils'
import { AskApprovalBox } from './AskApprovalBox'
import { AttachMenu } from './AttachMenu'
import { ChatSearch } from './ChatSearch'
import { PendingAttachments } from './AttachmentChip'
import { InheritedContext } from './InheritedContext'
import { useAttachments } from './useAttachments'
import { keepDraftFiles, useDraft } from './drafts'
import { ListSelectionContext, useListSelection, useListSelectionState } from './listSelection'
import { SelectionBar } from './SelectionBar'
import { useChatScroll } from './useChatScroll'
import { MessageView } from './MessageView'
import { type StreamError, useChatStream } from './useChatStream'

// The Files view (and the code viewer it brings) loads the first time it is opened.
const FilesView = lazy(() => import('@/features/files/FilesView').then((m) => ({ default: m.FilesView })))

type View = 'chat' | 'files'
const VIEWS: { id: View; label: string }[] = [
  { id: 'chat', label: 'Chat' },
  { id: 'files', label: 'Files' },
]

/** What "Update knowledge" sends. The tools' own descriptions say how to write suggestions. */
const UPDATE_KNOWLEDGE =
  'Go over what this conversation has settled and suggest updates to the knowledge base (with suggest_edit and suggest_page): only what is worth remembering and is not there yet, ' +
  'including what we ruled out. If there is nothing new, say so. Then tell me in a sentence or two what you suggested.'

/** One component instance per node, so streaming state never leaks between nodes. */
export function ChatPane(props: { projectId: string; nodeId: string }) {
  return <ChatView key={props.nodeId} {...props} />
}

/**
 * 'fork-selection' is the fork dialog started from the list items ticked in the replies;
 * a ForkProposal opens it with the branches the model proposed.
 */
type DialogKind = 'fork' | 'fork-selection' | ForkProposal | 'rename' | 'delete' | null

function ChatView({ projectId, nodeId }: { projectId: string; nodeId: string }) {
  const detail = useNodeDetail(nodeId)
  const graph = useGraph(projectId)
  const navigate = useNavigate()
  const places = usePlaces(projectId)
  const graphUrl = places.graph
  const [dialog, setDialog] = useState<DialogKind>(null)
  const selection = useListSelectionState()
  const hasSelection = selection.items.length > 0
  const openInEditor = useOpenInEditor()
  const reloadFiles = useReloadFiles()
  // A reply is running (reported by the conversation, which streams it): the Files view then reloads now and then.
  const [working, setWorking] = useState(false)

  // Chat or Files, and the file shown, live in the URL (?view=files&file=…): a reload or the back
  // button keeps them. Once opened, the views stay mounted and the hidden ones are only made
  // invisible, so switching back finds each as it was (scroll positions, open folders, the file).
  const [params, setParams] = useSearchParams()
  const view: View = VIEWS.find((v) => v.id === params.get('view'))?.id ?? 'chat'
  const showFiles = view === 'files'
  const file = params.get('file')
  const [filesOpened, setFilesOpened] = useState(showFiles)
  if (showFiles && !filesOpened) setFilesOpened(true)
  const setView = (to: View) =>
    setParams((p) => {
      const next = new URLSearchParams(p)
      if (to === 'chat') next.delete('view')
      else next.set('view', to)
      return next
    })
  const selectFile = (path: string) =>
    setParams((p) => {
      const next = new URLSearchParams(p)
      next.set('file', path)
      return next
    }, { replace: true })

  // Esc clears ticked list items first, then leaves the Files view, then returns to the graph
  // (dialogs, and the viewer's search box, handle their own Esc first).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || dialog || e.defaultPrevented || !places.shown) return
      if (view !== 'chat') setView('chat')
      else if (hasSelection) selection.clear()
      else navigate(graphUrl)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `selection` and `setView` are rebuilt every render
  }, [navigate, graphUrl, dialog, hasSelection, view, places.shown])

  if (detail.isError) {
    return (
      <div className="grid h-full place-items-center p-4 text-sm">
        <div className="flex flex-col items-center gap-3">
          <p className="text-destructive">Could not load this node: {detail.error.message}</p>
          <Button variant="outline" nativeButton={false} render={<Link to={graphUrl} />}>← Back to the graph</Button>
        </div>
      </div>
    )
  }
  // Wait for the fresh copy that opening the chat fetches: the opening scroll position depends on
  // what has been read, and a copy cached from an earlier visit may be out of date. Only while that
  // fetch is actually running, though: if none is (it was skipped or dropped), use what we have
  // rather than wait forever.
  const waitingForFresh = !detail.isFetchedAfterMount && detail.isFetching
  if (!detail.data || waitingForFresh) return <p className="p-6 text-sm text-muted-foreground">Loading…</p>

  const { node } = detail.data
  // Everything the node's next prompt contains: what it inherits plus its own messages.
  const historyTokens = contextTokens(detail.data.inherited) + detail.data.messages.reduce((s, m) => s + estimateTokens(m.content), 0)
  // Changes after each reply, so the files and changes are loaded again.
  const filesVersion = `${node.filesChanged}-${detail.data.messages.length}`
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-3 border-b px-4 py-2">
        <Button variant="outline" size="sm" nativeButton={false} render={<Link to={graphUrl} />}>← Graph</Button>
        <Breadcrumb node={node} nodes={graph.data?.nodes ?? []} projectId={projectId} />
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <div className="flex overflow-hidden rounded-lg border text-sm" role="group" aria-label="View">
            {VIEWS.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                aria-pressed={view === id}
                className={cn('px-3 py-1', view === id ? 'bg-muted font-medium' : 'text-muted-foreground hover:bg-muted/60')}
                onClick={() => {
                  // The copy may have changed since the Files view last loaded (a reply editing, or by hand).
                  if (id === 'files') void reloadFiles(node.id)
                  setView(id)
                }}
              >
                {label}
                {id === 'files' && <FilesChangedCount node={node} version={filesVersion} />}
              </button>
            ))}
          </div>
          <Button
            variant="outline"
            size="sm"
            title="Open this node's copy of the project in VS Code"
            disabled={openInEditor.isPending}
            onClick={() => openInEditor.mutate({ nodeId: node.id })}
          >
            <CodeXmlIcon /> Open in VS Code
          </Button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <ListSelectionContext value={selection}>
          <Conversation key={node.id} detail={detail.data} onDialog={setDialog} hidden={view !== 'chat' || !places.shown} onWorking={setWorking} />
        </ListSelectionContext>
        {filesOpened && (
          <div className={cn('absolute inset-0 flex flex-col bg-background', !showFiles && 'invisible')}>
            <Suspense fallback={<p className="p-6 text-sm text-muted-foreground">Loading…</p>}>
              <FilesView
                node={node}
                version={filesVersion}
                live={showFiles && working}
                linkedFile={file}
                onSelect={selectFile}
              />
            </Suspense>
          </div>
        )}
      </div>

      {dialog !== null && dialog !== 'rename' && dialog !== 'delete' && (
        <ForkDialog
          node={node}
          inheritedTokens={historyTokens}
          existingBranches={detail.data.forks.reduce((n, f) => n + f.childIds.length, 0)}
          items={
            dialog === 'fork-selection'
              ? resolveSelection(selection.items, detail.data.messages.map((m) => m.id)).map((i) => ({
                  text: i.text,
                  title: i.title ?? itemTitle(i.text),
                }))
              : undefined
          }
          proposal={typeof dialog === 'object' ? dialog : undefined}
          untrusted={detail.data.untrusted}
          onForked={() => navigate(graphUrl)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === 'rename' && <RenameDialog node={node} onClose={() => setDialog(null)} />}
      {dialog === 'delete' && (
        <DeleteNodeDialog
          node={node}
          childCount={detail.data.childIds.length}
          running={detail.data.running}
          onDeleted={() => navigate(graphUrl)}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  )
}

/** `hidden`: the Files or Knowledge view covers it (kept mounted, so its scroll position and stream stay). */
/**
 * How many files the node changes, on the Files button. The live count once the changes are loaded
 * (the chat's changes panel and the Files view load them, also during a reply); before that the
 * count saved after the last reply.
 */
function FilesChangedCount({ node, version }: { node: DagNode; version: string }) {
  const changes = useNodeChanges(node.id, true, version) // the server says null while there's no branch
  const count = changes.data?.files.length ?? node.filesChanged
  return count ? <span className="font-normal text-muted-foreground"> · {count} changed</span> : null
}

function Conversation({ detail, onDialog, hidden, onWorking }: {
  detail: NodeDetail
  onDialog: (d: DialogKind) => void
  hidden: boolean
  onWorking: (working: boolean) => void
}) {
  const { node, messages, inherited, forks, merge, compacting } = detail
  /** The branches forked off after the first `count` messages (shown at that point in the chat). */
  const forkMarker = (count: number) => {
    const fork = forks.find((f) => f.at === count)
    return fork && <ForkMarker projectId={node.projectId} childIds={fork.childIds} />
  }
  const selection = useListSelection()
  const picked = selection ? resolveSelection(selection.items, messages.map((m) => m.id)) : []
  const stream = useChatStream(node.id)
  // The files attached but not sent are kept per node, also when you leave it (the text too: see Composer).
  const [keepFiles] = useState(() => keepDraftFiles(node.id))
  const files = useAttachments(node.projectId, keepFiles)
  const retry = useRetry()
  const setDone = useSetDone()
  // A merge node takes messages once its results are written and its first message was sent; a
  // compact branch once its compact is written (its first message is answered then).
  const canWrite = merge === null && compacting === null
  // Drop files and folders anywhere on the chat to attach them to the next message.
  const drop = useDropZone(files.addPicked, canWrite)

  // The streamed copies are shown until the refetched saved messages replace them, so nothing appears twice.
  const [sentFiles, setSentFiles] = useState<Attachment[]>([])
  const { scrollRef, endRef, onScroll, pinNext } = useChatScroll({
    nodeId: node.id,
    messages,
    readUpto: node.readUpto,
    contentKey: [messages.length, stream.replyText, stream.userText, stream.toolCalls.length],
    hidden,
  })
  /** Resolves true if the message was refused (the composer then gets its text back). */
  const send = (text: string, attachments: Attachment[] = []) => {
    pinNext() // your message goes to the top; the reply then grows below it without moving the view
    setSentFiles(attachments)
    return stream.send(text, attachments, messages.length)
  }
  // The server saves your message as soon as you send it, so the saved list may already hold it
  // (any refetch during the reply, e.g. when the window is shown again): the streamed copy of your
  // message gives way then, but the streamed reply stays until the saved reply arrives.
  const showStreamedUser = stream.active && messages.length === stream.baseline
  const showStreamed = stream.active && messages.length <= stream.baseline + (stream.userText !== null ? 1 : 0)

  // Progress while working: what the model is doing right now, and for how long.
  const working = stream.active || detail.running
  // Another node works in the project folder (this node works there too): it has to wait.
  const folderBusy = working ? null : detail.folderBusy
  useEffect(() => onWorking(working), [onWorking, working])
  const pending = merge ?? compacting
  const now = useNow(working || pending?.running === true)
  const startedAt = stream.startedAt ?? detail.run?.startedAt ?? pending?.startedAt
  const elapsed = (working || pending?.running) && startedAt ? formatElapsed(now - Date.parse(startedAt)) : undefined
  const runningTool = stream.toolCalls.findLast((c) => c.status === 'running')
  const currentActivity = stream.approval
    ? 'Waiting for your approval'
    : runningTool
    ? toolActivity(runningTool)
    : stream.thinking || stream.toolCalls.length > 0
      ? 'Thinking'
      : 'Starting Claude'

  // The node may already be working (a branch started by fork, a merge, or a reply sent from
  // another page): watch it while it runs. The cleanup stops watching, so React's double mount in
  // development (and leaving the page) can't leave a dead watch behind. Not while sending: the
  // send already streams the reply.
  const startWatching = useEffectEvent(() => {
    if (stream.userText !== null) return undefined
    return stream.attach(messages.length)
  })
  useEffect(() => {
    if (!detail.running) return
    return startWatching()
  }, [detail.running])

  const done = node.status === 'finished'
  // The last message is yours and nothing is answering it: the reply failed or was stopped early.
  const unanswered = canWrite && !working && messages.at(-1)?.role === 'user'
  const limitReached = detail.usage?.status === 'reached'

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', hidden && 'invisible')} {...drop.props}>
      {drop.dragging && (
        <div className="pointer-events-none absolute inset-2 z-10 grid place-items-center rounded-xl border-2 border-dashed border-primary bg-background/80 text-sm font-medium text-primary">
          Drop files or folders to attach them to your next message
        </div>
      )}
      <ChatSearch scrollRef={scrollRef} active={!hidden} />
      <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 px-4 py-5">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl font-semibold text-balance">
              {node.title}
              <Button
                variant="ghost"
                size="icon-xs"
                className="ml-1 align-middle text-muted-foreground"
                aria-label="Rename"
                title="Rename"
                onClick={() => onDialog('rename')}
              >
                <PencilIcon />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                className="align-middle text-muted-foreground hover:text-destructive"
                aria-label="Delete"
                title="Delete this node"
                onClick={() => onDialog('delete')}
              >
                <Trash2Icon />
              </Button>
            </h1>
            <StatusChip
              status={node.status}
              activity={activityOf(node.status, working, messages.at(-1)?.role ?? null, limitReached, forks.some((f) => f.at === messages.length), merge, compacting, folderBusy !== null)}
              elapsed={elapsed}
            />
            {node.parentIds.length > 1 && <MergeChip />}
            {node.compact && <CompactChip />}
            {node.direct && <DirectChip />}
          </div>

          <UsageBanner usage={detail.usage} />

          <InheritedContext items={inherited} />

          {merge && (
            <MergeProgress
              merge={merge}
              prompt={node.mergePrompt}
              retrying={retry.isPending}
              retryError={retry.error?.message}
              onRetry={() => retry.mutate(node.id)}
            />
          )}
          {messages.length === 0 && !stream.active && !merge && (
            <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
              {inherited.length
                ? 'This node already has the context above. Ask its question to start.'
                : 'Start the research: describe what you want to find out.'}
            </p>
          )}

          {forkMarker(0)}
          {messages.map((m, i) => (
            <Fragment key={m.id}>
              <MessageView id={m.id} role={m.role} text={m.content} toolCalls={m.toolCalls} attachments={m.attachments} sandboxed={m.sandboxed} />
              {/* A proposal waits until it's reviewed: a fork after this reply dealt with it. */}
              {m.forkProposal && canWrite && !forks.some((f) => f.at > i) && (
                <ProposalBox proposal={m.forkProposal} disabled={working} onReview={() => onDialog(m.forkProposal)} />
              )}
              {forkMarker(i + 1)}
            </Fragment>
          ))}
          {showStreamedUser && stream.userText && <MessageView role="user" text={stream.userText} attachments={sentFiles} />}
          {showStreamed && (stream.replyText || stream.toolCalls.length > 0) && (
            <MessageView role="assistant" text={stream.replyText} toolCalls={stream.toolCalls} streaming />
          )}
          {showStreamed && !stream.replyText && (
            <p className="flex items-center gap-2 text-sm text-muted-foreground tabular-nums">
              <span className="size-2 shrink-0 animate-pulse rounded-full bg-open" aria-hidden="true" />
              <span className="min-w-0 truncate">{currentActivity}…</span>
              {elapsed && <span className="shrink-0">· {elapsed}</span>}
            </p>
          )}
          {showStreamed && stream.approval && <AskApprovalBox nodeId={node.id} approval={stream.approval} />}
          {compacting && (
            <CompactProgress
              compacting={compacting}
              retrying={retry.isPending}
              retryError={retry.error?.message}
              onRetry={() => retry.mutate(node.id)}
            />
          )}
          {unanswered ? (
            <NoReply
              error={stream.error}
              folderBusy={folderBusy}
              limit={limitReached ? detail.usage : null}
              retrying={retry.isPending}
              retryError={retry.error?.message}
              onRetry={() => {
                stream.clearError()
                retry.mutate(node.id)
              }}
            />
          ) : (
            stream.error && (
              <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">{stream.error.message}</p>
            )
          )}

          <ChangesPanel node={node} version={`${node.filesChanged}-${messages.length}`} working={working} />
          <div ref={endRef} />
        </div>
      </div>

      <div className="border-t">
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-4 py-3">
          <SelectionBar
            picked={picked}
            ticked={selection?.items.length ?? 0}
            disabled={stream.active}
            onFork={() => onDialog('fork-selection')}
            onClear={() => selection?.clear()}
          />
          {node.direct && <PluginBuildBar projectId={node.projectId} working={working} />}
          {canWrite ? (
            <Composer
              nodeId={node.id}
              files={files}
              active={stream.active}
              folderBusy={folderBusy}
              unanswered={unanswered}
              onSend={send}
              onStop={stream.stop}
            />
          ) : (
            <p className="rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
              {merge
                ? 'You can write here once the merge has written its results and started.'
                : 'You can write here once its compact is written and it has answered your first message.'}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" disabled={stream.active || !canWrite} onClick={() => onDialog('fork')}>
              ⑂ Fork
            </Button>
            {canWrite && (
              <Button
                variant="outline"
                size="sm"
                disabled={working || folderBusy !== null || node.sandboxed || (messages.length === 0 && inherited.length === 0)}
                title={node.sandboxed
                  ? 'Not available in the sandbox: it has no access to the knowledge base tools'
                  : 'Ask the model to suggest what this conversation settled for the knowledge base. You review each suggestion.'}
                onClick={() => void send(UPDATE_KNOWLEDGE)}
              >
                <BookPlusIcon /> Update knowledge
              </Button>
            )}
            {canWrite && (
              <Button
                variant="outline"
                size="sm"
                aria-pressed={done}
                className={done ? 'border-done/70 bg-done-soft text-done hover:bg-done-soft/70 hover:text-done' : undefined}
                title={done ? 'Marked done. Click to unmark; sending a message unmarks it too.' : 'Mark this node done (a green marker on the graph). Sending a message later unmarks it.'}
                disabled={setDone.isPending}
                onClick={() => setDone.mutate({ nodeId: node.id, done: !done })}
              >
                ✓ {done ? 'Done' : 'Mark done'}
              </Button>
            )}
            {canWrite && !node.direct && <SandboxToggle node={node} untrusted={detail.untrusted} disabled={working} />}
            {canWrite && (
              <NodeModelPicker
                node={node}
                replyCount={messages.filter((m) => m.role === 'assistant').length}
                historyTokens={contextTokens(inherited) + messages.reduce((sum, m) => sum + estimateTokens(m.content), 0)}
                lastReplyModel={messages.findLast((m) => m.role === 'assistant')?.model ?? null}
                disabled={working}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * The message box. The text you type lives here, not in the conversation, so a keystroke renders
 * only this box (the unsent text is kept per node, also when you leave it: `useDraft`).
 */
function Composer({ nodeId, files, active, folderBusy, unanswered, onSend, onStop }: {
  nodeId: string
  files: ReturnType<typeof useAttachments>
  /** A reply is streaming: Send becomes Stop. */
  active: boolean
  folderBusy: FolderHolder | null
  /** The No-reply box already says the folder is busy. */
  unanswered: boolean
  /** Resolves true if the message was refused. */
  onSend: (text: string, attachments: Attachment[]) => Promise<boolean>
  onStop: () => void
}) {
  const draft = useDraft(nodeId)
  const submit = () => {
    const text = draft.text.trim()
    if (!text || active || files.uploading || folderBusy) return
    draft.clear()
    // Refused (e.g. another node works in the project folder): give the text back, unless you've
    // started a new one meanwhile.
    void onSend(text, files.ready).then((failed) => {
      if (failed && !draft.current().trim()) draft.setText(text)
    })
    files.clear()
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      <PendingAttachments files={files.files} onRemove={files.remove} />
      {folderBusy && !unanswered && (
        <p role="status" className="rounded-lg bg-merge-soft px-3 py-2 text-sm text-merge">
          "{folderBusy.title}" is working in the project folder right now. Only one node works there at a time:
          you can send once it has finished.
        </p>
      )}
      <div className="flex items-end gap-2">
        <AttachMenu onFiles={files.addFiles} onFolders={files.addFolders} />
        <Textarea
          aria-label="Message"
          rows={2}
          placeholder="Message this node… (Enter to send, Shift+Enter for a new line)"
          value={draft.text}
          onChange={(e) => draft.setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
          className="max-h-48 min-h-11 resize-none"
        />
        {active ? (
          <Button type="button" variant="outline" onClick={onStop}>Stop</Button>
        ) : (
          <Button
            type="submit"
            disabled={!draft.text.trim() || files.uploading || folderBusy !== null}
            title={files.uploading ? 'Waiting for uploads to finish' : folderBusy ? `Waiting for "${folderBusy.title}" to finish in the project folder` : undefined}
          >
            Send
          </Button>
        )}
      </div>
    </form>
  )
}

/** The last message got no reply: say why (when known) and offer to send it again. */
function NoReply({ error, folderBusy, limit, retrying, retryError, onRetry }: {
  error: StreamError | null
  /** Another node works in the project folder, so this one (working there too) has to wait. */
  folderBusy: FolderHolder | null
  limit: NodeDetail['usage']
  retrying: boolean
  retryError?: string
  onRetry: () => void
}) {
  const now = useNow(true, 30_000)
  const resetsAt = error?.resetsAt ?? limit?.resetsAt
  const message = folderBusy
    ? `"${folderBusy.title}" is working in the project folder right now, and only one node works there at a time. Retry once it has finished.`
    : error?.kind === 'usage_limit' || (!error && limit)
      ? `Claude ${limit ? limitName(limit) : 'usage limit'} reached${resetsAt ? `: it resets at ${describeReset(resetsAt, now)}` : ''}. Retry once it has reset.`
      : (error?.message ?? 'No reply: it failed or was stopped before writing anything.')

  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
      <span className="min-w-0 flex-1">{message}</span>
      <Button size="sm" variant="outline" className="bg-background text-foreground" disabled={retrying} onClick={onRetry}>
        {retrying ? 'Retrying…' : 'Retry'}
      </Button>
      {retryError && <span className="basis-full">{retryError}</span>}
    </div>
  )
}

/** A merge node writing the results of the nodes it merges, or stopped before it could. */
function MergeProgress({ merge, prompt, retrying, retryError, onRetry }: {
  merge: NonNullable<NodeDetail['merge']>
  prompt: string | null
  retrying: boolean
  retryError?: string
  onRetry: () => void
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-merge/40 bg-merge-soft px-4 py-3 text-sm">
      {merge.running ? (
        <p className="flex items-center gap-2 font-medium text-merge">
          <span className="size-2 shrink-0 animate-pulse rounded-full bg-merge" aria-hidden="true" />
          Merge in progress · {merge.activity}…
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-3 text-destructive">
          <span className="min-w-0 flex-1">{merge.error}</span>
          <Button size="sm" variant="outline" className="bg-background text-foreground" disabled={retrying} onClick={onRetry}>
            {retrying ? 'Retrying…' : 'Retry the merge'}
          </Button>
          {retryError && <span className="basis-full">{retryError}</span>}
        </div>
      )}
      <p className="text-muted-foreground">
        Each merged node's result is written first; then this node starts with them on your first message
        {prompt ? ':' : '.'}
      </p>
      {prompt && <p className="rounded-md bg-background/70 px-3 py-2 whitespace-pre-wrap">{prompt}</p>}
    </div>
  )
}

/** A compact branch waiting for the compact of its parent, or stopped before it was written. */
function CompactProgress({ compacting, retrying, retryError, onRetry }: {
  compacting: NonNullable<NodeDetail['compacting']>
  retrying: boolean
  retryError?: string
  onRetry: () => void
}) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-merge/40 bg-merge-soft px-4 py-3 text-sm">
      {compacting.running ? (
        <p className="flex items-center gap-2 font-medium text-merge">
          <span className="size-2 shrink-0 animate-pulse rounded-full bg-merge" aria-hidden="true" />
          {compacting.activity}…
        </p>
      ) : (
        <div className="flex flex-wrap items-center gap-3 text-destructive">
          <span className="min-w-0 flex-1">{compacting.error}</span>
          <Button size="sm" variant="outline" className="bg-background text-foreground" disabled={retrying} onClick={onRetry}>
            {retrying ? 'Retrying…' : 'Retry the compact'}
          </Button>
          {retryError && <span className="basis-full">{retryError}</span>}
        </div>
      )}
      <p className="text-muted-foreground">
        This branch starts from a compact of its parent's conversation instead of all of it. The compact is
        written first (once for every compact branch of the same fork); then the message above is answered.
      </p>
    </div>
  )
}

/** Where branches were forked off: they inherit the conversation above this line, not what follows. */
function ForkMarker({ projectId, childIds }: { projectId: string; childIds: string[] }) {
  const graph = useGraph(projectId)
  const places = usePlaces(projectId)
  const titles = new Map(graph.data?.nodes.map((n) => [n.id, n.title]))
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" role="note">
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
      <span className="max-w-[80%] text-center">
        <span className="text-frozen">⑂</span> Forked here into{' '}
        {childIds.map((id, i) => (
          <Fragment key={id}>
            {i > 0 && ', '}
            <Link className="text-primary underline underline-offset-2" to={places.node(id)}>
              {titles.get(id) ?? 'branch'}
            </Link>
          </Fragment>
        ))}
      </span>
      <span className="h-px flex-1 bg-border" aria-hidden="true" />
    </div>
  )
}

/** Ancestors through first parents; a merge node shows its merged branches instead. */
function Breadcrumb({ node, nodes, projectId }: { node: DagNode; nodes: NodeSummary[]; projectId: string }) {
  const places = usePlaces(projectId)
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const path: DagNode[] = []
  let current: DagNode | undefined = node
  while (current) {
    path.unshift(current)
    current = current.parentIds.length === 1 ? byId.get(current.parentIds[0]) : undefined
  }
  const top = path[0]
  const link = (n: DagNode) => (
    <Link className="max-w-full truncate text-primary hover:underline" title={n.title} to={places.node(n.id)}>{n.title}</Link>
  )

  return (
    <nav aria-label="Breadcrumb" className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground">
      {top.parentIds.length > 1 && (
        <>
          {top.parentIds.map((id, i) => {
            const p = byId.get(id)
            return p ? <Fragment key={id}>{i > 0 && ' + '}{link(p)}</Fragment> : null
          })}
          <span>→</span>
        </>
      )}
      {path.map((n, i) => (
        <Fragment key={n.id}>
          {i > 0 && <span>›</span>}
          {i === path.length - 1 ? <span className="max-w-full truncate text-foreground" title={n.title}>{n.title}</span> : link(n)}
        </Fragment>
      ))}
    </nav>
  )
}
