import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { type DagNode, type PluginDocument, type PluginManifest, type Project, MAX_PLUGIN_DOCUMENT, PLUGIN_MANIFEST, pluginKeySchema, pluginToolName } from '@harness/shared';
import { z } from 'zod/v4';
import type { Repository } from '../db/repository.ts';
import { type CallContext, type DocumentPlace, type PluginData, PluginProcess } from './plugin-process.ts';
import { type Plugins, pageFile, readManifest, toolProblem } from './plugins.ts';

// Making a plugin with Claude (experimental). The chat is a project of its own (`Project.pluginFor`)
// whose folder is the plugin's, with another system prompt and one more tool, check_plugin.

/** The system prompt of the projects that make a plugin. */
export function pluginPrompt({ reference, sourceUrl }: Pick<Plugins, 'reference' | 'sourceUrl'>): string {
  const at = (file: string) => path.join(reference, file);
  return `You make a plugin for Harness together with the user. Harness is an app for research with Claude, in which a project is a graph of conversations. A plugin adds a tab to a project (a web page) and tools for the models of its conversations.
The user says what they need. You design it with them, write it and test it, and they turn it on with a button under this conversation. They may not be a programmer: talk about what the plugin does, not about its code, unless they ask.

The project folder is the plugin's folder: plugin.json goes at its top.

What to read (you may read these files; don't change them):
- ${at('README.md')}: the guide to writing plugins. Read it before you write anything.
- ${at('api')}: what a plugin is given (plugin.ts for its tools, page.d.ts and page.js for its page).
- ${at('mindmap')}: the largest example, with packages and a build step (plugin.json, build.mjs, src/).
- ${sourceUrl}: the source code of Harness, only for what the guide doesn't answer.

How to work:
1. If something open would change what the plugin is (whose data it shows: each conversation's or the project's; what the user does in the tab; what the models can do with it), ask first, a few questions at once, each with the answer you suggest. Otherwise start.
2. Make the simplest thing that does the job: a server module and a page in plain JavaScript, no build step. Use packages only where writing it yourself would be much worse (a graph editor, complex charts). Then say which ones and why, and wait for the user's OK before you install anything; check that npm is there first. Harness installs nothing, so bundle them as the guide says, keep the built files in git and node_modules out of it.
3. Test with check_plugin after every change, with calls that use each tool, also with arguments that make no sense, until everything works. Don't call the plugin finished before that.
4. Neither you nor check_plugin can see the tab. Never say that it looks right or that clicking in it works: tell the user what to try there, and ask how it went.
5. Commit with git when a version works (a short message, no co-author line).
Once the plugin is turned on, the user's projects keep the version that was loaded: check_plugin with reload: true loads the new one. From then on there is real data in it: never change the plugin's id, and make a new version read what the old one saved.

What makes a good plugin:
- The page works in light and dark, in a narrow tab, and says what to do while there is nothing in it yet. It shows what the models change at once (storage.watch), and doesn't lose what the user is typing when that happens.
- Tool descriptions are short and say when to use the tool: every conversation of the project carries them in its prompt.
- A plugin can't fork, send messages, merge or use other plugins. If the user wants something that isn't possible, say so and suggest what comes closest.
- The server module is a program with the user's permissions. It touches files or the network only if that is what the plugin is for, and then you tell the user.

Notes in square brackets are from Harness. The tools for branches and the knowledge base are here as in every project; use them only if the user asks. Write Markdown, and be brief.`;
}

const checkInput = z.object({
  calls: z.array(z.object({ tool: z.string(), arguments: z.record(z.string(), z.unknown()).default({}) })).max(50).default([]),
  reload: z.boolean().default(false),
});

/** Listed for the nodes of the projects that make a plugin, next to the harness tools. */
export const CHECK_TOOL = {
  name: 'check_plugin',
  description: `Check the plugin in this project's folder: its plugin.json, that its program starts, its tools, and the files of its page (which is not opened). Its tools are then called as \`calls\` says, one after the other, with data that starts empty and is thrown away afterwards; the answer has what each returned and what was saved.
Once the plugin is turned on, reload: true also loads this version where it is in use, if the check finds nothing wrong.`,
  inputSchema: {
    type: 'object' as const,
    properties: {
      calls: {
        type: 'array',
        description: 'Calls to try, in order.',
        items: {
          type: 'object',
          properties: {
            tool: { type: 'string', description: 'The tool\'s name as in the server module, without the plugin id.' },
            arguments: { type: 'object', description: 'Its arguments.' },
          },
          required: ['tool'],
        },
      },
      reload: { type: 'boolean', description: 'Load this version where the plugin is turned on.' },
    },
  },
};

const CALL_TIMEOUT_MS = 60_000;
const MAX_SHOWN = 4000;
const short = (text: string) => (text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}… (${text.length} characters)` : text);

/** Data for trying a plugin's tools, forgotten afterwards. */
class ScratchData implements PluginData {
  readonly documents = new Map<string, PluginDocument>();
  private readonly name = (at: DocumentPlace) => `${at.nodeId ? 'storage' : 'projectStorage'} "${at.key}"`;

  get(at: DocumentPlace): PluginDocument {
    return this.documents.get(this.name(at)) ?? { value: null, version: 0 };
  }

  set(at: DocumentPlace, value: unknown, version: number) {
    const key = pluginKeySchema.safeParse(at.key);
    if (!key.success) throw new Error(`Not a key for a document: ${key.error.issues[0].message}`);
    if (JSON.stringify(value).length > MAX_PLUGIN_DOCUMENT) throw new Error('The document is too large (up to 1 MB).');
    const current = this.get(at);
    if (current.version !== version) return { ...current, saved: false };
    const saved = { value, version: version + 1 };
    this.documents.set(this.name(at), saved);
    return { ...saved, saved: true };
  }
}

const CONTEXT: CallContext = {
  node: { id: 'check', title: 'A conversation', status: 'open', parentIds: [] },
  project: { id: 'check', name: 'A project' },
  asked: false,
};

/** check_plugin: `dir` is the plugin as the calling node has it (the project folder, or its copy). */
export async function checkPlugin(
  { plugins, repo }: { plugins: Plugins; repo: Repository },
  { project, node, dir }: { project: Project; node: DagNode; dir: string },
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const input = checkInput.safeParse(args);
  if (!input.success) return { text: `Wrong arguments: ${input.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`, isError: true };

  const manifest = readManifest(dir);
  if ('error' in manifest) return { text: `${manifest.error} (looked in ${dir})`, isError: true };
  const problems: string[] = [];
  const parts: string[] = [];
  const { id } = manifest;
  const other = plugins.find(id);
  if (other && path.resolve(other.folder) !== path.resolve(project.folder ?? dir)) {
    problems.push(`Another plugin has the id "${id}" already (${other.folder}): choose another one.`);
  }

  if (manifest.server) {
    const tried = await tryServer(plugins.runner(), path.join(dir, manifest.server), id, input.data.calls, signal);
    problems.push(...tried.problems);
    parts.push(...tried.parts);
  } else if (input.data.calls.length) {
    problems.push(`${PLUGIN_MANIFEST} names no "server", so there are no tools to call.`);
  }
  if (manifest.page) problems.push(...(await pageProblems({ manifest, folder: dir })));

  const found = problems.length
    ? `Not right yet:\n${problems.map((p) => `- ${p}`).join('\n')}`
    : `Nothing wrong found${manifest.page ? ' (the page was not opened: only that its files are there and its scripts can be parsed)' : ''}.`;
  return { text: [found, ...parts, await nextStep()].filter(Boolean).join('\n\n'), isError: problems.length > 0 };

  async function nextStep(): Promise<string> {
    if (!node.direct) return 'This is your copy of the plugin. The user gets it once they press Apply in this conversation.';
    if (!repo.pluginInUse(id)) return problems.length ? '' : 'It is not turned on yet: the user does that with the button under this conversation.';
    if (!input.data!.reload) return 'It is turned on, with the version loaded last. Check with reload: true to load this one.';
    if (problems.length) return 'It was not reloaded: the version loaded last goes on.';
    const { toolsChanged } = await plugins.reload(id);
    return `Reloaded: this version is in use now.${toolsChanged ? ' Its tools changed, so each conversation of the projects that use it reads its history again once.' : ''}`;
  }
}

async function tryServer(runner: string, module: string, id: string, calls: { tool: string; arguments: Record<string, unknown> }[], signal: AbortSignal) {
  const problems: string[] = [];
  const parts: string[] = [];
  const data = new ScratchData();
  const log = { text: '' };
  const printed = () => (log.text.trim() ? [`Its program printed:\n${log.text.trim()}`] : []);
  let program: PluginProcess;
  try {
    program = await PluginProcess.start(runner, module, data, log);
  } catch (err) {
    return { problems: [`Its program does not start: ${err instanceof Error ? err.message : String(err)}`], parts: printed() };
  }
  try {
    const problem = toolProblem(id, program.tools);
    if (problem) problems.push(problem);
    parts.push(program.tools.length ? `Tools: ${program.tools.map((t: Tool) => pluginToolName(id, t.name) + (t.annotations?.readOnlyHint ? ' (read-only)' : '')).join(', ')}` : 'It has no tools.');
    const answers: string[] = [];
    for (const { tool, arguments: args } of calls) {
      const answer = await program.call(tool, args, CONTEXT, AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]))
        .catch((err: unknown) => ({ text: err instanceof Error ? err.message : String(err), isError: true }));
      answers.push(`${tool} ${JSON.stringify(args)}\n${answer.isError ? 'ERROR: ' : '→ '}${short(answer.text)}`);
      if (program.ended !== null) {
        problems.push(`Its program ended during ${tool}: ${program.ended}`);
        break;
      }
    }
    if (answers.length) parts.push(`Calls:\n${answers.join('\n')}`);
    if (program.ended === null) {
      const note = await program.note(CONTEXT).catch((err: unknown) => void problems.push(`note() failed: ${err instanceof Error ? err.message : String(err)}`));
      if (note) parts.push(`note() returned: ${short(note)}`);
    }
    if (data.documents.size) parts.push(`Saved at the end:\n${[...data.documents].map(([name, d]) => `${name}: ${short(JSON.stringify(d.value))}`).join('\n')}`);
    parts.push(...printed());
  } finally {
    await program.stop();
  }
  return { problems, parts };
}

/** What can be told about a page without opening it: missing files, scripts that can't be parsed. */
export async function pageProblems(plugin: { manifest: PluginManifest; folder: string }): Promise<string[]> {
  const page = plugin.manifest.page!;
  const file = pageFile(plugin, '');
  if (!file) return [`Its page is missing: ${page}`];
  const html = readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const problems: string[] = [];
  /** The file a relative address means; null: nothing to check, or a problem was noted. */
  const local = (url: string): string | null => {
    if (/^(data:|blob:|#)/i.test(url) || url === '/api/plugins/page.js') return null;
    if (/^([a-z][a-z0-9+.-]*:|\/)/i.test(url)) {
      problems.push(`${page} loads ${url}: a page can only load files next to it (and /api/plugins/page.js).`);
      return null;
    }
    const name = decodeURI(url.replace(/[?#].*$/, ''));
    const found = pageFile(plugin, name);
    if (!found) problems.push(`${page} loads ${url}, which is not there.`);
    return found;
  };
  const attribute = (tag: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag)?.slice(1).find((v) => v !== undefined);

  for (const [, tag, code] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const type = attribute(tag, 'type')?.toLowerCase() ?? '';
    if (type && type !== 'module' && !type.endsWith('javascript')) continue; // data, an import map
    const src = attribute(tag, 'src');
    const script = src === undefined ? null : local(src);
    if (src !== undefined && !script) continue;
    const error = await syntaxError(script ? readFileSync(script, 'utf8') : code, type === 'module');
    if (error) problems.push(`${script ? path.relative(path.dirname(file), script) : `A script in ${page}`} can't be parsed:\n${error}`);
  }
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const href = attribute(tag, 'href');
    if (href) local(href);
  }
  return problems;
}

/** Node's own words for what is wrong with a script, or null. Nothing of it runs. */
async function syntaxError(code: string, module: boolean): Promise<string | null> {
  const dir = mkdtempSync(path.join(tmpdir(), 'harness-check-'));
  const file = path.join(dir, module ? 'script.mjs' : 'script.cjs');
  try {
    writeFileSync(file, code);
    return await new Promise((resolve) => {
      const env = process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env;
      execFile(process.execPath, ['--check', file], { env, windowsHide: true, timeout: 30_000 }, (err, _out, stderr) => {
        // "<file>:12\n<the line>\n   ^^^\n\nSyntaxError: …\n    at …"
        resolve(err ? stderr.replace(/^.*script\.[cm]js:/m, 'line ').split(/\n\s+at |\n\nNode\.js/)[0].trim() || err.message : null);
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
