import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GraphResponse, PluginChat, PluginsResponse, ProjectSummary } from '@harness/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../app.ts';
import { SYSTEM_PROMPT } from '../dag/prompt.ts';
import { openDatabase } from '../db/database.ts';
import { Repository } from '../db/repository.ts';
import { toolArgs } from '../llm/claude-code.ts';
import { PlaceholderProvider } from '../llm/placeholder.ts';
import type { ReplyContext, ReplyEvent } from '../llm/provider.ts';
import { callHarnessTool } from '../tools/harness.ts';
import { Workspaces } from '../workspace.ts';
import { Plugins, SOURCE_PLUGINS } from './plugins.ts';

/** Runs `during` inside each reply, when tools may be called. */
class Provider extends PlaceholderProvider {
  readonly contexts: ReplyContext[] = [];
  during: (ctx: ReplyContext) => Promise<void> = async () => {};
  override async *streamReply(ctx: ReplyContext): AsyncIterable<ReplyEvent> {
    this.contexts.push(ctx);
    await this.during(ctx);
    yield { type: 'text', text: 'ok' };
  }
}

const SERVER = `export default { tools: {
  add: {
    description: 'Add a question.',
    input: { type: 'object', required: ['question'], properties: { question: { type: 'string' } } },
    async run({ question }, harness) {
      if (!question) throw new Error('An empty question.')
      return 'There are ' + (await harness.storage.update('list', (l) => [...(l ?? []), question])).length
    },
  },
  crash: { description: 'Crash.', input: { type: 'object' }, run: () => process.exit(3) },
} }`;
const PAGE = '<!doctype html><script type="module">import { harness } from "/api/plugins/page.js"; harness.storage.watch("list", () => {})</script>';

let app: ReturnType<typeof createApp>;
let repo: Repository;
let llm: Provider;
let plugins: Plugins;
let dir: string;
let chat: PluginChat;
let folder: string;

const json = (method: string, body: unknown) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const get = async <T>(url: string) => (await (await app.request(url)).json()) as T;
const create = (body: unknown, project = 'p') => app.request(`/api/projects/${project}/plugins`, json('POST', body));
const write = (files: Record<string, string>) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  }
};
const manifest = (change: object = {}) => JSON.stringify({ id: 'questions', name: 'Questions', scope: 'node', server: 'server.mjs', page: 'page/index.html', ...change });
const callTool = (nodeId: string, args: Record<string, unknown>) =>
  callHarnessTool(`http://localhost/api/mcp/${nodeId}`, 'check_plugin', args, (req) => app.request(req));

/** What check_plugin answers when a reply of the chat calls it. */
async function check(args: Record<string, unknown> = {}, nodeId = chat.nodeId) {
  let answer = { text: '', isError: false };
  llm.during = async () => void (answer = await callTool(nodeId, args));
  await (await app.request(`/api/nodes/${nodeId}/messages`, json('POST', { content: 'check', attachments: [] }))).text();
  llm.during = async () => {};
  return answer;
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'harness-builder-'));
  repo = new Repository(openDatabase(':memory:'));
  llm = new Provider(0);
  plugins = new Plugins(repo, { builtin: SOURCE_PLUGINS, user: path.join(dir, 'plugins') }, '9.9.9');
  app = createApp({ repo, llm, workspaces: new Workspaces(dir), plugins, serverUrl: 'http://localhost', retryDelayMs: 1 });
  repo.createProject('p', 'Research', 'Root');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const res = await create({ name: 'Open questions', prompt: 'A list of questions' });
  expect(res.status).toBe(201);
  chat = (await res.json()) as PluginChat;
  folder = path.join(dir, 'plugins', 'Open questions');
  await vi.waitFor(() => expect(repo.listMessages(chat.nodeId)).toHaveLength(2));
});
afterEach(() => {
  plugins.dispose();
  vi.restoreAllMocks();
});

it('starts a chat in the plugin folder, with instructions of its own', async () => {
  const project = (await get<ProjectSummary[]>('/api/projects')).find((p) => p.id === chat.projectId);
  expect(project).toMatchObject({ name: 'Open questions', pluginFor: 'p', folder });
  expect((await get<GraphResponse>(`/api/projects/${chat.projectId}/graph`)).nodes[0]).toMatchObject({ id: chat.nodeId, direct: true });
  expect(existsSync(path.join(folder, '.git'))).toBe(true);
  expect(readFileSync(path.join(folder, '.gitignore'), 'utf8')).toBe('node_modules/\n');

  const [ctx] = llm.contexts;
  expect(ctx.message).toMatch(/A list of questions$/);
  expect(ctx.edit).toEqual({ dir: folder });
  expect(ctx.request.system).toContain('https://github.com/shachy12/research-harness/tree/v9.9.9');
  for (const [file] of ctx.request.system.matchAll(/(?<=^- ).+(?=: (the guide|what a plugin|the largest))/gm)) expect(existsSync(file), file).toBe(true);
  expect(ctx.readable).toEqual([SOURCE_PLUGINS]);
  // Nodes of other projects are as they were.
  await (await app.request(`/api/nodes/${repo.listNodes('p')[0].id}/messages`, json('POST', { content: 'hi', attachments: [] }))).text();
  expect(llm.contexts.at(-1)).toMatchObject({ request: { system: SYSTEM_PROMPT } });
  expect(llm.contexts.at(-1)!.readable).toBeUndefined();
});

it('may read the guide, and nothing more than that is allowed for it', () => {
  const plain = toolArgs(dir, { dir }, 'http://x');
  const more = toolArgs(dir, { dir }, 'http://x', [SOURCE_PLUGINS]);
  const changed = more.filter((a, i) => a !== plain[i]);
  expect(changed).toHaveLength(1);
  expect(changed[0].replace(plain[more.indexOf(changed[0])], '')).toMatch(/^,Read\(\/\/.+\/plugins\/\*\*\)$/);
});

it('offers check_plugin only there, and only during a reply', async () => {
  const names = async (nodeId: string) => {
    const res = await app.request(`/api/mcp/${nodeId}`, {
      ...json('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      headers: { 'Content-Type': 'application/json', accept: 'application/json, text/event-stream' },
    });
    return ((await res.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
  };
  const other = repo.listNodes('p')[0].id;
  expect(await names(chat.nodeId)).toEqual([...(await names(other)), 'check_plugin']);
  expect(await callTool(chat.nodeId, {})).toMatchObject({ isError: true, text: expect.stringContaining('while writing a reply') });
});

it('tries the tools on data of its own', async () => {
  expect(await check()).toMatchObject({ isError: true, text: expect.stringContaining('There is no plugin.json') });
  write({ 'plugin.json': manifest(), 'server.mjs': SERVER, 'page/index.html': PAGE });
  const { text, isError } = await check({ calls: [
    { tool: 'add', arguments: { question: 'Why?' } }, { tool: 'add', arguments: { question: 'How?' } }, { tool: 'add', arguments: { question: '' } }, { tool: 'add' },
  ] });
  expect(isError).toBe(false);
  expect(text).toContain('Tools: questions_add, questions_crash');
  expect(text).toContain('add {"question":"How?"}\n→ There are 2');
  expect(text).toContain('ERROR: An empty question.');
  expect(text).toContain('ERROR: Wrong arguments');
  expect(text).toContain('storage "list": ["Why?","How?"]');
  expect(text).toContain('not turned on yet');
  expect(repo.getPluginDocument('questions', { projectId: chat.projectId, nodeId: chat.nodeId, key: 'list' }).version).toBe(0);
});

it('says what is wrong', async () => {
  write({ 'plugin.json': manifest({ id: 'mindmap' }), 'server.mjs': SERVER });
  expect(await check({ calls: [{ tool: 'crash' }] })).toMatchObject({ isError: true });
  const { text } = await check({ calls: [{ tool: 'crash' }] });
  expect(text).toContain('Another plugin has the id "mindmap" already');
  expect(text).toContain('Its program ended during crash');
  expect(text).toContain('Its page is missing');

  write({
    'plugin.json': manifest(), 'server.mjs': 'export default { tools: ',
    'page/index.html': '<link rel="stylesheet" href="gone.css"><script src="https://cdn.example/x.js"></script><script src="./app.js" type="module"></script><script>let a = ;</script>',
    'page/app.js': 'import x from "./y.js"\nawait x(',
  });
  const wrong = (await check()).text;
  expect(wrong).toContain('Its program does not start: SyntaxError');
  expect(wrong).toContain('gone.css, which is not there');
  expect(wrong).toContain('loads https://cdn.example/x.js');
  expect(wrong).toMatch(/app\.js can't be parsed:\nline 2/);
  expect(wrong).toMatch(/A script in page\/index\.html can't be parsed/);
});

it('is turned on where it was asked for, and reloaded when the chat says so', async () => {
  write({ 'plugin.json': manifest(), 'server.mjs': SERVER, 'page/index.html': PAGE });
  const inProject = async () => (await get<PluginsResponse>('/api/projects/p/plugins')).plugins.find((p) => p.id === 'questions');
  expect(await inProject()).toMatchObject({ enabled: false, source: 'installed', chat });
  await app.request('/api/projects/p/plugins/questions', json('PUT', { enabled: true }));
  expect(await inProject()).toMatchObject({ enabled: true, state: 'running', revision: 0 });

  write({ 'server.mjs': SERVER.replace('crash:', 'other:') });
  expect((await check()).text).toContain('with the version loaded last');
  expect((await inProject())?.revision).toBe(0);
  expect((await check({ reload: true })).text).toContain('Its tools changed');
  expect((await inProject())?.revision).toBe(1);

  write({ 'server.mjs': 'nonsense(' });
  expect((await check({ reload: true })).text).toContain('It was not reloaded');
  expect(await inProject()).toMatchObject({ state: 'running', revision: 1 });
});

it('checks a branch in its own copy', async () => {
  write({ 'plugin.json': manifest(), 'server.mjs': SERVER, 'page/index.html': PAGE });
  const branch = repo.createNode({ projectId: chat.projectId, title: 'B', parentIds: [chat.nodeId] });
  const { text, isError } = await check({}, branch.id);
  expect(isError, text).toBe(false); // it starts from the parent's files
  expect(text).toContain('your copy');
});

it('makes a plugin for the same project when asked from a plugin chat, and refuses a nameless one', async () => {
  const res = await create({ name: 'Second', prompt: 'x' }, chat.projectId);
  expect(repo.getProject(((await res.json()) as PluginChat).projectId)?.pluginFor).toBe('p');
  expect((await create({ name: ' ', prompt: 'x' })).status).toBe(400);
  await vi.waitFor(() => expect(llm.contexts).toHaveLength(2));
  await new Promise((r) => setTimeout(r, 50));
});
