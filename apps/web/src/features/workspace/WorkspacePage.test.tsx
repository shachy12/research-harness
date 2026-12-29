// @vitest-environment jsdom
import type { PluginInfo, PluginsResponse } from '@harness/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, render, screen } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { keys } from '@/api/queries'
import { WorkspacePage } from './WorkspacePage'

vi.mock('@/features/graph/GraphPage', () => ({ GraphPage: () => null }))
vi.mock('@/features/chat/ChatPage', () => ({ ChatPane: () => null }))
vi.mock('@/features/knowledge/KnowledgeView', () => ({ KnowledgeView: () => null }))
vi.mock('@/features/plugins/PluginPane', () => ({ PluginPane: () => null }))

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const pluginsOf = (...names: string[]): PluginsResponse => ({
  plugins: names.map((name): PluginInfo => ({
    id: name.toLowerCase(), name, description: '', version: '1', icon: '*', scope: 'project', page: 'p.html',
    enabled: true, source: 'installed', folder: name, state: 'stopped', error: null, log: '', revision: 0, chat: null,
  })),
  broken: [],
  folder: '',
})

it('shows each project its own tabs when switching between projects with different plugins', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(keys.plugins('a'), pluginsOf())
  client.setQueryData(keys.plugins('b'), pluginsOf('Papers'))
  const router = createMemoryRouter([{ path: '/projects/:projectId', element: <WorkspacePage /> }], { initialEntries: ['/projects/a'] })
  render(<QueryClientProvider client={client}><RouterProvider router={router} /></QueryClientProvider>)
  expect(screen.queryByText('Papers')).toBeNull()
  await act(() => router.navigate('/projects/b#plugin:papers'))
  expect(screen.getByText('Papers')).toBeTruthy()
  await act(() => router.navigate('/projects/a'))
  expect(screen.queryByText('Papers')).toBeNull()
  expect(screen.getByText('Knowledge')).toBeTruthy()
})
