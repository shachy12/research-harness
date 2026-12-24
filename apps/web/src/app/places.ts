import { createContext, useContext, useMemo } from 'react'

/**
 * The addresses of a project's graph, chats and pages. They are shown in two tabs of one page; what
 * each tab shows is in the query (`?node=…&page=…`), and the hash is the tab an address is for, which
 * comes to the front.
 */
export interface Places {
  /** The tab these are for is on screen, not behind the other one. */
  shown: boolean
  /** The node whose chat is shown instead of the graph. */
  openNode: string | null
  /** The graph, in place of the chat. */
  graph: string
  /** A node's chat, or a file of its copy. */
  node: (id: string, file?: string | null) => string
  /** A knowledge base page ('' = the one shown by default). */
  page: (path: string) => string
}

export const PlacesContext = createContext<Places | null>(null)

export function usePlaces(projectId: string): Places {
  const here = useContext(PlacesContext)
  return useMemo(() => here ?? placesOf(projectId, ''), [here, projectId])
}

/** `query`: what is shown now; an address changes only what its tab shows. */
export function placesOf(projectId: string, query: string): Places {
  const address = (tab: 'graph' | 'knowledge', change: Record<string, string | null>) => {
    const params = new URLSearchParams(query)
    for (const [key, value] of Object.entries(change)) {
      if (value) params.set(key, value)
      else params.delete(key)
    }
    const text = params.toString()
    return `/projects/${projectId}${text ? `?${text}` : ''}#${tab}`
  }
  return {
    shown: true,
    openNode: new URLSearchParams(query).get('node'),
    graph: address('graph', { node: null, view: null, file: null }),
    node: (id, file) => address('graph', { node: id, view: file ? 'files' : null, file: file ?? null }),
    page: (path) => address('knowledge', { page: path }),
  }
}
