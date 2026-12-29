/**
 * What a plugin's server module exports, and what Harness gives it. Types only: a plugin needs
 * nothing from here at run time.
 *
 *   import type { Plugin } from '@harness/plugin-api'   // or a copy of this file
 *   export default { tools: { … } } satisfies Plugin
 */
export interface Plugin {
  /** Tools for the model, by name (letters, digits, "_"). It sees them as `<plugin id>_<name>`. */
  tools?: Record<string, PluginTool>;
  /**
   * Text to put in front of the user's next message (e.g. what they changed in the tab since the
   * model last looked), or null. Asked once before each reply of a node; Harness makes sure what it
   * returned reaches the model, also if that reply fails.
   */
  note?(harness: Harness): Promise<string | null> | string | null;
}

export interface PluginTool {
  description: string;
  /** JSON Schema of the arguments (an object). They are checked before `run`. */
  input: { type: 'object'; properties?: Record<string, unknown>; required?: string[]; [key: string]: unknown };
  /**
   * The tool changes nothing. Other tools only work while the node writes a reply to the user, not
   * when another node asks it something.
   */
  readOnly?: boolean;
  /** The text the model gets. Throw an Error to tell it what went wrong. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the plugin knows its own arguments
  run(args: any, harness: Harness): Promise<string> | string;
}

/** The node a call comes from, and the plugin's data. */
export interface Harness {
  node: PluginNode;
  project: { id: string; name: string };
  /** Another node is asking this one something: it will forget the answer, and nothing can be saved. */
  asked: boolean;
  /** This node's data. A branch starts with a copy of its parent's; a merged node starts empty. */
  storage: Storage;
  /** Data shared by the whole project. */
  projectStorage: Storage;
}

export interface PluginNode {
  id: string;
  title: string;
  status: 'open' | 'frozen' | 'finished';
  parentIds: string[];
}

/** JSON documents by key. */
export interface Storage {
  /** null: nothing saved yet. */
  get<T>(key: string): Promise<T | null>;
  /**
   * Change a document. `change` gets what is there now and returns the new value; it runs again if
   * the document was changed meanwhile (by the user in the tab, or another call), so it must only
   * compute. Returns what was saved.
   */
  update<T>(key: string, change: (current: T | null) => T): Promise<T>;
}
