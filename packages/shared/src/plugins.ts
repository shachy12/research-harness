import { z } from 'zod/v4';
import { effortField, modelField } from './schemas.ts';

// Plugins (see plugins/README.md): a folder with a plugin.json, loaded while Harness runs. Each has
// data (kept by Harness), a tab (a web page) and tools for the model (a program of its own).

/** The file that makes a folder a plugin. */
export const PLUGIN_MANIFEST = 'plugin.json';

export const pluginIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,23}$/, 'lower-case letters, digits and "-", 2 to 24 characters');

const relativeFile = z.string().min(1).refine((p) => !/^[/\\]|^[A-Za-z]:|(^|[/\\])\.\.([/\\]|$)/.test(p), 'a path inside the plugin folder');

export const pluginManifestSchema = z.object({
  id: pluginIdSchema,
  name: z.string().trim().min(1).max(40),
  description: z.string().trim().max(500).default(''),
  version: z.string().max(30).default('0.0.0'),
  /** An emoji for its tab. */
  icon: z.string().max(8).default('🧩'),
  /** Whose data its tab shows: the open node's, or the project's. */
  scope: z.enum(['node', 'project']),
  /** The module with its tools (default export: a Plugin, see plugins/api/plugin.ts). */
  server: relativeFile.optional(),
  /** The web page shown in its tab. */
  page: relativeFile.optional(),
});
export type PluginManifest = z.infer<typeof pluginManifestSchema>;

/** A plugin as the app lists it for one project. */
export interface PluginInfo extends PluginManifest {
  enabled: boolean;
  /** `builtin`: comes with Harness; `installed`: in the data folder's plugins/; `linked`: a folder the user added. */
  source: 'builtin' | 'installed' | 'linked';
  folder: string;
  /** Its program: not needed yet, running, or why it doesn't run. */
  state: 'stopped' | 'running' | 'failed';
  error: string | null;
  /** The end of what its program printed. */
  log: string;
  /** Changes when its page should be loaded again (Reload). */
  revision: number;
  /** Where it is made with Claude (`Project.pluginFor`), or null. */
  chat: PluginChat | null;
}

export interface PluginChat {
  projectId: string;
  nodeId: string;
}

/** A folder that can't be used as a plugin. */
export interface BrokenPlugin {
  folder: string;
  error: string;
  linked: boolean;
}

export interface PluginsResponse {
  plugins: PluginInfo[];
  broken: BrokenPlugin[];
  /** Where plugin folders can be put. */
  folder: string;
}

export const enablePluginSchema = z.object({ enabled: z.boolean() });
export const linkPluginSchema = z.object({ folder: z.string().trim().min(1) });
/** Start a chat in which Claude makes a plugin. `prompt`: what it should do, the chat's first message. */
export const createPluginSchema = z.object({
  name: z.string().trim().min(1, 'Name the plugin').max(40),
  prompt: z.string().trim().min(1, 'Say what the plugin should do'),
  model: modelField.optional(),
  effort: effortField.optional(),
});
export type CreatePluginBody = z.infer<typeof createPluginSchema>;

/** One JSON document of a plugin. `version` 0: there is none yet (then `value` is null). */
export interface PluginDocument {
  value: unknown;
  version: number;
}

export const pluginKeySchema = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/, 'letters, digits, "_", "." and "-", up to 64');
export const MAX_PLUGIN_DOCUMENT = 1_000_000;

/** `version`: the one the change was made to; a document that changed since is not overwritten. */
export const savePluginDocumentSchema = z.object({ value: z.unknown(), version: z.number().int().min(0) });
/** The document as it is now: the saved one, or if `saved` is false the one that was there instead. */
export interface SavedPluginDocument extends PluginDocument {
  saved: boolean;
}

/** The most a plugin tool's full name may have: with `mcp__harness__` in front, 64 characters. */
export const MAX_TOOL_NAME = 50;

/** A plugin tool as the model sees it: `mindmap_add`. An id has no "_", so the first one ends it. */
export const pluginToolName = (pluginId: string, tool: string) => `${pluginId}_${tool}`;
