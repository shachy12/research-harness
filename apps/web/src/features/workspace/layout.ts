import type { DockviewApi } from 'dockview-react'

const KEY = 'harness.layout'
export const TABS = ['graph', 'knowledge'] as const

/** One group with both tabs, the graph in front. */
export function defaultLayout(api: DockviewApi): void {
  api.clear()
  api.addPanel({ id: 'graph', component: 'graph', title: 'Graph' })
  api.addPanel({ id: 'knowledge', component: 'knowledge', title: 'Knowledge', position: { referencePanel: 'graph' }, inactive: true })
}

/** The arrangement left last time (for every project). False: there is none that has both tabs. */
export function restoreLayout(api: DockviewApi): boolean {
  try {
    const saved = localStorage.getItem(KEY)
    if (!saved) return false
    api.fromJSON(JSON.parse(saved) as Parameters<DockviewApi['fromJSON']>[0])
    return api.panels.length === TABS.length && TABS.every((id) => api.getPanel(id))
  } catch {
    return false
  }
}

export function saveLayout(api: DockviewApi): void {
  // While it is taken apart or built up it doesn't have both.
  if (TABS.every((id) => api.getPanel(id))) localStorage.setItem(KEY, JSON.stringify(api.toJSON()))
}
