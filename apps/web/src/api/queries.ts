import type {
  CreatePluginBody,
  CreateProjectBody,
  DagNode,
  FileContent,
  FolderGit,
  ForkBody,
  GitBranches,
  GraphResponse,
  KnowledgeBase,
  KnowledgePageContent,
  MergeBody,
  MergePreview,
  ModelSettingsBody,
  ModelsResponse,
  NewRootBody,
  NodeChanges,
  NodeDetail,
  NodeFiles,
  PluginChat,
  PluginsResponse,
  Project,
  ProjectSummary,
  SandboxBuild,
  SandboxSettings,
  SandboxStatus,
} from '@harness/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { saveOpenPages } from '@/features/knowledge/pageSaver'
import { api } from './client'

// Query keys: what each piece of cached server data is called.
export const keys = {
  projects: ['projects'] as const,
  graph: (projectId: string) => ['graph', projectId] as const,
  node: (nodeId: string) => ['node', nodeId] as const,
  models: ['models'] as const,
  changes: (nodeId: string) => ['changes', nodeId] as const,
  files: (nodeId: string) => ['files', nodeId] as const,
  branches: (projectId: string) => ['branches', projectId] as const,
  knowledge: (projectId: string) => ['knowledge', projectId] as const,
  plugins: (projectId: string) => ['plugins', projectId] as const,
  sandbox: ['sandbox'] as const,
  sandboxBuild: (projectId: string) => ['sandbox-build', projectId] as const,
}

/**
 * Can sandboxes run on this machine (Docker running, a Claude login token)? Asked again every
 * 30 seconds, and every 5 while Docker isn't ready (the user may be starting it).
 */
export function useSandboxStatus() {
  return useQuery({
    queryKey: keys.sandbox,
    queryFn: ({ signal }) => api.get<SandboxStatus>('/sandbox', signal),
    staleTime: 10_000,
    refetchInterval: (query) => (query.state.data?.docker.state === 'ready' ? 30_000 : 5_000),
  })
}

/** Turn secure mode on or off for a node's next replies. */
export function useSetSandboxed() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: ({ nodeId, sandboxed }: { nodeId: string; sandboxed: boolean }) =>
      api.put<DagNode>(`/nodes/${nodeId}/sandbox`, { sandboxed }),
    onSuccess: refresh,
  })
}

/** Save or remove the Claude login token sandboxes use. */
export function useSetSandboxToken() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (token: string | null) => api.put<{ ok: true }>('/sandbox/token', { token }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.sandbox }),
  })
}

/** Leave these certificates of this machine out of the sandbox image (all others go in). */
export function useSetSandboxCertificates() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (excluded: string[]) => api.put<{ ok: true }>('/sandbox/certificates', { excluded }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.sandbox }),
  })
}

/** Save a project's sandbox settings. */
export function useSetProjectSandbox(projectId: string) {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: (settings: SandboxSettings) => api.put<Project>(`/projects/${projectId}/sandbox`, settings),
    onSuccess: refresh,
  })
}

/** The project's sandbox image build (polled while it runs). */
export function useSandboxBuild(projectId: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.sandboxBuild(projectId),
    queryFn: ({ signal }) => api.get<SandboxBuild>(`/projects/${projectId}/sandbox/build`, signal),
    enabled,
    refetchInterval: (query) => (query.state.data?.state === 'building' ? 1500 : false),
  })
}

/** Start building the project's sandbox image now. */
export function useBuildSandbox(projectId: string) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => api.post<SandboxBuild>(`/projects/${projectId}/sandbox/build`),
    onSuccess: (data) => qc.setQueryData(keys.sandboxBuild(projectId), data),
  })
}

/**
 * The models the pickers offer. Reloaded now and then: on Claude Code the account's default model
 * can change (e.g. Opus to Sonnet after heavy use), and the labels show the current default.
 */
export function useModels() {
  return useQuery({
    queryKey: keys.models,
    queryFn: ({ signal }) => api.get<ModelsResponse>('/models', signal),
    staleTime: 60_000,
  })
}

/** Change the model and effort a node's next replies use. */
export function useSetNodeModel() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: ({ nodeId, ...body }: { nodeId: string } & ModelSettingsBody) =>
      api.put<DagNode>(`/nodes/${nodeId}/model`, body),
    onSuccess: refresh,
  })
}

export function useProjects() {
  return useQuery({
    queryKey: keys.projects,
    queryFn: ({ signal }) => api.get<ProjectSummary[]>('/projects', signal),
    // Keep the sidebar's "working" dots current while any project is working.
    refetchInterval: (query) => (query.state.data?.some((p) => p.running) ? 3000 : false),
  })
}

export function useCreateProject() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: (body: CreateProjectBody) => api.post<Project>('/projects', body),
    onSuccess: refresh,
  })
}

/** Move a project to the sidebar's Archives group, or back. */
export function useArchiveProject() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: ({ projectId, archived }: { projectId: string; archived: boolean }) =>
      api.patch<Project>(`/projects/${projectId}`, { archived }),
    onSuccess: refresh,
  })
}

/** Delete a project (the server backs up the database first). */
export function useDeleteProject() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: (projectId: string) => api.del<{ ok: true }>(`/projects/${projectId}`),
    onSuccess: refresh,
  })
}

export function useRenameProject() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: ({ projectId, name }: { projectId: string; name: string }) =>
      api.patch<Project>(`/projects/${projectId}`, { name }),
    onSuccess: refresh,
  })
}

/** Open the operating system's folder dialog (on this machine, via the server); null if cancelled. */
export function usePickFolder(title = 'Choose the working folder') {
  return useMutation({
    mutationFn: (startIn?: string) =>
      api.post<{ path: string | null }>('/system/pick-folder', { title, startIn }),
  })
}

export function useGraph(projectId: string) {
  return useQuery({
    queryKey: keys.graph(projectId),
    queryFn: ({ signal }) => api.get<GraphResponse>(`/projects/${projectId}/graph`, signal),
    // Always reload when the graph opens (a reply may have started meanwhile), and while any node
    // is working, keep refreshing so the cards' "Working…" / "Your turn" stay current.
    staleTime: 0,
    // Also while a model-written title is on its way, so it shows up without a reload, and while a
    // merge is writing its results.
    refetchInterval: (query) =>
      (query.state.data?.nodes.some((n) => n.running || n.titlePending || n.merge?.running || n.compacting?.running) ? 1500 : false),
  })
}

export function useNodeDetail(nodeId: string, enabled = true) {
  return useQuery({
    queryKey: keys.node(nodeId),
    queryFn: ({ signal }) => api.get<NodeDetail>(`/nodes/${nodeId}`, signal),
    enabled,
    // Opening a chat always loads it fresh, even if it was fetched moments ago (the default
    // staleTime would skip that): the opening scroll position depends on what has been read.
    refetchOnMount: 'always',
    // A merge writing its results starts its reply when they're done: keep checking so the chat sees it.
    refetchInterval: (query) => {
      const d = query.state.data
      if (d?.titlePending || d?.merge?.running || d?.compacting?.running) return 1500
      // A node working in the project folder: notice when another one starts or stops working there.
      return d?.node.direct && !d.running ? 3000 : false
    },
  })
}

/** After any change, refetch the graph and every node detail (cheap at this size, and always correct). */
export function useRefreshAll() {
  const queryClient = useQueryClient()
  return () => Promise.all([
    queryClient.invalidateQueries({ queryKey: keys.projects }),
    queryClient.invalidateQueries({ queryKey: ['graph'] }),
    queryClient.invalidateQueries({ queryKey: ['node'] }),
    queryClient.invalidateQueries({ queryKey: ['changes'] }),
    queryClient.invalidateQueries({ queryKey: ['files'] }),
    queryClient.invalidateQueries({ queryKey: ['knowledge'] }),
  ])
}

/** The plugins there are, and which ones the project uses. */
export function usePlugins(projectId: string) {
  return useQuery({
    queryKey: keys.plugins(projectId),
    queryFn: ({ signal }) => api.get<PluginsResponse>(`/projects/${projectId}/plugins`, signal),
  })
}

/** Something about plugins changed: the lists of every project may differ now. */
function usePluginMutation<T, R>(projectId: string, mutationFn: (value: T) => Promise<R>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn,
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['plugins'], predicate: (q) => q.queryKey[1] !== projectId })
      return queryClient.invalidateQueries({ queryKey: keys.plugins(projectId) })
    },
    onError: (err) => toast.error(err.message),
  })
}

export const useEnablePlugin = (projectId: string) =>
  usePluginMutation(projectId, ({ id, enabled }: { id: string; enabled: boolean }) => api.put(`/projects/${projectId}/plugins/${id}`, { enabled }))
export const useReloadPlugin = (projectId: string) =>
  usePluginMutation(projectId, (id: string) => api.post<{ toolsChanged: boolean }>(`/plugins/${id}/reload`))
export const useLinkPlugin = (projectId: string) =>
  usePluginMutation(projectId, (folder: string) => api.post<{ id: string }>('/plugins/link', { folder }))
/** Start a chat in which Claude makes a plugin; it is answering already when this returns. */
export function useCreatePlugin(projectId: string) {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: (body: CreatePluginBody) => api.post<PluginChat>(`/projects/${projectId}/plugins`, body),
    onSuccess: refresh,
  })
}
export const useUnlinkPlugin = (projectId: string) =>
  usePluginMutation(projectId, (folder: string) => api.post('/plugins/unlink', { folder }))

/** How often the knowledge base reloads on screen: replies suggest changes, and its files can be edited elsewhere. */
const KNOWLEDGE_MS = 4000

/** The knowledge base's pages and the suggestions waiting for the user. `live`: it is on screen. */
export function useKnowledge(projectId: string, live: boolean) {
  return useQuery({
    queryKey: keys.knowledge(projectId),
    queryFn: ({ signal }) => api.get<KnowledgeBase>(`/projects/${projectId}/knowledge`, signal),
    staleTime: 0,
    refetchInterval: live ? KNOWLEDGE_MS : false,
  })
}

export function useKnowledgePage(projectId: string, path: string) {
  return useQuery({
    queryKey: [...keys.knowledge(projectId), 'page', path],
    queryFn: ({ signal }) => api.get<KnowledgePageContent>(`/projects/${projectId}/knowledge/page?path=${encodeURIComponent(path)}`, signal),
    staleTime: 0,
    refetchInterval: KNOWLEDGE_MS,
  })
}

/** Change the knowledge base, then load it (and the graph's count of suggestions) again. */
function useKnowledgeMutation<V, R>(projectId: string, mutationFn: (value: V) => Promise<R>) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn,
    onSettled: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: keys.knowledge(projectId) }),
      queryClient.invalidateQueries({ queryKey: keys.graph(projectId) }),
    ]),
  })
}

/** Accept a suggestion; `newText`: the user's own wording instead of the suggested one. */
export const useAcceptSuggestion = (projectId: string) =>
  useKnowledgeMutation(projectId, async ({ id, ...reworded }: { id: string; newText?: string; oldText?: string }) => {
    await saveOpenPages()
    return api.post<KnowledgePageContent | null>(`/projects/${projectId}/knowledge/suggestions/${id}/accept`, reworded)
  })

export const useRejectSuggestion = (projectId: string) =>
  useKnowledgeMutation(projectId, (id: string) => api.post<{ ok: true }>(`/projects/${projectId}/knowledge/suggestions/${id}/reject`))

/** Save an edited page; refused if it changed since `base`, the text the edit started from. */
export function useSavePage(projectId: string) {
  const queryClient = useQueryClient()
  const pageKey = (path: string) => [...keys.knowledge(projectId), 'page', path]
  return useMutation({
    mutationFn: (body: { path: string; content: string; base: string }) =>
      api.put<KnowledgePageContent>(`/projects/${projectId}/knowledge/page`, body),
    onSuccess: async (page) => {
      // A reload that started before the save would bring the old text back, looking like someone else's change.
      await queryClient.cancelQueries({ queryKey: pageKey(page.path) })
      queryClient.setQueryData(pageKey(page.path), page)
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: keys.knowledge(projectId) }),
  })
}

export const useCreatePage = (projectId: string) =>
  useKnowledgeMutation(projectId, (body: { title: string; folder: string }) =>
    api.post<KnowledgePageContent>(`/projects/${projectId}/knowledge/page`, body))

export const useCreateFolder = (projectId: string) =>
  useKnowledgeMutation(projectId, (body: { name: string; folder: string }) =>
    api.post<{ path: string }>(`/projects/${projectId}/knowledge/folder`, body))

export const useDeleteFolder = (projectId: string) =>
  useKnowledgeMutation(projectId, (path: string) =>
    api.del<{ ok: true }>(`/projects/${projectId}/knowledge/folder?path=${encodeURIComponent(path)}`))

/** Move and/or rename a page or folder (`from`: a folder ends in `/`). Resolves with its new path. */
export const useMovePage = (projectId: string) =>
  useKnowledgeMutation(projectId, async (body: { from: string; folder?: string; name?: string }) => {
    await saveOpenPages() // what is being typed belongs to the page before it moves
    return api.post<{ path: string }>(`/projects/${projectId}/knowledge/move`, body)
  })

export const useDeletePage = (projectId: string) =>
  useKnowledgeMutation(projectId, (path: string) =>
    api.del<{ ok: true }>(`/projects/${projectId}/knowledge/page?path=${encodeURIComponent(path)}`))

/** Open the knowledge base's folder in VS Code. Failures show as a toast. */
export function useOpenKnowledge(projectId: string) {
  return useMutation({
    mutationFn: () => api.post<{ ok: true }>(`/projects/${projectId}/knowledge/open-in-editor`),
    onError: (err) => toast.error(err.message),
  })
}

/** What creating a project on this folder does in git (empty: nothing to check). */
/** The folder Harness would make for a new project with this name (when no folder is chosen). */
export function useNewFolderPath(name: string, enabled: boolean) {
  return useQuery({
    queryKey: ['new-folder', name],
    queryFn: ({ signal }) => api.get<{ path: string }>(`/projects/new-folder?name=${encodeURIComponent(name)}`, signal),
    enabled,
    staleTime: 0,
    placeholderData: (previous) => previous, // keep the last path while the next one loads
  })
}

export function useCheckFolder(folder: string) {
  return useQuery({
    queryKey: ['check-folder', folder],
    queryFn: ({ signal }) => api.post<FolderGit>('/projects/check-folder', { folder }, signal),
    enabled: folder !== '',
    retry: false,
    staleTime: 0,
  })
}

/** How often the Files view reloads while the node's reply is editing its files. */
const LIVE_FILES_MS = 3000

/**
 * What applying a node's file changes would bring into the project (edits not committed yet
 * included). `version` (its file count and message count) changes after each reply, which loads it
 * again; `live` reloads it every few seconds meanwhile.
 */
export function useNodeChanges(nodeId: string, enabled: boolean, version: string, live = false) {
  return useQuery({
    queryKey: [...keys.changes(nodeId), version],
    queryFn: ({ signal }) => api.get<NodeChanges | null>(`/nodes/${nodeId}/changes`, signal),
    enabled,
    staleTime: 0,
    refetchInterval: live ? LIVE_FILES_MS : false,
  })
}

/**
 * The files of a node's copy (Files view). `version` changes after each reply. Loaded again when
 * the window gets the focus back (`staleTime: 0`), e.g. after editing in VS Code, and every few
 * seconds while `live`.
 */
export function useNodeFiles(nodeId: string, version: string, live = false) {
  return useQuery({
    queryKey: [...keys.files(nodeId), version],
    queryFn: ({ signal }) => api.get<NodeFiles>(`/nodes/${nodeId}/files`, signal),
    staleTime: 0,
    refetchInterval: live ? LIVE_FILES_MS : false,
    placeholderData: (previous) => previous, // keep the tree while a new version loads
  })
}

/** One file of a node's copy, for the viewer (null path: none chosen). */
export function useFileContent(nodeId: string, path: string | null, version: string, live = false) {
  return useQuery({
    queryKey: [...keys.files(nodeId), 'content', path, version],
    queryFn: ({ signal }) => api.get<FileContent>(`/nodes/${nodeId}/files/content?path=${encodeURIComponent(path!)}`, signal),
    enabled: path !== null,
    staleTime: 0,
    refetchInterval: live ? LIVE_FILES_MS : false,
  })
}

/**
 * Load a node's files and changes again now (switching to the Files view): its copy may have
 * changed since, by a reply still running or by hand.
 */
export function useReloadFiles() {
  const queryClient = useQueryClient()
  return (nodeId: string) => Promise.all([
    queryClient.invalidateQueries({ queryKey: keys.files(nodeId) }),
    queryClient.invalidateQueries({ queryKey: keys.changes(nodeId) }),
  ])
}

/** Open the node's copy in VS Code (with one of its files). Failures show as a toast. */
export function useOpenInEditor() {
  return useMutation({
    mutationFn: ({ nodeId, path }: { nodeId: string; path?: string }) =>
      api.post<{ ok: true }>(`/nodes/${nodeId}/open-in-editor`, path ? { path } : {}),
    onError: (err) => toast.error(err.message),
  })
}

/** Merge a node's file changes into the project's current branch. */
export function useApplyChanges() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: (nodeId: string) => api.post<{ ok: true }>(`/nodes/${nodeId}/apply`),
    onSettled: refresh,
  })
}

/** What merging these branches does to their files (only asked when some of them edited files). */
export function useMergePreview(projectId: string, parentIds: string[], enabled: boolean) {
  return useQuery({
    queryKey: ['merge-preview', projectId, ...parentIds],
    queryFn: ({ signal }) => api.post<MergePreview>(`/projects/${projectId}/merge/preview`, { parentIds }, signal),
    enabled,
  })
}

export function useFork() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: ({ nodeId, ...body }: { nodeId: string; branches: ForkBody['branches']; filesFromProject: boolean; sandboxed?: boolean }) =>
      api.post<DagNode[]>(`/nodes/${nodeId}/fork`, body),
    onSuccess: refresh,
  })
}

/** Answer a node's last message again (its reply failed or was stopped before writing anything). */
/** Allow or deny the ask_node questions a reply waits on (the reply's stream shows the outcome). */
export function useDecideAsks() {
  return useMutation({
    mutationFn: ({ nodeId, allow }: { nodeId: string; allow: boolean }) => api.post(`/nodes/${nodeId}/asks`, { allow }),
  })
}

export function useRetry() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: (nodeId: string) => api.post(`/nodes/${nodeId}/retry`),
    onSettled: refresh,
  })
}

/**
 * Tell the server which reply the user has read up to. Only the graph is refetched (for the "N new"
 * badges); refetching the open chat would just re-send what it already shows.
 */
export function useMarkRead() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ nodeId, messageId }: { nodeId: string; messageId: string }) =>
      api.put(`/nodes/${nodeId}/read`, { messageId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['graph'] }),
  })
}

export function useSuggestTitle() {
  return useMutation({
    mutationFn: (nodeId: string) => api.post<{ title: string }>(`/nodes/${nodeId}/title/suggest`),
  })
}

/** Mark a node done (a green marker), or not. Sending it a message clears the mark too. */
export function useSetDone() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: ({ nodeId, done }: { nodeId: string; done: boolean }) => api.put<DagNode>(`/nodes/${nodeId}/done`, { done }),
    onSuccess: refresh,
  })
}

/**
 * Delete a node (it is only hidden, with its messages kept). Its children become roots. A toast
 * offers Undo; the graph's "Deleted" list restores it later.
 */
export function useDeleteNode() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: ({ nodeId }: { nodeId: string; title: string }) => api.del<{ ok: true; orphans: string[] }>(`/nodes/${nodeId}`),
    // Not awaited: the deleted node's chat must leave (the caller's onSuccess) before its data is
    // refetched, or the failed refetch replaces the page and the caller's callback never runs.
    onSuccess: (_, { nodeId, title }) => {
      void refresh()
      toast(`Deleted "${title}"`, {
        duration: 10_000,
        action: {
          label: 'Undo',
          onClick: () => {
            api.post(`/nodes/${nodeId}/restore`)
              .then(() => refresh())
              .catch((err: Error) => toast.error(`Could not restore it: ${err.message}`))
          },
        },
      })
    },
  })
}

/** Bring a deleted node back (with its children, if they are still roots). */
export function useRestoreNode() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: (nodeId: string) => api.post<DagNode>(`/nodes/${nodeId}/restore`),
    onSuccess: refresh,
  })
}

/** The project's git branches a new root can work against (fetched fresh each time the dialog opens). */
export function useBranches(projectId: string) {
  return useQuery({
    queryKey: keys.branches(projectId),
    queryFn: ({ signal }) => api.get<GitBranches>(`/projects/${projectId}/branches`, signal),
    staleTime: 0,
  })
}

/** Another root in the project: an empty node with no parents, working against `branch` if given. */
export function useNewRoot(projectId: string) {
  const refresh = useRefreshAll()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (body: NewRootBody) => api.post<DagNode>(`/projects/${projectId}/roots`, body),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: keys.branches(projectId) })
      await refresh()
    },
  })
}

export function useMerge(projectId: string) {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: (body: MergeBody) => api.post<DagNode>(`/projects/${projectId}/merge`, body),
    onSuccess: refresh,
  })
}

export function useResetProject(projectId: string) {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: () => api.post<DagNode>(`/projects/${projectId}/reset`),
    onSuccess: refresh,
  })
}

export function useRename() {
  const refresh = useRefreshAll()
  return useMutation({
    mutationFn: ({ nodeId, title }: { nodeId: string; title: string }) =>
      api.patch<DagNode>(`/nodes/${nodeId}`, { title }),
    onSuccess: refresh,
  })
}
