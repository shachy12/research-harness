import { createBrowserRouter } from 'react-router'
import { AppShell } from '@/app/AppShell'
import { OpenLastProject } from '@/features/projects/OpenLastProject'
import { WorkspacePage } from '@/features/workspace/WorkspacePage'
import { OldAddress } from './OldAddress'

// What is open is in the URL, so the browser's back button and deep links work (in Electron too).
export const router = createBrowserRouter([
  {
    element: <AppShell />,
    children: [
      { index: true, element: <OpenLastProject /> },
      { path: 'projects/:projectId', element: <WorkspacePage /> },
      // Addresses from before the graph, chats and knowledge base were tabs of one page.
      { path: 'projects/:projectId/nodes/:nodeId', element: <OldAddress /> },
      { path: 'projects/:projectId/knowledge', element: <OldAddress tab="knowledge" /> },
    ],
  },
])
