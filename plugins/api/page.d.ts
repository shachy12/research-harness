import type { PluginNode } from './plugin.ts';

export interface PageContext {
  /** The open node (null: none, only for plugins with project data). */
  node: PluginNode | null;
  project: { id: string; name: string };
  theme: 'light' | 'dark';
}

export interface PageStorage {
  get<T>(key: string): Promise<T | null>;
  /** Like the server module's `update`: `change` may run more than once. */
  update<T>(key: string, change: (current: T | null) => T): Promise<T>;
  /** Called with the document now and whenever it changes (also by the model). Returns a function that stops it. */
  watch<T>(key: string, listener: (value: T | null) => void): () => void;
}

export interface PageHarness {
  /** The node's data (plugins with scope "node"). */
  storage: PageStorage;
  projectStorage: PageStorage;
  /** Called with the context now and whenever it changes. Returns a function that stops it. */
  onContext(listener: (context: PageContext) => void): () => void;
}

export const harness: PageHarness;
