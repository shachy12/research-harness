import type { DockviewApi } from 'dockview-react'

const KEY = 'harness.layout'
const BUILT_IN = ['graph', 'knowledge']
const PLUGIN = 'plugin:'

/** The project's tabs: the graph, the knowledge base, and one per plugin. */
export const tabsOf = (pluginIds: string[]) => [...BUILT_IN, ...pluginIds.map((id) => PLUGIN + id)]

/** The plugin a tab is of, or null. */
export const pluginOfTab = (tab: string) => (tab.startsWith(PLUGIN) ? tab.slice(PLUGIN.length) : null)

/** Projects with the same tabs share their arrangement. */
const keyOf = (tabs: string[]) => [KEY, ...tabs.slice(BUILT_IN.length).sort()].join(' ')

const same = (api: DockviewApi, tabs: string[]) => api.panels.length === tabs.length && tabs.every((id) => api.getPanel(id))

/** Arrange these tabs as they were left last time; the first time, plugins' tabs join the graph's group. */
export function arrange(api: DockviewApi, tabs: string[]): void {
  if (same(api, tabs)) return
  if (restore(api, tabs, keyOf(tabs))) return
  // Keep what is on screen (or was, without any plugins), and add and remove only the plugins' tabs.
  if (!BUILT_IN.every((id) => api.getPanel(id)) && !restore(api, BUILT_IN, KEY)) {
    api.clear()
    api.addPanel({ id: 'graph', component: 'graph', title: 'Graph' })
    api.addPanel({ id: 'knowledge', component: 'knowledge', title: 'Knowledge', position: { referencePanel: 'graph' }, inactive: true })
  }
  for (const panel of [...api.panels]) if (!tabs.includes(panel.id)) api.removePanel(panel)
  for (const id of tabs) {
    if (!api.getPanel(id)) api.addPanel({ id, component: 'plugin', title: pluginOfTab(id) ?? id, position: { referencePanel: 'graph' }, inactive: true })
  }
}

function restore(api: DockviewApi, tabs: string[], key: string): boolean {
  try {
    const saved = localStorage.getItem(key)
    if (!saved) return false
    api.fromJSON(JSON.parse(saved) as Parameters<DockviewApi['fromJSON']>[0])
    return same(api, tabs)
  } catch {
    return false
  }
}

export function saveLayout(api: DockviewApi, tabs: string[]): void {
  // While it is taken apart or built up it doesn't have them all.
  if (same(api, tabs)) localStorage.setItem(keyOf(tabs), JSON.stringify(api.toJSON()))
}
