import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { Link } from 'react-router'
import { useEnablePlugin, useGraph, usePlugins, useProjects } from '@/api/queries'
import { Button } from '@/components/ui/button'

/** Under a chat where Claude makes a plugin: turn it on in the project it is for. Nothing in other chats. */
export function PluginBuildBar({ projectId, working }: { projectId: string; working: boolean }) {
  const target = useGraph(projectId).data?.project.pluginFor ?? null
  return target === null ? null : <Bar projectId={projectId} targetId={target} working={working} />
}

function Bar({ projectId, targetId, working }: { projectId: string; targetId: string; working: boolean }) {
  const queryClient = useQueryClient()
  const target = useProjects().data?.find((p) => p.id === targetId)
  // A project that was deleted has no list; then the plugin is turned on elsewhere, with the Plugins button.
  const list = usePlugins(target ? targetId : projectId)
  const enable = useEnablePlugin(targetId)
  const plugin = list.data?.plugins.find((p) => p.chat?.projectId === projectId)

  // The reply that just ended may have written or reloaded it.
  useEffect(() => {
    if (!working) void queryClient.invalidateQueries({ queryKey: ['plugins'] })
  }, [queryClient, working])

  if (!plugin) return null
  const box = 'flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg border px-3 py-2 text-sm'
  const name = <span className="font-medium"><span aria-hidden="true">{plugin.icon}</span> {plugin.name}</span>
  if (!target) return <div className={box}>{name}<span className="text-muted-foreground">Turn it on in a project with its Plugins button.</span></div>
  if (plugin.enabled) {
    return (
      <div className={box}>
        {name}
        {plugin.error
          ? <span className="min-w-0 flex-1 text-destructive">It is on in “{target.name}” but isn't running: {plugin.error}</span>
          : <span className="min-w-0 flex-1 text-muted-foreground">On in “{target.name}”</span>}
        <Button variant="outline" size="sm" nativeButton={false} render={<Link to={`/projects/${targetId}#plugin:${plugin.id}`} />}>Open it</Button>
      </div>
    )
  }
  return (
    <div className={box}>
      {name}
      <span className="min-w-0 flex-1 text-muted-foreground">
        {working ? 'Claude is still working on it.'
          : plugin.server ? 'With its tools, each node there reads its whole conversation again, once.'
          : 'Not turned on yet.'}
      </span>
      <Button size="sm" disabled={working || enable.isPending} onClick={() => enable.mutate({ id: plugin.id, enabled: true })}>
        {enable.isPending ? 'Turning on…' : `Turn on in “${target.name}”`}
      </Button>
    </div>
  )
}
