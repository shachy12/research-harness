import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { zValidator } from '@hono/zod-validator';
import {
  type PluginChat, type PluginDocument, type PluginsResponse, type SavedPluginDocument,
  MAX_PLUGIN_DOCUMENT, createPluginSchema, enablePluginSchema, linkPluginSchema, pluginKeySchema, savePluginDocumentSchema,
} from '@harness/shared';
import { type Context, Hono } from 'hono';
import type { RouteDeps } from '../app.ts';
import { pageFile } from '../plugins/plugins.ts';
import { TYPES } from '../static.ts';
import { HttpError, notFound } from './errors.ts';

/**
 * A plugin's page runs in a sandboxed frame (PluginPane.tsx) with no origin of its own. It may load
 * its own files, but not send requests: everything goes through messages to the app, which passes
 * on only what plugins may do.
 */
const PAGE_HEADERS = {
  'Access-Control-Allow-Origin': '*', // scripts loaded by a frame without an origin need it
  'Content-Security-Policy': "connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'",
  'Cache-Control': 'no-store', // plugins change while the app runs
  'X-Content-Type-Options': 'nosniff',
};

async function sendFile(file: string): Promise<Response> {
  const type = TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  return new Response(new Uint8Array(await readFile(file)), { headers: { 'Content-Type': type, ...PAGE_HEADERS } });
}

/** `/api/plugins`: the plugins themselves (adding, reloading, their pages). */
export function pluginRoutes({ plugins }: RouteDeps) {
  const all = () => {
    if (!plugins) throw notFound('Plugin');
    return plugins;
  };
  return new Hono()
    // What a page loads to talk to the app (plugins/api/page.js).
    .get('/page.js', () => sendFile(path.join(all().folders.builtin, 'api', 'page.js')))
    .get('/:id/page/:file{.*}', async (c) => {
      const plugin = all().find(c.req.param('id'));
      const file = plugin && pageFile(plugin, c.req.param('file'));
      if (!file) throw notFound('Plugin page');
      return sendFile(file);
    })
    .post('/link', zValidator('json', linkPluginSchema), (c) => {
      const linked = all().link(c.req.valid('json').folder);
      if ('error' in linked) throw new HttpError(400, linked.error);
      return c.json(linked, 201);
    })
    .post('/unlink', zValidator('json', linkPluginSchema), async (c) => {
      if (!(await all().unlink(c.req.valid('json').folder))) throw notFound('Linked folder');
      return c.json({ ok: true });
    })
    .post('/:id/reload', async (c) => {
      if (!all().find(c.req.param('id'))) throw notFound('Plugin');
      return c.json(await all().reload(c.req.param('id')));
    });
}

/** `/api/projects/:projectId/plugins`: which plugins a project uses, and their data for the tabs. */
export function projectPluginRoutes({ repo, plugins, runs, workspaces, worktrees, checkModel }: RouteDeps) {
  const requireProject = (id: string) => {
    const project = repo.getProject(id);
    if (!project) throw notFound('Project');
    return project;
  };
  /** The document a request is about: `?node=` one of a node's, otherwise the project's. */
  const placeOf = (c: Context, keyed = true) => {
    const { id: projectId } = requireProject(c.req.param('projectId')!);
    const id = c.req.param('id')!;
    if (!plugins?.isEnabled(projectId, id)) throw notFound('Plugin');
    const nodeId = c.req.query('node') ?? null;
    if (nodeId && repo.getNode(nodeId)?.projectId !== projectId) throw notFound('Node');
    const key = pluginKeySchema.safeParse(c.req.query('key'));
    if (keyed && !key.success) throw new HttpError(400, `Not a key for a document: ${key.error.issues[0].message}`);
    return { id, at: { projectId, nodeId, key: key.data ?? '' } };
  };

  return new Hono()
    .get('/:projectId/plugins', (c) => {
      const { id } = requireProject(c.req.param('projectId'));
      return c.json<PluginsResponse>(plugins?.list(id) ?? { plugins: [], broken: [], folder: '' });
    })
    // Make a new plugin with Claude: a project in the plugin's own folder (which is where plugins are
    // found), whose first message says what it should do.
    .post('/:projectId/plugins', zValidator('json', createPluginSchema), async (c) => {
      const target = requireProject(c.req.param('projectId'));
      if (!plugins) throw new HttpError(400, 'Plugins are not available here.');
      const { name, prompt, model = null, effort = null } = c.req.valid('json');
      await checkModel(model, effort);
      const folder = workspaces.newFolder(name, plugins.folders.user);
      await writeFile(path.join(folder, '.gitignore'), 'node_modules/\n');
      const project = repo.createProject(randomUUID(), name, 'Main thread', folder, target.pluginFor ?? target.id);
      const root = repo.listNodes(project.id)[0];
      if (model !== null || effort !== null) repo.setModelSettings(root.id, model, effort);
      workspaces.prepare(project);
      await worktrees.setUp(project).catch((err: unknown) => console.error(`[git] set up ${project.id}:`, err)); // tried again by its first reply
      runs.start(root.id, prompt);
      return c.json<PluginChat>({ projectId: project.id, nodeId: root.id }, 201);
    })
    .put('/:projectId/plugins/:id', zValidator('json', enablePluginSchema), async (c) => {
      const { id: projectId } = requireProject(c.req.param('projectId'));
      const { enabled } = c.req.valid('json');
      if (!plugins || (enabled && !plugins.find(c.req.param('id')))) throw notFound('Plugin');
      await plugins.setEnabled(projectId, c.req.param('id'), enabled);
      return c.json({ ok: true });
    })
    .get('/:projectId/plugins/:id/data', (c) => {
      const { id, at } = placeOf(c);
      return c.json<PluginDocument>(repo.getPluginDocument(id, at));
    })
    .put('/:projectId/plugins/:id/data', zValidator('json', savePluginDocumentSchema), (c) => {
      const { id, at } = placeOf(c);
      const { value, version } = c.req.valid('json');
      if (JSON.stringify(value ?? null).length > MAX_PLUGIN_DOCUMENT) throw new HttpError(413, 'The document is too large (up to 1 MB).');
      return c.json<SavedPluginDocument>(repo.setPluginDocument(id, at, value ?? null, version));
    })
    // The version of each document, so an open page notices changes cheaply.
    .get('/:projectId/plugins/:id/versions', (c) => {
      const { id, at } = placeOf(c, false);
      return c.json(repo.pluginVersions(id, at));
    });
}
