import type { DagNode, PluginDocument, PluginInfo, Project, SavedPluginDocument } from '@harness/shared'
import { type ReactNode, useEffect, useEffectEvent, useRef } from 'react'
import { api } from '@/api/client'
import { useGraph, usePlugins } from '@/api/queries'
import { useDark } from '@/lib/theme'

/** How often an open tab looks for changes made elsewhere (by the model, or in another window). */
const LOOK_MS = 1000

/** A plugin's tab: its page, for the open node or the project. */
export function PluginPane({ projectId, pluginId, nodeId, shown }: { projectId: string; pluginId: string; nodeId: string | null; shown: boolean }) {
  const plugin = usePlugins(projectId).data?.plugins.find((p) => p.id === pluginId)
  const graph = useGraph(projectId).data
  const node = nodeId ? graph?.nodes.find((n) => n.id === nodeId) : undefined
  if (!plugin || !graph) return null
  if (plugin.scope === 'node' && !node) {
    return <Message>{nodeId ? 'This node is not there any more.' : `Open a node to see its ${plugin.name.toLowerCase()}. Drag this tab beside the graph's to see both.`}</Message>
  }
  return (
    <PluginFrame
      // A page belongs to one node: another node gets a fresh one, so nothing can end up on the wrong one.
      key={`${pluginId} ${plugin.revision} ${plugin.scope === 'node' ? nodeId : ''}`}
      plugin={plugin}
      project={graph.project}
      node={node ?? null}
      shown={shown}
    />
  )
}

const Message = ({ children }: { children: ReactNode }) => (
  <div className="grid h-full place-items-center p-6 text-center text-sm text-muted-foreground"><p className="max-w-sm">{children}</p></div>
)

type Scope = 'node' | 'project'
/** What the page asks (see plugins/api/page.js). */
type Request = { harness: 1; event: 'ready' } | { harness: 1; id: number; method: 'get' | 'set' | 'watch'; scope: Scope; key: string; value?: unknown; version?: number }

/**
 * The page runs in a sandboxed frame: it can't reach the app, its storage or the network. It only
 * gets what is passed on here: its own plugin's documents of this node and project.
 * `allow-forms`: else a browser doesn't even tell the page about a submit; its CSP (form-action) lets none be sent.
 */
function PluginFrame({ plugin, project, node, shown }: { plugin: PluginInfo; project: Project; node: DagNode | null; shown: boolean }) {
  const frame = useRef<HTMLIFrameElement>(null)
  /** Documents the page watches, with the version it knows. */
  const watched = useRef(new Map<string, { scope: Scope; key: string; version: number }>())
  const ready = useRef(false)
  const theme = useDark() ? 'dark' : 'light'

  const urlOf = (scope: Scope, what: 'data' | 'versions', key?: string) => {
    if (scope === 'node' && !node) throw new Error('No node is open.')
    const query = new URLSearchParams({ ...(scope === 'node' ? { node: node!.id } : {}), ...(key === undefined ? {} : { key }) })
    return `/projects/${project.id}/plugins/${plugin.id}/${what}?${query}`
  }
  // The page has no origin, so there is none to name; it only ever holds this plugin's page.
  const post = (message: object) => frame.current?.contentWindow?.postMessage({ harness: 1, ...message }, '*')

  const context = JSON.stringify({
    node: node && { id: node.id, title: node.title, status: node.status, parentIds: node.parentIds },
    project: { id: project.id, name: project.name },
    theme,
  })
  const sendContext = useEffectEvent(() => post({ event: 'context', context: JSON.parse(context) as unknown }))
  useEffect(() => {
    if (ready.current) sendContext()
  }, [context])

  const answer = async (request: Exclude<Request, { event: 'ready' }>): Promise<unknown> => {
    const { method, scope, key } = request
    if ((scope !== 'node' && scope !== 'project') || typeof key !== 'string') throw new Error('Not a document.')
    if (method === 'set') return api.put<SavedPluginDocument>(urlOf(scope, 'data', key), { value: request.value ?? null, version: request.version })
    const document = await api.get<PluginDocument>(urlOf(scope, 'data', key))
    if (method === 'watch') watched.current.set(`${scope}:${key}`, { scope, key, version: document.version })
    return document
  }

  const onMessage = useEffectEvent((event: MessageEvent) => {
    if (event.source !== frame.current?.contentWindow || (event.data as Request | null)?.harness !== 1) return
    const request = event.data as Request
    if ('event' in request) {
      ready.current = true
      watched.current.clear()
      sendContext()
      return
    }
    answer(request).then(
      (result) => post({ id: request.id, result }),
      (err: unknown) => post({ id: request.id, error: err instanceof Error ? err.message : String(err) }),
    )
  })
  useEffect(() => {
    const listener = (e: MessageEvent) => onMessage(e)
    window.addEventListener('message', listener)
    return () => window.removeEventListener('message', listener)
  }, [])

  const look = useEffectEvent(async () => {
    for (const scope of ['node', 'project'] as const) {
      const documents = [...watched.current.values()].filter((d) => d.scope === scope)
      if (documents.length === 0) continue
      const versions = await api.get<Record<string, number>>(urlOf(scope, 'versions'))
      for (const known of documents) {
        if ((versions[known.key] ?? 0) <= known.version) continue
        const document = await api.get<PluginDocument>(urlOf(scope, 'data', known.key))
        known.version = document.version
        post({ event: 'changed', scope, key: known.key, document })
      }
    }
  })
  useEffect(() => {
    if (!shown) return
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    const next = async () => {
      if (!document.hidden) await look().catch(() => {}) // e.g. the server restarts: asked again
      if (!stopped) timer = setTimeout(next, LOOK_MS)
    }
    void next()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [shown])

  return (
    <iframe
      ref={frame}
      title={plugin.name}
      src={`/api/plugins/${plugin.id}/page/`}
      sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"
      className="size-full border-0 bg-background"
    />
  )
}
