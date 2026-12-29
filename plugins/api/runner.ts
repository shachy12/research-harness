/**
 * Runs one plugin's server module in a process of its own: `node runner.ts <module>`. Harness talks
 * to it with MCP over stdin/stdout (so a plugin could later be any MCP server), plus three requests
 * of its own: `harness/note` (Harness asks for the plugin's note to the model) and
 * `harness/storage.get` / `harness/storage.set` (the plugin's data, kept by Harness).
 */
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { z } from 'zod/v4';
import type { Harness, Plugin, PluginTool, Storage } from './plugin.ts';

type CallContext = Pick<Harness, 'node' | 'project' | 'asked'>;
type Scope = { projectId: string; nodeId: string | null };

// stdout carries the protocol: what the plugin prints goes to its log instead.
console.log = console.info = console.debug = console.error;
// Harness is gone.
process.stdin.on('end', () => process.exit(0));

const noteRequest = z.object({ method: z.literal('harness/note'), params: z.object({ harness: z.unknown() }) });
const documentResult = z.object({ value: z.unknown(), version: z.number(), saved: z.boolean().optional() });

const module = (await import(pathToFileURL(process.argv[2]).href)) as { default?: Plugin };
const plugin = module.default;
if (!plugin || typeof plugin !== 'object') throw new Error('The plugin\'s server module has no default export (it should be { tools: { … } }).');

const validator = new AjvJsonSchemaValidator();
const tools = new Map<string, PluginTool & { check: ReturnType<typeof validator.getValidator> }>();
for (const [name, tool] of Object.entries(plugin.tools ?? {})) {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`The tool name "${name}" may only have letters, digits and "_".`);
  if (typeof tool.run !== 'function' || !tool.description) throw new Error(`The tool "${name}" needs a description and a run function.`);
  if (tool.input?.type !== 'object') throw new Error(`The tool "${name}" needs an input: a JSON Schema of type "object".`);
  // `this` stays the tool, so `run` may use it.
  tools.set(name, Object.assign(Object.create(tool) as PluginTool, { check: validator.getValidator(tool.input as never) }));
}

const server = new Server({ name: 'harness-plugin', version: '1.0.0' }, { capabilities: { tools: {} } });

const request = (method: string, params: Record<string, unknown>) =>
  server.request({ method, params } as never, documentResult);

function storage(scope: Scope, asked: boolean): Storage {
  return {
    async get<T>(key: string) {
      return (await request('harness/storage.get', { ...scope, key })).value as T | null;
    },
    async update<T>(key: string, change: (current: T | null) => T) {
      if (asked) throw new Error('Nothing can be saved while another node asks this one something.');
      let current = await request('harness/storage.get', { ...scope, key });
      for (;;) {
        const answer = await request('harness/storage.set', { ...scope, key, value: change(current.value as T | null), version: current.version });
        if (answer.saved) return answer.value as T;
        current = answer;
      }
    },
  };
}

function harnessFor(context: CallContext): Harness {
  return {
    ...context,
    storage: storage({ projectId: context.project.id, nodeId: context.node.id }, context.asked),
    projectStorage: storage({ projectId: context.project.id, nodeId: null }, context.asked),
  };
}

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: [...tools].map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: t.input,
    ...(t.readOnly ? { annotations: { readOnlyHint: true } } : {}),
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const answer = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], isError });
  const tool = tools.get(params.name);
  if (!tool) return answer(`There is no tool "${params.name}".`, true);
  const checked = tool.check(params.arguments ?? {});
  if (!checked.valid) return answer(`Wrong arguments: ${checked.errorMessage}`, true);
  try {
    return answer(String(await tool.run(checked.data, harnessFor(params._meta?.harness as CallContext))));
  } catch (err) {
    console.error(`[${params.name}]`, err);
    return answer(err instanceof Error ? err.message : String(err), true);
  }
});

server.setRequestHandler(noteRequest, async ({ params }) => ({
  note: (await plugin.note?.(harnessFor(params.harness as CallContext))) ?? null,
}));

await server.connect(new StdioServerTransport());
