import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import {
  type BrokenPlugin, type DagNode, type PluginChat, type PluginInfo, type PluginManifest, type PluginsResponse, type ToolCall,
  MAX_PLUGIN_DOCUMENT, MAX_TOOL_NAME, PLUGIN_MANIFEST, pluginKeySchema, pluginManifestSchema, pluginToolName,
} from '@harness/shared';
import type { Repository } from '../db/repository.ts';
import { type CallContext, type PluginData, PluginProcess } from './plugin-process.ts';

export interface PluginFolders {
  /** The plugins that come with Harness, and `api/` with what runs them. */
  builtin: string;
  /** The user's: every folder in it with a plugin.json, and `linked.json` with folders elsewhere. */
  user: string;
}

/** The repository's plugins/ folder (packaged apps have a copy, see plugins/pack.mjs). */
export const SOURCE_PLUGINS = fileURLToPath(new URL('../../../../plugins', import.meta.url));

/** Harness's source code: shown to Claude when it makes a plugin (`Plugins.sourceUrl`). */
const SOURCE_URL = 'https://github.com/shachy12/research-harness';

const LINKED_FILE = 'linked.json';
/** Harness's data for a plugin, next to the plugin's own: the note its model hasn't got yet. */
const NOTE_KEY = 'harness:note';

interface Found {
  manifest: PluginManifest;
  folder: string;
  source: PluginInfo['source'];
}

/** A plugin's program, kept by plugin id. */
interface Program {
  starting: Promise<PluginProcess> | null;
  process: PluginProcess | null;
  /** Why it doesn't run: the last start failed, or it stopped by itself. */
  error: string | null;
  log: { text: string };
  /** The tools it had when it last ran: they stay listed when it fails, so the prompt stays the same. */
  tools: Tool[];
}

/**
 * The plugins (see plugins/README.md). A plugin is found by its folder, enabled per project, and its
 * program is started when a project that uses it first needs it: nothing of it is loaded into
 * Harness, so plugins can be added, changed and removed while it runs. The model reaches its tools
 * through the harness MCP server, which passes calls on (tools/harness.ts); its data is in our
 * database (`plugin_data`).
 */
export class Plugins {
  private readonly repo: Repository;
  readonly folders: PluginFolders;
  private readonly programs = new Map<string, Program>();
  private readonly revisions = new Map<string, number>();

  /** What Claude reads to make a plugin: the guide, the interface and an example (as plugins/pack.mjs packs them, or the repository's plugins/). */
  readonly reference: string;
  readonly sourceUrl: string;

  /** `version`: of the published package, whose source is under its tag. */
  constructor(repo: Repository, folders: PluginFolders, version?: string) {
    this.repo = repo;
    this.folders = folders;
    const packed = path.join(folders.builtin, 'reference');
    this.reference = existsSync(packed) ? packed : folders.builtin;
    this.sourceUrl = version ? `${SOURCE_URL}/tree/v${version}` : SOURCE_URL;
  }

  // ---- finding them ----

  /** Every plugin folder, read again each time (they are few, and may change at any time). */
  private scan(): { found: Found[]; broken: BrokenPlugin[] } {
    const found: Found[] = [];
    const broken: BrokenPlugin[] = [];
    const add = (folder: string, source: PluginInfo['source']) => {
      const manifest = readManifest(folder);
      const same = 'error' in manifest ? null : found.find((f) => f.manifest.id === manifest.id);
      if ('error' in manifest) broken.push({ folder, error: manifest.error, linked: source === 'linked' });
      else if (same) broken.push({ folder, error: `Another plugin has the id "${manifest.id}" already: ${same.folder}`, linked: source === 'linked' });
      else found.push({ manifest, folder, source });
    };
    for (const folder of foldersIn(this.folders.builtin)) add(folder, 'builtin');
    for (const folder of foldersIn(this.folders.user)) add(folder, 'installed');
    for (const folder of this.linked()) add(folder, 'linked');
    return { found, broken };
  }

  find(id: string): Found | null {
    return this.scan().found.find((f) => f.manifest.id === id) ?? null;
  }

  list(projectId: string): PluginsResponse {
    const { found, broken } = this.scan();
    const enabled = new Set(this.repo.enabledPlugins(projectId));
    const chats = this.chats();
    const plugins = found.map(({ manifest, folder, source }): PluginInfo => {
      const program = this.programs.get(manifest.id);
      const error = program?.process?.ended ?? program?.error ?? null;
      return {
        ...manifest,
        enabled: enabled.has(manifest.id),
        source,
        folder,
        state: error ? 'failed' : program?.process ? 'running' : 'stopped',
        error,
        log: program?.log.text ?? '',
        revision: this.revisions.get(manifest.id) ?? 0,
        chat: chats.get(path.resolve(folder)) ?? null,
      };
    });
    return { plugins, broken, folder: this.folders.user };
  }

  /** The projects where plugins are made with Claude, by the plugin's folder. */
  private chats(): Map<string, PluginChat> {
    const chats = new Map<string, PluginChat>();
    for (const project of this.repo.listProjects()) {
      const node = project.pluginFor !== null && project.folder ? this.repo.listNodes(project.id)[0] : undefined;
      if (node) chats.set(path.resolve(project.folder!), { projectId: project.id, nodeId: node.id });
    }
    return chats;
  }

  private linked(): string[] {
    try {
      const list = JSON.parse(readFileSync(path.join(this.folders.user, LINKED_FILE), 'utf8')) as unknown;
      return Array.isArray(list) ? list.filter((f): f is string => typeof f === 'string') : [];
    } catch {
      return [];
    }
  }

  private saveLinked(folders: string[]): void {
    mkdirSync(this.folders.user, { recursive: true });
    writeFileSync(path.join(this.folders.user, LINKED_FILE), JSON.stringify(folders, null, 2));
  }

  /** Use a plugin where it is (e.g. while writing it). Returns its id, or what is wrong with it. */
  link(folder: string): { id: string } | { error: string } {
    if (!path.isAbsolute(folder)) return { error: 'Give the full path of the plugin\'s folder.' };
    const full = path.resolve(folder);
    const manifest = readManifest(full);
    if ('error' in manifest) return manifest;
    const known = this.find(manifest.id);
    if (known && path.resolve(known.folder) === full) return { id: manifest.id };
    if (known) return { error: `Another plugin has the id "${manifest.id}" already: ${known.folder}` };
    this.saveLinked([...this.linked().filter((f) => f !== full), full]);
    return { id: manifest.id };
  }

  /** Forget a linked folder (nothing on disk or in the plugin's data is deleted). */
  async unlink(folder: string): Promise<boolean> {
    const linked = this.linked();
    if (!linked.includes(folder)) return false;
    const plugin = this.scan().found.find((f) => f.source === 'linked' && f.folder === folder);
    this.saveLinked(linked.filter((f) => f !== folder));
    if (plugin) await this.stop(plugin.manifest.id);
    return true;
  }

  /** The plugins the project uses, always in the same order (their tools are part of the prompt). */
  private enabledIn(projectId: string): Found[] {
    const enabled = new Set(this.repo.enabledPlugins(projectId));
    return enabled.size === 0 ? [] : this.scan().found.filter((f) => enabled.has(f.manifest.id)).sort((a, b) => (a.manifest.id < b.manifest.id ? -1 : 1));
  }

  isEnabled(projectId: string, id: string): boolean {
    return this.repo.enabledPlugins(projectId).includes(id) && this.find(id) !== null;
  }

  // ---- their programs ----

  private program(id: string): Program {
    let program = this.programs.get(id);
    if (!program) {
      program = { starting: null, process: null, error: null, log: { text: '' }, tools: [] };
      this.programs.set(id, program);
    }
    return program;
  }

  /** The plugin's running program, started if it isn't running (any more). */
  private async running({ manifest, folder }: Found): Promise<PluginProcess> {
    const program = this.program(manifest.id);
    if (program.process && program.process.ended === null) return program.process;
    program.starting ??= (async () => {
      program.process = null;
      program.log = { text: '' };
      const started = await PluginProcess.start(this.runner(), path.join(folder, manifest.server!), this.dataOf(manifest.id), program.log);
      const problem = toolProblem(manifest.id, started.tools);
      if (problem) {
        await started.stop();
        throw new Error(problem);
      }
      program.error = null;
      program.tools = started.tools;
      program.process = started;
      return started;
    })().catch((err: unknown) => {
      program.error = err instanceof Error ? err.message : String(err);
      console.error(`[plugin ${manifest.id}] did not start: ${program.error}`);
      throw err;
    }).finally(() => (program.starting = null));
    return program.starting;
  }

  runner(): string {
    const packed = path.join(this.folders.builtin, 'api', 'runner.mjs');
    return existsSync(packed) ? packed : path.join(this.folders.builtin, 'api', 'runner.ts');
  }

  private async stop(id: string): Promise<void> {
    const program = this.programs.get(id);
    this.programs.delete(id);
    const running = program?.process ?? (await program?.starting?.catch(() => null));
    await running?.stop();
  }

  /** Load a changed plugin again: its program is restarted and open pages reload. */
  async reload(id: string): Promise<{ toolsChanged: boolean }> {
    const plugin = this.find(id);
    const before = this.programs.get(id)?.tools ?? [];
    await this.stop(id);
    this.program(id).tools = before; // until it runs again
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    if (plugin?.manifest.server) await this.running(plugin).catch(() => {}); // the list says why
    return { toolsChanged: JSON.stringify(this.program(id).tools) !== JSON.stringify(before) };
  }

  /** Use a plugin in a project, or stop using it (its data stays). */
  async setEnabled(projectId: string, id: string, enabled: boolean): Promise<void> {
    this.repo.setPluginEnabled(projectId, id, enabled);
    const plugin = this.find(id);
    if (enabled && plugin?.manifest.server) await this.running(plugin).catch(() => {});
    if (!enabled && !this.repo.pluginInUse(id)) await this.stop(id);
  }

  dispose(): void {
    for (const id of [...this.programs.keys()]) void this.stop(id);
  }

  // ---- their tools ----

  /** The tools of the project's plugins as the model sees them. A plugin that fails keeps the ones it had. */
  async tools(projectId: string): Promise<Tool[]> {
    const lists = await Promise.all(this.enabledIn(projectId).filter((p) => p.manifest.server).map(async (plugin) => {
      const { id } = plugin.manifest;
      await this.running(plugin).catch(() => {});
      return this.program(id).tools.map((t) => ({ ...t, name: pluginToolName(id, t.name) }));
    }));
    return lists.flat();
  }

  /**
   * Identifies the project's plugin tools (null: none). It goes in the address of the node's MCP
   * endpoint, so a model process that started with other tools is restarted before its next message.
   */
  async toolsVersion(projectId: string): Promise<string | null> {
    const tools = await this.tools(projectId);
    return tools.length ? createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 12) : null;
  }

  /**
   * Pass a tool call on to its plugin. Null: `name` is no tool of a plugin the project uses.
   * `replying`: the node is writing a reply to the user, not answering another node.
   */
  async call(node: DagNode, name: string, args: Record<string, unknown>, options: { replying: boolean; signal: AbortSignal }): Promise<{ text: string; isError: boolean } | null> {
    const plugin = this.enabledIn(node.projectId).find((p) => p.manifest.server && name.startsWith(pluginToolName(p.manifest.id, '')));
    if (!plugin) return null;
    const { id } = plugin.manifest;
    const tool = name.slice(id.length + 1);
    try {
      const program = await this.running(plugin);
      if (!options.replying && !program.tools.find((t) => t.name === tool)?.annotations?.readOnlyHint) {
        return { text: 'This tool can only be used while writing a reply to the user.', isError: true };
      }
      return await program.call(tool, args, this.contextOf(node, !options.replying), options.signal);
    } catch (err) {
      return { text: `The plugin "${plugin.manifest.name}" failed: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  }

  private contextOf(node: DagNode, asked: boolean): CallContext {
    const { id, name } = this.repo.getProject(node.projectId)!;
    return { node: { id: node.id, title: node.title, status: node.status, parentIds: node.parentIds }, project: { id, name }, asked };
  }

  // ---- notes to the model ----

  /**
   * What the plugins want the model to know with the node's next message. A plugin gives each note
   * once, so it is kept until the model has it (`notesDelivered`): a failed reply doesn't lose it.
   */
  async notes(node: DagNode): Promise<string[]> {
    const notes = await Promise.all(this.enabledIn(node.projectId).filter((p) => p.manifest.server).map(async (plugin) => {
      const { id } = plugin.manifest;
      const at = { projectId: node.projectId, nodeId: node.id, key: NOTE_KEY };
      const kept = this.repo.getPluginDocument(id, at);
      const news = await this.running(plugin).then((p) => p.note(this.contextOf(node, false))).catch((err: unknown) => {
        console.error(`[plugin ${id}] note:`, err);
        return null;
      });
      const text = [kept.value as string | null, news].filter(Boolean).join('\n');
      if (news) this.repo.setPluginDocument(id, at, text, kept.version);
      return text;
    }));
    return notes.filter(Boolean);
  }

  notesDelivered(nodeId: string): void {
    this.repo.clearPluginDocuments(nodeId, NOTE_KEY);
  }

  // ---- their data ----

  private dataOf(id: string): PluginData {
    const check = (at: { projectId: string; nodeId: string | null }) => {
      const projectId = at.nodeId ? this.repo.getNode(at.nodeId, { includeDeleted: true })?.projectId : at.projectId;
      if (projectId !== at.projectId || !this.repo.enabledPlugins(at.projectId).includes(id)) throw new Error('This plugin is not used there.');
    };
    return {
      get: (at) => {
        check(at);
        return this.repo.getPluginDocument(id, at);
      },
      set: (at, value, version) => {
        check(at);
        const key = pluginKeySchema.safeParse(at.key);
        if (!key.success) throw new Error(`Not a key for a document: ${key.error.issues[0].message}`);
        if (JSON.stringify(value).length > MAX_PLUGIN_DOCUMENT) throw new Error('The document is too large (up to 1 MB).');
        return this.repo.setPluginDocument(id, at, value, version);
      },
    };
  }
}

/** The folders in `dir` that have a manifest (`api/` has none). */
function foldersIn(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => path.join(dir, name)).filter((f) => existsSync(path.join(f, PLUGIN_MANIFEST))).sort();
  } catch {
    return [];
  }
}

export function readManifest(folder: string): PluginManifest | { error: string } {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path.join(folder, PLUGIN_MANIFEST), 'utf8'));
  } catch (err) {
    return { error: existsSync(path.join(folder, PLUGIN_MANIFEST)) ? `Its ${PLUGIN_MANIFEST} can't be read: ${err instanceof Error ? err.message : String(err)}` : `There is no ${PLUGIN_MANIFEST} in this folder.` };
  }
  const parsed = pluginManifestSchema.safeParse(json);
  if (!parsed.success) return { error: `Its ${PLUGIN_MANIFEST} is not right: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'it'}: ${i.message}`).join('; ')}` };
  if (!parsed.data.server && !parsed.data.page) return { error: `Its ${PLUGIN_MANIFEST} names neither a "server" nor a "page".` };
  return parsed.data;
}

export function toolProblem(id: string, tools: Tool[]): string | null {
  const long = tools.find((t) => pluginToolName(id, t.name).length > MAX_TOOL_NAME);
  return long ? `The tool name "${pluginToolName(id, long.name)}" is too long (up to ${MAX_TOOL_NAME} characters).` : null;
}

/** What a call of a plugin's tool shows as its input: its short arguments, on one line. */
export function pluginInput(args: Record<string, unknown> | undefined): ToolCall['input'] {
  const text = !args || Object.keys(args).length === 0 ? '' : JSON.stringify(args);
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

/** A file of the plugin's page (`file`: relative to the page's folder), or null if there is no such file in it. */
export function pageFile(plugin: { manifest: PluginManifest; folder: string }, file: string): string | null {
  if (!plugin.manifest.page) return null;
  try {
    const page = path.join(plugin.folder, plugin.manifest.page);
    const root = realpathSync(path.dirname(page));
    const wanted = realpathSync(file ? path.join(root, file) : page);
    // Never outside the page's folder, also through a link in it.
    return wanted.startsWith(root + path.sep) && statSync(wanted).isFile() ? wanted : null;
  } catch {
    return null;
  }
}
