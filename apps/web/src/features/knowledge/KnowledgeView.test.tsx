// @vitest-environment jsdom
import type { KnowledgeBase, SuggestionView } from '@harness/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, useSearchParams } from 'react-router'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { stubEditorDom } from '@/test/editorDom'
import { KnowledgeView } from './KnowledgeView'

const suggestion: SuggestionView = {
  id: 's1', projectId: 'p', nodeId: 'n', nodeTitle: 'A node', kind: 'page', page: null, title: 'Reaction attacks', oldText: null,
  newText: 'Suggested text.', reason: 'New topic.', status: 'pending', untrusted: false, outdated: false, createdAt: '',
}
const main = { path: 'main.md', title: 'My project' }
let base: KnowledgeBase
let posts: { url: string; body: unknown }[]

beforeAll(stubEditorDom)
beforeEach(() => {
  base = { folder: '/kb', pages: [main], folders: [], suggestions: [suggestion] }
  posts = []
  const page = { path: 'reaction-attacks.md', title: 'Reaction attacks', content: '# Reaction attacks\n\nAccepted text.\n' }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push({ url, body: JSON.parse(init.body as string) })
    if (url.endsWith('/accept')) base = { ...base, pages: [main, page], suggestions: [] }
    if (init?.method === 'DELETE') base = { ...base, pages: [main] }
    if (url.endsWith('/move')) {
      base = { ...base, pages: [main, { ...page, path: 'attacks/reaction-attacks.md' }] }
      return new Response(JSON.stringify({ path: 'attacks/reaction-attacks.md' }), { status: 200 })
    }
    const shown = url.includes('main.md') ? { ...main, content: '# My project\n\nOverview text.\n' } : page
    return new Response(JSON.stringify(url.endsWith('/knowledge') ? base : shown), { status: 200 })
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function Screen() {
  const [params] = useSearchParams()
  return <KnowledgeView projectId="p" selected={params.get('page')} urlOf={(page) => `/projects/p?page=${encodeURIComponent(page)}`} />
}

const show = (search = '') =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[`/projects/p${search}`]}>
        <Screen />
      </MemoryRouter>
    </QueryClientProvider>,
  )

it('shows the new page after its suggestion is accepted, and the main page after it is deleted', async () => {
  show('?page=suggested%3As1')
  await screen.findByText('Suggested text.')
  fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
  await screen.findByText('Accepted text.', {}, { timeout: 5000 }) // the editor loads first

  fireEvent.click(screen.getByRole('button', { name: 'Delete page' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Delete' }))
  await screen.findByText('Overview text.', {}, { timeout: 5000 })
  expect(screen.queryByRole('button', { name: 'Delete page' })).toBeNull() // the main page stays
})

it('moves a page dropped on a folder and goes on showing it', async () => {
  base = { ...base, pages: [main, { path: 'reaction-attacks.md', title: 'Reaction attacks' }], folders: ['attacks'], suggestions: [] }
  show('?page=reaction-attacks.md')
  await screen.findByText('Accepted text.', {}, { timeout: 5000 })
  const row = (name: string) => screen.getByTitle(name).closest('li')!
  const data = new Map<string, string>()
  const dataTransfer = { setData: (k: string, v: string) => data.set(k, v), get types() { return [...data.keys()] } }
  fireEvent.dragStart(row('reaction-attacks.md'), { dataTransfer })
  fireEvent.dragOver(row('attacks'), { dataTransfer })
  fireEvent.drop(row('attacks'), { dataTransfer })
  await waitFor(() => expect(row('attacks/reaction-attacks.md').querySelector('[aria-current="page"]')).toBeTruthy())
  expect(posts).toEqual([{ url: expect.stringMatching(/\/move$/), body: { from: 'reaction-attacks.md', folder: 'attacks' } }])
})

it('accepts all suggested moves, in the order they were suggested', async () => {
  const move = (id: string, page: string, newText: string): SuggestionView => ({ ...suggestion, id, kind: 'move', page, title: null, newText })
  base = { ...base, suggestions: [move('m1', 'a.md', 'x/a.md'), move('m2', 'b.md', 'x/b.md'), { ...move('m3', 'c.md', 'x/c.md'), outdated: true }] }
  show()
  fireEvent.click(await screen.findByRole('button', { name: 'Accept all' }))
  await waitFor(() => expect(posts.map((p) => p.url.split('/').at(-2))).toEqual(['m1', 'm2']))
})
