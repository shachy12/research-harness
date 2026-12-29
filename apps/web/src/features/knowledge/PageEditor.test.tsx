// @vitest-environment jsdom
import type { KnowledgePageContent, SuggestionView } from '@harness/shared'
import { EditorView } from '@milkdown/kit/prose/view'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { stubEditorDom } from '@/test/editorDom'
import { PageEditor } from './PageEditor'

// Odd but valid Markdown: an edit must not tidy up the rest of the page.
const PAGE = '# Keys\n\n* odd  list\n* two\n\nWe use 128 bits, see [a](node:12ab/src/x.py).\n\n|A|B|\n|-|-|\n|1|$x^2$|\n\nLast __line__\n'

const suggestion = (id: string, oldText: string, newText: string): SuggestionView => ({
  id, projectId: 'p', nodeId: 'n', nodeTitle: 'A node', kind: 'edit', page: 'keys.md', title: null, oldText, newText,
  reason: 'Measured.', status: 'pending', untrusted: false, outdated: false, createdAt: '',
})

const OTHER = { path: 'attacks/isd (new).md', title: 'ISD' }

let disk: string
let puts: { content: string; base: string }[]
let accepted: unknown[]
let n = 0

beforeAll(stubEditorDom)
beforeEach(() => {
  disk = PAGE
  puts = []
  accepted = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body as string)
      puts.push(body)
      if (body.base !== disk) return new Response(JSON.stringify({ error: 'changed' }), { status: 409 })
      disk = body.content
    }
    if (url.endsWith('/accept')) accepted.push(JSON.parse(init!.body as string))
    return new Response(JSON.stringify(url.includes('/page') ? { path: 'keys.md', title: 'Keys', content: disk } : {}), { status: 200 })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function open(suggestions: SuggestionView[] = [], content = PAGE) {
  const project = `p${n++}` // unsaved text is kept per page
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const ui = (page: KnowledgePageContent, list = suggestions) => (
    <QueryClientProvider client={client}>
      <MemoryRouter><PageEditor projectId={project} page={page} pages={[page, OTHER]} suggestions={list} links={() => null} /></MemoryRouter>
    </QueryClientProvider>
  )
  const page = { path: 'keys.md', title: 'Keys', content }
  const view = render(ui(page))
  return { ...view, show: (next: string, list?: SuggestionView[]) => view.rerender(ui({ ...page, content: next }, list)) }
}

/** Change text the way a browser does while typing: in the page; the editor notices. */
async function type(container: HTMLElement, from: string, to: string) {
  await waitFor(() => expect(container.querySelector('.ProseMirror')?.textContent).toContain(from))
  const walker = document.createTreeWalker(container.querySelector('.ProseMirror')!, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (node.data.includes(from)) {
      node.data = node.data.replace(from, to)
      return
    }
  }
  throw new Error(`no text "${from}"`)
}

it('saves what is typed, leaving the rest of the page as it was written', async () => {
  const { container } = open()
  await type(container, 'Last', 'Very last')
  await waitFor(() => expect(puts).toHaveLength(1), { timeout: 3000 })
  expect(puts[0]).toMatchObject({ content: PAGE.replace('Last', 'Very last'), base: PAGE })
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saved'))
})

it('leaves the text with Esc, and only the text', async () => {
  const { container } = open()
  await waitFor(() => expect(container.querySelector('.ProseMirror')?.textContent).toContain('Last'))
  const outside = vi.fn()
  window.addEventListener('keydown', outside)
  const text = container.querySelector<HTMLElement>('.ProseMirror')!
  text.focus()
  expect(document.activeElement).toBe(text)
  fireEvent.keyDown(text, { key: 'Escape' })
  expect(document.activeElement).toBe(document.body)
  expect(outside).not.toHaveBeenCalled()
  window.removeEventListener('keydown', outside)
})

it('saves nothing when the page is only looked at', async () => {
  const { container, unmount } = open()
  await waitFor(() => expect(container.querySelector('.ProseMirror')?.textContent).toContain('Last'))
  await new Promise((r) => setTimeout(r, 1200))
  unmount()
  expect(puts).toEqual([])
})

it('saves when the page is left before the pause', async () => {
  const { container, unmount } = open()
  await type(container, 'two', 'three')
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saving…'))
  unmount()
  await waitFor(() => expect(disk).toBe(PAGE.replace('two', 'three')))
})

it('shows a suggestion in the text with a card below its block, and one whose text is gone above the page', async () => {
  const { container } = open([suggestion('s1', '128 bits', '256 bits'), suggestion('s2', 'not there', 'x')])
  await waitFor(() => expect(container.querySelector('.ProseMirror .suggestion-holder section')).not.toBeNull())
  const holder = container.querySelector('.ProseMirror .suggestion-holder')!
  expect(holder.previousElementSibling?.textContent).toBe('We use 128256 bits, see a.')
  const block = holder.previousElementSibling!
  expect(block.querySelector('del')?.textContent).toBe('128')
  expect(block.querySelector('ins')?.textContent).toBe('256')
  expect(container.querySelectorAll('.suggestion-holder')).toHaveLength(1)
  expect(screen.getAllByRole('region', { name: 'Suggested edit' })).toHaveLength(2)
  // Typing into the card is not typing into the page.
  fireEvent.click(holder.querySelectorAll('button')[1])
  const words = await screen.findByLabelText('Suggested text', {}, { timeout: 4000 })
  await waitFor(() => expect(words.textContent).toContain('We use 256 bits'))
  await type(holder as HTMLElement, '256', '192')
  await new Promise((r) => setTimeout(r, 1200))
  expect(puts).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: 'Accept my version' }))
  await waitFor(() => expect(accepted).toHaveLength(1))
  expect(accepted[0]).toEqual({
    oldText: 'We use 128 bits, see [a](node:12ab/src/x.py).',
    newText: 'We use 192 bits, see [a](node:12ab/src/x.py).',
  })
})

it('keeps a suggestion in the text when the one next to it is accepted and the list loads before the page', async () => {
  const [heading, words] = [suggestion('s1', '## More', 'New.\n\n## More'), suggestion('s2', 'gamma delta', 'gamma epsilon')]
  disk = '# Keys\n\nSome gamma delta.\n\n## More\n\nEnd.\n'
  const { container, show } = open([heading, words], disk)
  const cards = () => container.querySelectorAll('.ProseMirror .suggestion-holder section')
  await waitFor(() => expect(cards()).toHaveLength(2))
  const left = [words]
  show(disk, left)
  await waitFor(() => expect(cards()).toHaveLength(1))
  disk = disk.replace('## More', 'New.\n\n## More')
  show(disk, left)
  await waitFor(() => expect(container.querySelector('.ProseMirror')?.textContent).toContain('New.'))
  await waitFor(() => expect(cards()).toHaveLength(1))
  expect(container.querySelector('.ProseMirror ins')?.textContent).toBe('epsilon')
})

it('draws suggested rows, items and blocks where they would go, leaving the page as it is', async () => {
  const { container } = open([
    suggestion('row', '|1|$x^2$|', '|1|$y^2$|\n|2|new|'),
    suggestion('item', '* two', '* two\n* **three**'),
    suggestion('block', 'Last __line__', '## More\n\nSee [ISD](attacks/isd.md).'),
  ])
  await waitFor(() => expect(container.querySelectorAll('.suggestion-holder')).toHaveLength(3))
  const page = container.querySelector('.ProseMirror')!
  expect([...page.querySelectorAll('tr.suggested-added td')].map((c) => c.textContent)).toEqual(['2', 'new'])
  expect(page.querySelector('td ins .katex')?.textContent).toContain('y')
  expect(page.querySelector('td del .katex, td .suggested-removed .katex')?.textContent ?? page.querySelector('td .suggested-removed')?.textContent).toContain('x')
  expect(page.querySelector('ul .suggested-added strong')?.textContent).toBe('three')
  expect(page.querySelector('.suggested-added h2')?.textContent).toBe('More')
  expect(page.querySelector('p.suggested-removed')?.textContent).toBe('Last line')
  expect(page.querySelector('.suggested-added a')?.getAttribute('href')).toBe('attacks/isd.md')
  await new Promise((r) => setTimeout(r, 1000))
  expect(puts).toEqual([])
})

it('shows a change made elsewhere, unless there are unsaved edits: then it asks', async () => {
  const { container, show } = open()
  await waitFor(() => expect(container.querySelector('.ProseMirror')?.textContent).toContain('Last'))
  disk = PAGE.replace('128', '256')
  show(disk)
  await waitFor(() => expect(container.querySelector('.ProseMirror')?.textContent).toContain('256 bits'))

  await type(container, 'two', 'mine')
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saving…'))
  disk = PAGE.replace('128', '512')
  show(disk)
  fireEvent.click(await screen.findByRole('button', { name: 'Use the other version' }))
  await waitFor(() => expect(container.querySelector('.ProseMirror')?.textContent).toContain('512 bits'))
  expect(container.querySelector('.ProseMirror')?.textContent).not.toContain('mine')
  expect(disk).toBe(PAGE.replace('128', '512'))
})

it('links to another page chosen from the / menu or by typing [[', async () => {
  const updates = vi.spyOn(EditorView.prototype, 'updateState')
  disk = '# Keys\n\nSee \n'
  const { container } = open([], disk)
  await type(container, 'See', 'See [')
  await new Promise((r) => setTimeout(r, 50)) // the editor notices the change
  // The second [ goes through the editor's text input handling, as a typed character does.
  const view = updates.mock.contexts.at(-1) as EditorView
  const end = view.state.doc.content.size - 1
  view.someProp('handleTextInput', (f) => f(view, end, end, '[', () => view.state.tr))
  fireEvent.click(await screen.findByRole('button', { name: /^ISD/ }))
  await waitFor(() => expect(disk).toContain('[ISD](attacks/isd%20%28new%29.md)'), { timeout: 4000 })
  expect(disk).not.toContain('[[')
})
