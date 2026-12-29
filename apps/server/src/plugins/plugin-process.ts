import { existsSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { PluginDocument, SavedPluginDocument } from '@harness/shared';
import { z } from 'zod/v4';
import { ChildTransport } from './child-transport.ts';

/** How much of what a plugin's program prints is kept. */
const LOG_CHARS = 4000;
const START_TIMEOUT_MS = 30_000;
const TOOL_TIMEOUT_MS = 10 * 60_000;
const NOTE_TIMEOUT_MS = 10_000;

/** Where a plugin's data is asked for: a node's, or (null) the project's. */
export interface DocumentPlace {
  projectId: string;
  nodeId: string | null;
  key: string;
}

/** The plugin's data, as its program reaches it. */
export interface PluginData {
  get(place: DocumentPlace): PluginDocument;
  set(place: DocumentPlace, value: unknown, version: number): SavedPluginDocument;
}

/** What a call tells the plugin about where it comes from (see plugins/api/plugin.ts). */
export interface CallContext {
  node: { id: string; title: string; status: string; parentIds: string[] };
  project: { id: string; name: string };
  asked: boolean;
}

const place = { projectId: z.string(), nodeId: z.string().nullable(), key: z.string() };
const getRequest = z.object({ method: z.literal('harness/storage.get'), params: z.object(place) });
const setRequest = z.object({ method: z.literal('harness/storage.set'), params: z.object({ ...place, value: z.unknown(), version: z.number() }) });
const noteResult = z.object({ note: z.string().nullable() });

/**
 * A plugin's program: its server module run by plugins/api/runner in a Node process of its own, so
 * it can be started and stopped while Harness runs and can't take it down.
 */
export class PluginProcess {
  readonly tools: Tool[];
  private readonly client: Client;
  private readonly log: { text: string };
  /** Why it ended, once it has. */
  ended: string | null = null;

  private constructor(client: Client, tools: Tool[], log: { text: string }) {
    this.client = client;
    this.tools = tools;
    this.log = log;
  }

  static async start(runner: string, module: string, data: PluginData, log: { text: string }): Promise<PluginProcess> {
    if (!existsSync(module)) throw new Error(`Its server module is missing: ${module}`);
    const transport = new ChildTransport([runner, module], path.dirname(module), (text) => (log.text = (log.text + text).slice(-LOG_CHARS)));
    const client = new Client({ name: 'harness', version: '1.0.0' });
    client.setRequestHandler(getRequest, ({ params }) => ({ ...data.get(params) }));
    client.setRequestHandler(setRequest, ({ params }) => ({ ...data.set(params, params.value ?? null, params.version) }));
    let started: PluginProcess | null = null;
    client.onclose = () => {
      if (started) started.ended = lastError(log.text) ?? 'It stopped.';
    };
    try {
      await client.connect(transport, { timeout: START_TIMEOUT_MS });
      const { tools } = await client.listTools();
      started = new PluginProcess(client, tools, log);
      return started;
    } catch (err) {
      await client.close().catch(() => {});
      throw new Error(lastError(log.text) ?? (err instanceof Error ? err.message : String(err)));
    }
  }

  get output(): string {
    return this.log.text;
  }

  async call(name: string, args: Record<string, unknown>, context: CallContext, signal: AbortSignal): Promise<{ text: string; isError: boolean }> {
    const result = await this.client.callTool({ name, arguments: args, _meta: { harness: context } }, undefined, { timeout: TOOL_TIMEOUT_MS, signal });
    const content = result.content as { type: string; text?: string }[];
    return { text: content.map((c) => c.text ?? '').join('\n'), isError: result.isError === true };
  }

  async note(context: CallContext): Promise<string | null> {
    const { note } = await this.client.request({ method: 'harness/note', params: { harness: context } } as never, noteResult, { timeout: NOTE_TIMEOUT_MS });
    return note?.trim() || null;
  }

  async stop(): Promise<void> {
    await this.client.close().catch(() => {});
  }
}

/** The line of a crash's output that says what went wrong ("Error: …"), not the stack below it. */
function lastError(output: string): string | null {
  return output.split('\n').findLast((line) => /^\w*Error\b.*: /.test(line.trim()))?.trim() ?? null;
}
