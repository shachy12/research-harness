import type { ToolCall } from './types.ts';

const TOOL_ACTIVITY: Record<string, string> = {
  web_search: 'Searching the web',
  web_fetch: 'Reading a web page',
  read_file: 'Reading',
  find_files: 'Looking through files',
  search_files: 'Searching files',
  edit_file: 'Editing',
  write_file: 'Writing',
  shell: 'Running',
  fork_branches: 'Proposing branches',
  ask_node: 'Asking',
  list_pages: 'Looking at the knowledge base',
  read_page: 'Reading the page',
  suggest_edit: 'Suggesting an edit to',
  suggest_page: 'Suggesting the page',
  suggest_move: 'Suggesting a move',
  suggest_folder: 'Suggesting the folder',
  check_plugin: 'Checking the plugin',
};

/** Tools that act on one local file, shown by its name. */
const FILE_TOOLS = new Set(['read_file', 'edit_file', 'write_file']);

/** A plugin's tool in words, or null for our own: `mindmap_add_ideas` → "mindmap: add ideas". */
export function pluginToolLabel(name: string): string | null {
  const end = name.indexOf('_');
  if (name in TOOL_ACTIVITY || end === -1) return null;
  return `${name.slice(0, end)}: ${name.slice(end + 1).replaceAll('_', ' ')}`;
}

/** What a running tool call means, for progress indicators: "Searching the web: BIKE parameters", "Reading main.tex", "Editing main.tex". */
export function toolActivity(call: ToolCall): string {
  const plugin = pluginToolLabel(call.name);
  if (plugin) return plugin;
  const what = TOOL_ACTIVITY[call.name] ?? 'Using a tool';
  if (FILE_TOOLS.has(call.name)) return `${what} ${call.input.split(/[\\/]/).pop()}`;
  if (call.name === 'ask_node') return `${what} "${call.node?.title || 'an earlier node'}"`;
  if (call.name === 'fork_branches' || call.name === 'check_plugin') return what;
  return call.input ? `${what}: ${call.input}` : what;
}

/** 0:42, 2:05, 1:02:10 */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
