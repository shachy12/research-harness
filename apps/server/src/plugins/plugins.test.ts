import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DagNode, PluginDocument, PluginsResponse, Project, SavedPluginDocument } from '@harness/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../app.ts';
import { openDatabase } from '../db/database.ts';
import { Repository } from '../db/repository.ts';
import type { ReplyContext, ReplyEvent } from '../llm/index.ts';
import { PlaceholderProvider } from '../llm/placeholder.ts';
import { callHarnessTool } from '../tools/harness.ts';
import { Workspaces } from '../workspace.ts';
import { Plugins, SOURCE_PLUGINS } from './plugins.ts';

/** Keeps what each reply got; a message with "fail" gets none, and one with "[count]" calls the plugin's tool. */
class Provider extends PlaceholderProvider {
  override readonly canEdit = false as never;
  contexts: ReplyContext[] = [];
  answers: string[] = [];
  override async *streamReply(ctx: ReplyContext): AsyncIterable<ReplyEvent> {
    this.contexts.push(ctx);
    if (ctx.message.includes('fail')) throw new Error('no reply');
    if (ctx.message.includes('[count]')) this.answers.push((await call(ctx.nodeId, 'counter_add', { by: 2 })).text);
    yield { type: 'text', text: 'ok' };
  }
}

const COUNTER = `
interface Doc { count: number; news: string | null }
export default {
  tools: {
    add: {
      description: 'Add to the counter.',
      input: { type: 'object', properties: { by: { type: 'number' } }, required: ['by'] },
      async run({ by }: { by: number }, harness: any) {
        const doc = await harness.storage.update('doc', (d: Doc | null) => ({ count: (d?.count ?? 0) + by, news: d?.news ?? null }))
        return harness.node.title + ': ' + doc.count
      },
    },
    look: {
      description: 'Look at the counter.',
      input: { type: 'object' },
      readOnly: true,
      run: async (_: unknown, harness: any) => String((await harness.storage.get('doc'))?.count ?? 0) + (harness.asked ? ' (asked)' : ''),
    },
    crash: { description: 'Crash.', input: { type: 'object' }, readOnly: true, run: () => process.exit(3) },
  },
  async note(harness: any) {
    let news: string | null = null
    if ((await harness.storage.get('doc'))?.news) await harness.storage.update('doc', (d: Doc) => ((news = d.news), { ...d, news: null }))
    return news
  },
}
`;

let user: string;
let app: ReturnType<typeof createApp>;
let repo: Repository;
let llm: Provider;
let plugins: Plugins;
let project: Project;
let root: DagNode;

function writePlugin(folder: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): string {
  for (const [name, text] of Object.entries({ 'plugin.json': JSON.stringify(manifest), ...files })) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  }
  return folder;
}

async function call(nodeId: string, name: string, args: Record<string, unknown> = {}, query = '') {
  return callHarnessTool(`http://localhost/api/mcp/${nodeId}${query}`, name, args, (req) => app.request(req));
}

const json = (method: string, body: unknown) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const list = async () => (await (await app.request(`/api/projects/${project.id}/plugins`)).json()) as PluginsResponse;
const enable = (id: string, enabled = true) => app.request(`/api/projects/${project.id}/plugins/${id}`, json('PUT', { enabled }));
const dataUrl = (node: string | null, key = 'doc') => `/api/projects/${project.id}/plugins/counter/data?key=${key}${node ? `&node=${node}` : ''}`;
const read = async (node: string | null) => (await (await app.request(dataUrl(node))).json()) as PluginDocument;
const save = async (node: string | null, value: unknown, version: number) =>
  (await (await app.request(dataUrl(node), json('PUT', { value, version }))).json()) as SavedPluginDocument;

async function send(nodeId: string, content: string): Promise<ReplyContext> {
  const res = await app.request(`/api/nodes/${nodeId}/messages`, json('POST', { content, attachments: [] }));
  await res.text(); // the whole reply
  return llm.contexts.at(-1)!;
}

async function toolNames(nodeId: string): Promise<string[]> {
  const res = await app.request(`/api/mcp/${nodeId}`, {
    ...json('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    headers: { 'Content-Type': 'application/json', accept: 'application/json, text/event-stream' },
  });
  return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
}

beforeEach(() => {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-plugins-'));
  user = path.join(dir, 'plugins');
  writePlugin(path.join(user, 'counter'), { id: 'counter', name: 'Counter', scope: 'node', server: 'server.ts', page: 'page/index.html' }, {
    'server.ts': COUNTER, 'page/index.html': '<p>counter</p>', 'page/a.js': '1',
  });
  repo = new Repository(openDatabase(':memory:'));
  llm = new Provider(0);
  plugins = new Plugins(repo, { builtin: SOURCE_PLUGINS, user });
  app = createApp({ repo, llm, workspaces: new Workspaces(dir), plugins, serverUrl: 'http://localhost', retryDelayMs: 1 });
  project = repo.createProject('p', 'Project', 'Root');
  root = repo.listNodes('p')[0];
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  plugins.dispose();
  vi.restoreAllMocks();
});

it('offers the tools of the plugins the project uses, after its own', async () => {
  const before = await toolNames(root.id);
  expect((await send(root.id, 'hi')).mcpUrl).toBe(`http://localhost/api/mcp/${root.id}`);

  await enable('counter');
  expect((await list()).plugins.find((p) => p.id === 'counter')).toMatchObject({ enabled: true, state: 'running', source: 'installed' });
  expect(await toolNames(root.id)).toEqual([...before, 'counter_add', 'counter_look', 'counter_crash']);
  // Another address, so a model process that started without them is restarted.
  expect((await send(root.id, 'hi')).mcpUrl).toMatch(/\?tools=[0-9a-f]{12}$/);

  await enable('counter', false);
  expect(await toolNames(root.id)).toEqual(before);
  expect((await list()).plugins.find((p) => p.id === 'counter')).toMatchObject({ enabled: false, state: 'stopped' });
});

it('runs a tool for the node that called it, with checked arguments', async () => {
  await enable('counter');
  await send(root.id, '[count]');
  await send(root.id, '[count]');
  expect(llm.answers).toEqual([expect.stringMatching(/: 2$/), expect.stringMatching(/: 4$/)]);
  expect(await call(root.id, 'counter_look')).toEqual({ text: '4 (asked)', isError: false });
  expect(await read(root.id)).toEqual({ value: { count: 4, news: null }, version: 2 });

  // Nothing is changed outside a reply, or by a node that is only being asked something.
  expect((await call(root.id, 'counter_add', { by: 1 })).isError).toBe(true);
  expect((await read(root.id)).version).toBe(2);
});

it('gives a branch a copy of the data, and a merged node none', async () => {
  await enable('counter');
  await send(root.id, '[count]');
  const branch = repo.createNode({ projectId: 'p', title: 'A', parentIds: [root.id] });
  await send(branch.id, '[count]');
  expect((await read(branch.id)).value).toMatchObject({ count: 4 });
  expect((await read(root.id)).value).toMatchObject({ count: 2 });
  const merged = repo.createNode({ projectId: 'p', title: 'M', parentIds: [root.id, branch.id] });
  expect(await read(merged.id)).toEqual({ value: null, version: 0 });
});

it('does not overwrite a document that changed meanwhile', async () => {
  await enable('counter');
  expect(await save(root.id, { count: 1 }, 0)).toEqual({ value: { count: 1 }, version: 1, saved: true });
  expect(await save(root.id, { count: 9 }, 0)).toEqual({ value: { count: 1 }, version: 1, saved: false });
  expect(await save(null, 'shared', 0)).toMatchObject({ saved: true });
  expect((await read(root.id)).value).toEqual({ count: 1 });
  expect(await (await app.request(`/api/projects/p/plugins/counter/versions?node=${root.id}`)).json()).toEqual({ doc: 1 });
  await enable('counter', false);
  expect((await app.request(dataUrl(root.id))).status).toBe(404);
});

it('passes a note on once, and again if the reply failed', async () => {
  await enable('counter');
  await save(root.id, { count: 1, news: 'The user set it to 1.' }, 0);
  expect((await send(root.id, 'fail')).message).toBe('[The user set it to 1.]\n\nfail');
  await app.request(`/api/nodes/${root.id}/retry`, { method: 'POST' });
  // Each time it is tried twice (see RunManager.twice).
  await vi.waitFor(() => expect(llm.contexts).toHaveLength(4));
  for (const c of llm.contexts) expect(c.message).toBe('[The user set it to 1.]\n\nfail');
  await new Promise((r) => setTimeout(r, 50));
  expect((await send(root.id, 'hi')).message).toBe('[The user set it to 1.]\n\nhi');
  expect((await send(root.id, 'hi')).message).toBe('hi');
});

it('survives a plugin that crashes, and starts it again', async () => {
  await enable('counter');
  expect(await call(root.id, 'counter_crash')).toMatchObject({ isError: true, text: expect.stringContaining('"Counter" failed') });
  expect((await list()).plugins.find((p) => p.id === 'counter')?.state).toBe('failed');
  expect(await call(root.id, 'counter_look')).toMatchObject({ isError: false });
});

it('says why a plugin does not start, and keeps its tools listed', async () => {
  await enable('counter');
  const names = await toolNames(root.id);
  writeFileSync(path.join(user, 'counter', 'server.ts'), "throw new Error('nope')");
  expect(await (await app.request('/api/plugins/counter/reload', { method: 'POST' })).json()).toEqual({ toolsChanged: false });
  expect(await toolNames(root.id)).toEqual(names);
  expect((await list()).plugins.find((p) => p.id === 'counter')).toMatchObject({ state: 'failed', error: 'Error: nope', revision: 1 });
  writeFileSync(path.join(user, 'counter', 'server.ts'), COUNTER);
  await app.request('/api/plugins/counter/reload', { method: 'POST' });
  expect((await list()).plugins.find((p) => p.id === 'counter')).toMatchObject({ state: 'running', error: null });
});

it('serves the page and nothing outside its folder', async () => {
  const page = await app.request('/api/plugins/counter/page/');
  expect(await page.text()).toBe('<p>counter</p>');
  expect(page.headers.get('content-security-policy')).toContain("connect-src 'none'");
  expect((await app.request('/api/plugins/counter/page/a.js')).headers.get('content-type')).toContain('javascript');
  expect((await app.request('/api/plugins/counter/page/..%2Fserver.ts')).status).toBe(404);
  expect((await app.request('/api/plugins/page.js')).status).toBe(200);
});

it('links a plugin folder elsewhere, and lists folders that are no plugin', async () => {
  const elsewhere = mkdtempSync(path.join(tmpdir(), 'harness-linked-'));
  const link = (folder: string) => app.request('/api/plugins/link', json('POST', { folder }));
  expect(await (await link(elsewhere)).json()).toEqual({ error: 'There is no plugin.json in this folder.' });
  writePlugin(elsewhere, { id: 'counter', name: 'Twin', scope: 'project', page: 'page/index.html' });
  expect((await link(elsewhere)).status).toBe(400); // the id is taken
  writePlugin(elsewhere, { id: 'other', name: 'Other', scope: 'project', page: 'page/index.html' });
  expect((await link(elsewhere)).status).toBe(201);
  expect((await list()).plugins.map((p) => [p.id, p.source])).toContainEqual(['other', 'linked']);
  rmSync(path.join(elsewhere, 'plugin.json'));
  expect((await list()).broken).toEqual([{ folder: elsewhere, error: 'There is no plugin.json in this folder.', linked: true }]);
  await app.request('/api/plugins/unlink', json('POST', { folder: elsewhere }));
  expect((await list()).broken).toEqual([]);
});
