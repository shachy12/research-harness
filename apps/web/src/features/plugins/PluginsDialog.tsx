import type { PluginInfo } from '@harness/shared'
import { FolderOpenIcon, PlusIcon, RefreshCwIcon, SparklesIcon, TriangleAlertIcon } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { useEnablePlugin, useGraph, useLinkPlugin, usePickFolder, usePlugins, useReloadPlugin, useUnlinkPlugin } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { placesOf } from '@/app/places'
import { CreatePlugin, Experimental } from './CreatePlugin'

const hint = 'text-xs text-muted-foreground'

/** Which plugins the project uses, and adding ones of the user's own. */
export function PluginsDialog({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const list = usePlugins(projectId)
  const project = useGraph(projectId).data
  const unlink = useUnlinkPlugin(projectId)
  const [adding, setAdding] = useState<'made' | 'folder' | null>(null)
  const talked = project?.nodes.some((n) => n.messageCount > 0) ?? false

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Plugins{project ? ` · ${project.project.name}` : ''}</DialogTitle>
          <DialogDescription>
            A plugin adds a tab to the project and tools the model can use with it.
            {talked && ' Turning one with tools on or off makes each node read its whole conversation again, once, with its next message.'}
          </DialogDescription>
        </DialogHeader>

        {list.isError && <p className="text-sm text-destructive">{list.error.message}</p>}
        <ul className="grid gap-2">
          {list.data?.plugins.map((p) => <PluginRow key={p.id} projectId={projectId} plugin={p} onClose={onClose} />)}
          {list.data?.broken.map((b) => (
            <li key={b.folder} className="rounded-lg border border-destructive/40 p-3 text-sm">
              <div className="flex items-start gap-2">
                <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-destructive" />
                <div className="min-w-0 flex-1">
                  <p className="font-mono text-xs break-all">{b.folder}</p>
                  <p className="text-destructive">{b.error}</p>
                </div>
                {b.linked && <Button variant="ghost" size="xs" onClick={() => unlink.mutate(b.folder)}>Remove</Button>}
              </div>
            </li>
          ))}
        </ul>
        {adding === 'made' && <CreatePlugin projectId={projectId} onCancel={() => setAdding(null)} onStarted={onClose} />}
        {adding === 'folder' && <AddPlugin projectId={projectId} folder={list.data?.folder ?? ''} onDone={() => setAdding(null)} />}
        {adding === null && (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => setAdding('made')}><SparklesIcon /> Create with Claude… <Experimental /></Button>
            <Button variant="outline" size="sm" onClick={() => setAdding('folder')}><PlusIcon /> Add plugin…</Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function PluginRow({ projectId, plugin: p, onClose }: { projectId: string; plugin: PluginInfo; onClose: () => void }) {
  const enable = useEnablePlugin(projectId)
  const reload = useReloadPlugin(projectId)
  const unlink = useUnlinkPlugin(projectId)
  return (
    <li className="grid gap-1.5 rounded-lg border p-3 text-sm">
      <div className="flex items-start gap-3">
        <span className="text-lg leading-none" aria-hidden="true">{p.icon}</span>
        <label className="min-w-0 flex-1 cursor-pointer" htmlFor={`plugin-${p.id}`}>
          <span className="font-medium">{p.name}</span>
          {p.source !== 'builtin' && <span className={`${hint} ml-2`}>{p.version}</span>}
          <span className={`${hint} block`}>{p.description}</span>
          {p.source !== 'builtin' && <span className={`${hint} block font-mono break-all`}>{p.folder}</span>}
        </label>
        <input
          id={`plugin-${p.id}`}
          type="checkbox"
          className="mt-0.5 size-4 accent-primary"
          checked={enable.isPending ? enable.variables.enabled : p.enabled}
          disabled={enable.isPending}
          onChange={(e) => enable.mutate({ id: p.id, enabled: e.target.checked })}
        />
      </div>
      {p.enabled && p.error && (
        <div className="rounded-md bg-destructive/10 p-2 text-xs">
          <p className="text-destructive">It isn't running: {p.error}</p>
          {p.log && <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all">{p.log}</pre>}
        </div>
      )}
      {(p.source !== 'builtin' || (p.enabled && p.error)) && (
        <div className="flex justify-end gap-1">
          {p.chat && (
            <Button variant="ghost" size="xs" nativeButton={false} render={<Link to={placesOf(p.chat.projectId, '').node(p.chat.nodeId)} onClick={onClose} />}>
              <SparklesIcon /> Change it with Claude
            </Button>
          )}
          {p.source === 'linked' && <Button variant="ghost" size="xs" onClick={() => unlink.mutate(p.folder)}>Remove</Button>}
          <Button
            variant="outline"
            size="xs"
            disabled={reload.isPending}
            title="Start it again with the files as they are now"
            onClick={() => reload.mutate(p.id, {
              onSuccess: ({ toolsChanged }) => toast(toolsChanged ? `${p.name} reloaded. Its tools changed, so nodes read their conversation again once.` : `${p.name} reloaded`),
            })}
          >
            <RefreshCwIcon /> Reload
          </Button>
        </div>
      )}
    </li>
  )
}

function AddPlugin({ projectId, folder, onDone }: { projectId: string; folder: string; onDone: () => void }) {
  const link = useLinkPlugin(projectId)
  const pick = usePickFolder("Choose the plugin's folder")
  const [path, setPath] = useState('')
  return (
    <form
      className="grid gap-2 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (path.trim()) link.mutate(path.trim(), { onSuccess: onDone })
      }}
    >
      <label htmlFor="plugin-folder" className="text-sm font-medium">The plugin's folder</label>
      <div className="flex gap-2">
        <Input id="plugin-folder" value={path} placeholder="Full path of a folder with a plugin.json" onChange={(e) => setPath(e.target.value)} />
        <Button type="button" variant="outline" disabled={pick.isPending} onClick={() => pick.mutate(path.trim() || undefined, { onSuccess: (r) => r.path && setPath(r.path) })}>
          <FolderOpenIcon /> Browse…
        </Button>
        <Button type="submit" disabled={!path.trim() || link.isPending}>Add</Button>
      </div>
      <p className={hint}>
        A plugin is a program that runs on this computer with your permissions: only add ones you trust. It stays where it is.
        Folders put into <span className="font-mono break-all">{folder}</span> are found on their own.
      </p>
    </form>
  )
}
