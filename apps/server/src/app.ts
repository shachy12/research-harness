import { type Effort, type ModelsResponse, type SandboxStatus, type VersionInfo, sandboxCertificatesSchema, sandboxTokenSchema } from '@harness/shared';
import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import type { Repository } from './db/repository.ts';
import type { LLMProvider, ModelCatalog } from './llm/index.ts';
import { classifyError } from './llm/errors.ts';
import { HttpError } from './routes/errors.ts';
import { Knowledge } from './knowledge.ts';
import { knowledgeRoutes } from './routes/knowledge.ts';
import { nodeRoutes } from './routes/nodes.ts';
import { pluginRoutes, projectPluginRoutes } from './routes/plugins.ts';
import { projectRoutes } from './routes/projects.ts';
import { CHECK_TOOL, checkPlugin } from './plugins/builder.ts';
import type { Plugins } from './plugins/plugins.ts';
import { RunManager } from './runs.ts';
import { systemRoutes } from './routes/system.ts';
import type { Sandbox } from './sandbox/service.ts';
import { type OpenInEditor, openInEditor } from './system/editor.ts';
import { pickFolder } from './system/folder-picker.ts';
import type { UpdateChecker } from './system/update-check.ts';
import { HarnessTools, type PluginTools, harnessMcpRoutes } from './tools/harness.ts';
import type { Workspaces } from './workspace.ts';
import { Worktrees } from './worktrees.ts';

export interface AppDeps {
  repo: Repository;
  llm: LLMProvider;
  workspaces: Workspaces;
  /** Back up the database (e.g. before "Start over"); returns the backup's path. Absent in tests. */
  backup?: (label: string) => string;
  /** Show the OS folder dialog (tests pass a fake). */
  pickFolder?: typeof pickFolder;
  /** Open a node's copy in VS Code (tests pass a fake). */
  openInEditor?: OpenInEditor;
  /**
   * Where this server can be reached from the same machine, e.g. http://127.0.0.1:8787. The model's
   * CLI connects to the harness MCP server there; without it, nodes get no harness tools.
   */
  serverUrl?: string;
  /** ask_node questions one user message allows before the user must approve more (default 3). */
  askLimit?: number;
  /** How long questions wait for approval before they count as unanswered (tests shorten it). */
  askApprovalTimeoutMs?: number;
  /** How long to wait before the automatic second try of a failed model call (tests shorten it). */
  retryDelayMs?: number;
  /** Checks npm for a newer version (the npx package only); absent: GET /version reports nothing. */
  updates?: UpdateChecker;
  /** Runs sandboxed nodes (Docker; tests and the placeholder provider: a stand-in that runs nothing). */
  sandbox?: Sandbox;
  /** Where plugins are found; without it there are none (most tests). */
  plugins?: Plugins;
}

export interface RouteDeps extends AppDeps {
  runs: RunManager;
  worktrees: Worktrees;
  knowledge: Knowledge;
  pickFolder: typeof pickFolder;
  openInEditor: OpenInEditor;
  /** Throws a 400 unless the provider offers this model and the model takes this effort (null: default). */
  checkModel: (model: string | null, effort: Effort | null) => Promise<void>;
  /** The provider's model list and defaults, or a 502 the UI can show. */
  loadModels: () => Promise<ModelCatalog>;
}

/** The provider's model list, or a 502 the UI can show if it can't be loaded. */
async function loadModels(llm: LLMProvider) {
  try {
    return await llm.models();
  } catch (err) {
    console.error('[models]', err);
    throw new HttpError(502, `Could not load the model list: ${classifyError(err).message}`);
  }
}

function modelChecker(llm: LLMProvider): RouteDeps['checkModel'] {
  return async (model, effort) => {
    if (model === null && effort === null) return;
    const catalog = await loadModels(llm);
    const id = model ?? catalog.defaultModel;
    const option = catalog.models.find((m) => m.id === id);
    if (model !== null && !option) throw new HttpError(400, `Unknown model "${model}".`);
    if (effort !== null && option && !option.efforts.includes(effort)) {
      throw new HttpError(400, option.efforts.length ? `${option.id} takes effort ${option.efforts.join(', ')}.` : `${option.id} has no effort setting.`);
    }
  };
}

// Dependencies are passed in, so tests can use an in-memory database and a fake model.
export function createApp(deps: AppDeps) {
  const worktrees = new Worktrees(deps.workspaces);
  // `chargeTo`: a node asked by another node's reply; its own questions count against that reply.
  const mcpUrl = (nodeId: string, chargeTo?: string) => {
    if (!deps.serverUrl) return null;
    const url = `${deps.serverUrl}/api/mcp/${nodeId}`;
    return chargeTo && chargeTo !== nodeId ? `${url}?for=${chargeTo}` : url;
  };
  const knowledge = new Knowledge(deps.repo, deps.workspaces);
  const runs = new RunManager(deps.repo, deps.llm, deps.workspaces, worktrees, {
    mcpUrl,
    askLimit: deps.askLimit,
    approvalTimeoutMs: deps.askApprovalTimeoutMs,
    retryDelayMs: deps.retryDelayMs,
    sandbox: deps.sandbox,
    knowledge,
    plugins: deps.plugins,
  });
  const tools = new HarnessTools({ repo: deps.repo, llm: deps.llm, runs, workspaces: deps.workspaces, knowledge, mcpUrl });
  const routeDeps: RouteDeps = {
    ...deps,
    worktrees,
    knowledge,
    runs,
    pickFolder: deps.pickFolder ?? pickFolder,
    openInEditor: deps.openInEditor ?? openInEditor,
    checkModel: modelChecker(deps.llm),
    loadModels: () => loadModels(deps.llm),
  };
  return new Hono()
    .basePath('/api')
    .onError((err, c) => {
      if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
      console.error(err);
      return c.json({ error: 'Something went wrong on the server' }, 500);
    })
    .get('/health', (c) => c.json({ ok: true, model: deps.llm.label }))
    .get('/version', (c) =>
      c.json<VersionInfo>(deps.updates?.info() ?? { current: null, latest: null, updateAvailable: false, checkedAt: null }))
    .get('/models', async (c) => c.json<ModelsResponse>({ provider: deps.llm.kind, canEdit: deps.llm.canEdit, ...(await loadModels(deps.llm)) }))
    // Secure mode: can sandboxes run here (Docker, login token), and the token they log in with.
    .get('/sandbox', async (c) => c.json<SandboxStatus>(await runs.sandbox.status()))
    .put('/sandbox/token', zValidator('json', sandboxTokenSchema), (c) => {
      runs.sandbox.setToken(c.req.valid('json').token);
      return c.json({ ok: true });
    })
    // Certificates of this machine to leave out of the sandbox image (the image is rebuilt when the set changes).
    .put('/sandbox/certificates', zValidator('json', sandboxCertificatesSchema), (c) => {
      runs.sandbox.setExcludedCertificates(c.req.valid('json').excluded);
      return c.json({ ok: true });
    })
    .route('/projects', projectRoutes(routeDeps))
    .route('/projects', knowledgeRoutes(routeDeps))
    .route('/projects', projectPluginRoutes(routeDeps))
    .route('/plugins', pluginRoutes(routeDeps))
    .route('/nodes', nodeRoutes(routeDeps))
    .route('/system', systemRoutes(routeDeps))
    .route('/mcp', harnessMcpRoutes(tools, (id) => deps.repo.getNode(id) !== null, pluginTools(routeDeps)));
}

/** The plugins' tools for the MCP endpoint, and check_plugin where Claude makes a plugin. */
function pluginTools({ plugins, repo, runs, workspaces, worktrees }: RouteDeps): PluginTools | undefined {
  if (!plugins) return undefined;
  const find = (id: string) => {
    const node = repo.getNode(id)!;
    return { node, project: repo.getProject(node.projectId)! };
  };
  return {
    list: async (nodeId) => {
      const { project } = find(nodeId);
      return [...(project.pluginFor === null ? [] : [CHECK_TOOL]), ...(await plugins.tools(project.id))];
    },
    // A node that another one is asking something may only look (as when it is compacted).
    call: async (nodeId, chargeTo, name, args, signal) => {
      const { node, project } = find(nodeId);
      const replying = nodeId === chargeTo && runs.isRunning(nodeId);
      if (name !== CHECK_TOOL.name || project.pluginFor === null) return plugins.call(node, name, args, { replying, signal });
      if (!replying) return { text: 'A plugin can only be checked while writing a reply to the user.', isError: true };
      const dir = node.direct ? workspaces.folderOf(project) : worktrees.worktreeOf(project, nodeId);
      return checkPlugin({ plugins, repo }, { project, node, dir }, args, signal);
    },
  };
}

export type AppType = ReturnType<typeof createApp>;
