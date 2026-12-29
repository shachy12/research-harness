// @vitest-environment jsdom
import type { DockviewApi } from 'dockview-react'
import { beforeEach, expect, it } from 'vitest'
import { arrange, saveLayout, tabsOf } from './layout'

/** The part of dockview's API the arrangement uses: `side` stands for where the user put things. */
function fakeDock() {
  let state = { ids: [] as string[], side: 'none' }
  const api = {
    get panels() { return state.ids.map((id) => ({ id })) },
    getPanel: (id: string) => (state.ids.includes(id) ? { id } : undefined),
    addPanel: ({ id }: { id: string }) => state.ids.push(id),
    removePanel: ({ id }: { id: string }) => { state.ids = state.ids.filter((x) => x !== id) },
    clear: () => { state = { ids: [], side: 'none' } },
    toJSON: () => state,
    fromJSON: (json: typeof state) => { state = structuredClone(json) },
  }
  return { api: api as unknown as DockviewApi, drag: (side: string) => (state = { ...state, side }), get: () => state }
}

beforeEach(() => localStorage.clear())

it('adds and removes plugin tabs, and remembers the arrangement for each set of tabs', () => {
  const dock = fakeDock()
  const [plain, withMap] = [tabsOf([]), tabsOf(['mindmap'])]
  arrange(dock.api, plain)
  dock.drag('knowledge below')
  saveLayout(dock.api, plain)

  // Turned on: what was there stays as it is.
  arrange(dock.api, withMap)
  expect(dock.get()).toEqual({ ids: ['graph', 'knowledge', 'plugin:mindmap'], side: 'knowledge below' })
  saveLayout(dock.api, plain) // not the tabs on screen
  dock.drag('mindmap right')
  saveLayout(dock.api, withMap)

  const later = fakeDock()
  arrange(later.api, plain)
  expect(later.get()).toEqual({ ids: ['graph', 'knowledge'], side: 'knowledge below' })
  arrange(later.api, withMap)
  expect(later.get().side).toBe('mindmap right')
})
