import { PuzzleIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Outlet, useParams } from 'react-router'
import { useServerHealth } from '@/api/health'
import { useProjects } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { PluginsDialog } from '@/features/plugins/PluginsDialog'
import { ProjectSidebar } from '@/features/projects/ProjectSidebar'
import { rememberProject } from '@/features/projects/lastProject'
import { UpdateNotice } from './UpdateNotice'

// App layout: [projects sidebar] + [the project's tabs: graph (or a chat) and knowledge base].
export function AppShell() {
  const health = useServerHealth()
  const status = health.isPending ? 'Connecting…' : health.data ? health.data.model : 'Server not reachable'
  const { projectId } = useParams()
  const project = useProjects().data?.find((p) => p.id === projectId)

  const [pluginsOpen, setPluginsOpen] = useState(false)

  // Reopen this project next time, and name the browser tab after it.
  useEffect(() => {
    if (projectId) rememberProject(projectId)
  }, [projectId])
  useEffect(() => {
    document.title = project ? `${project.name} · Harness` : 'Harness'
  }, [project])

  return (
    <div className="grid h-dvh grid-cols-[auto_minmax(0,1fr)]">
      <ProjectSidebar currentId={projectId} />
      <div className="flex min-h-0 flex-col">
        <header className="flex items-center gap-3 border-b px-4 py-2">
          <span className="grid size-7 place-items-center rounded-md bg-primary font-bold text-primary-foreground">
            ⑂
          </span>
          <span className="font-semibold">Harness</span>
          {project && <span className="truncate text-sm text-muted-foreground">/ {project.name}</span>}
          <div className="ml-auto flex min-w-0 items-center gap-2">
            <UpdateNotice />
            {project && (
              <Button variant="ghost" size="sm" onClick={() => setPluginsOpen(true)} title="Tabs and tools to add to this project">
                <PuzzleIcon /> Plugins
              </Button>
            )}
          </div>
          <span
            className={`shrink-0 truncate rounded-full border px-2.5 py-0.5 text-xs ${health.isError ? 'text-destructive' : 'text-muted-foreground'}`}
          >
            {status}
          </span>
        </header>
        {/* Clipped, not hidden (which can still be scrolled): a tab not shown yet waits below the window. */}
        <main className="min-h-0 flex-1 overflow-clip">
          <Outlet />
        </main>
      </div>
      {project && pluginsOpen && <PluginsDialog projectId={project.id} onClose={() => setPluginsOpen(false)} />}
    </div>
  )
}
