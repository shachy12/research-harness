import { type KnowledgePage, type SuggestionView, MAIN_PAGE, folderOfPath, linkedPath, nameOfPath } from '@harness/shared'

/** Where a suggested edit goes: the blocks it changes, and what they would say. */
export interface PlacedEdit {
  suggestion: SuggestionView
  /** The first and last block it touches, by index. */
  first: number
  last: number
  /** Those blocks' Markdown now, and with the suggestion accepted. */
  before: string
  after: string
}

/**
 * Find the blocks each suggested edit changes. `blocks` are the offsets of the page's top-level
 * blocks (null: unknown). Edits whose text isn't in the page exactly once have no place and are left out.
 */
export function placeEdits(content: string, blocks: readonly ({ from: number; to: number } | null)[], suggestions: SuggestionView[]): PlacedEdit[] {
  return suggestions.flatMap((suggestion) => {
    const old = suggestion.oldText
    const at = old ? content.indexOf(old) : -1
    if (!old || at === -1 || content.indexOf(old, at + 1) !== -1) return []
    const stop = at + old.length
    const touched = blocks.flatMap((b, i) => (b && b.from < stop && b.to > at ? [i] : []))
    if (touched.length === 0) return []
    const first = touched[0]
    const last = touched.at(-1)!
    const start = Math.min(at, blocks[first]!.from)
    const end = Math.max(stop, blocks[last]!.to)
    return [{
      suggestion, first, last,
      before: content.slice(start, end),
      after: content.slice(start, at) + suggestion.newText + content.slice(stop, end),
    }]
  })
}

/** A row of the page tree: a page, or (`folder`) a folder. */
export interface TreeRow {
  path: string
  title: string
  depth: number
  folder: boolean
}

/** The tree, row by row: the main page, then in each folder its folders and its pages. `closed` folders hide what is in them. */
export function treeRows(pages: KnowledgePage[], folders: string[], closed: ReadonlySet<string> = new Set()): TreeRow[] {
  const rows: TreeRow[] = []
  const walk = (dir: string, depth: number) => {
    for (const path of folders.filter((f) => folderOfPath(f) === dir).sort((a, b) => a.localeCompare(b))) {
      rows.push({ path, title: nameOfPath(path), depth, folder: true })
      if (!closed.has(path)) walk(path, depth + 1)
    }
    const here = pages.filter((p) => folderOfPath(p.path) === dir && p.path !== MAIN_PAGE)
    for (const { path, title } of here.sort((a, b) => a.title.localeCompare(b.title))) rows.push({ path, title, depth, folder: false })
  }
  const main = pages.find((p) => p.path === MAIN_PAGE)
  if (main) rows.push({ ...main, depth: 0, folder: false })
  walk('', 0)
  return rows
}

/** Where the page at `path` is after something moved `from` → `to` (a folder's `from` ends in `/`). */
export function followMove(path: string, from: string, to: string): string {
  if (path === from) return to
  return from.endsWith('/') && path.startsWith(from) ? `${to}/${path.slice(from.length)}` : path
}

/**
 * Where a link in a page leads inside the app: another page (relative path to its `.md` file), a
 * node's chat (`node:<id>`) or a file of its copy (`node:<id>/src/main.py`). Null: not one of these.
 */
export function pageLink(href: string, from: string): { page: string } | { node: string; file: string | null } | null {
  const node = /^node:([0-9a-f-]+)(?:\/(.+))?$/.exec(href)
  if (node) return { node: node[1], file: node[2] ? decode(node[2]) : null }
  const path = linkedPath(href, from)
  return path?.endsWith('.md') ? { page: path } : null
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}
