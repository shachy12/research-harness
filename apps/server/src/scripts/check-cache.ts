/**
 * Live check that branches still share the prompt cache with the real Claude Code CLI.
 *   npm run check:cache -w @harness/server [-- <model>]     (default model: claude-haiku-4-5)
 *
 * Uses a little of your Claude usage limit (a few short replies over a ~15K-token conversation,
 * on Haiku by default), so it is not part of `npm test`. Run it after updating Claude Code or
 * changing how the provider starts the CLI. Exits with code 1 if a required check fails, 2 if it
 * stopped early (e.g. at the usage limit). Results so far (CLI 2.1.287, 2026-10-02): the
 * required checks pass on Haiku 4.5, Sonnet 5.5 and Opus 5.5. Without CLAUDE_CODE_TETHER_LIVE=false
 * (see `cliEnv`), Sonnet 5.5's forks and resumes read only the system prompt from the cache; if
 * these fail again, check whether that variable still exists in the CLI.
 *
 * It goes through ClaudeCodeProvider itself, with CLAUDE* variables set as if started from inside
 * Claude Code (they broke caching before; with HARNESS_ISOLATE_CLAUDE_ENV the provider removes them). Each node runs as in the
 * app: with its own editable copy (so siblings differ in --allowedTools) and the harness MCP tools,
 * served here by stand-ins.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { SYSTEM_PROMPT, branchStartNote } from '../dag/prompt.ts';
import type { SessionPlan } from '../dag/session.ts';
import { ClaudeCodeProvider, findClaudeExecutable } from '../llm/claude-code.ts';
import type { ReplyContext, TokenUsage } from '../llm/provider.ts';
import { type PluginTools, harnessMcpRoutes, standInTools } from '../tools/harness.ts';

const model = process.argv[2] ?? 'claude-haiku-4-5';
const workDir = mkdtempSync(path.join(tmpdir(), 'harness-cache-check-'));
Object.assign(process.env, { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'check-cache', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', HARNESS_ISOLATE_CLAUDE_ENV: '1' });
const provider = new ClaudeCodeProvider({ command: findClaudeExecutable(), model, effort: 'high' });

// The harness MCP server with stand-in tools: only its tool definitions matter here.
// A plugin's tool, offered from step 7 on.
let pluginOn = false;
let pluginCalls = 0;
const pluginTools: PluginTools = {
  list: async () => pluginOn ? [{ name: 'check_code', description: 'Gives the secret check code.', inputSchema: { type: 'object', properties: {} } }] : [],
  call: async (_node, _for, name) => (name === 'check_code' ? { text: `TOUCAN${++pluginCalls}`, isError: false } : null),
};
const mcpApp = new Hono().basePath('/api').route('/mcp', harnessMcpRoutes(standInTools(() => 'No answer (cache check).'), () => true, pluginTools));
const mcpServer = serve({ fetch: mcpApp.fetch, port: 0, hostname: '127.0.0.1' });
await new Promise((resolve) => mcpServer.once('listening', resolve));
const mcpBase = `http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/api/mcp`;

// A conversation long enough to be cached (Haiku caches from 4,096 tokens). Fresh each run, so
// nothing is left over from an earlier run.
const stamp = Date.now();
const filler = Array.from({ length: 600 }, (_, i) => `Note ${i} (${stamp}): the archive lists item ${i * 7} under shelf ${i % 53}.`).join('\n');

const NEW: SessionPlan = { mode: 'new', sessionId: null, preamble: null, transcript: [] };
const forkOf = (sessionId: string, title: string): SessionPlan => ({ mode: 'fork', sessionId, preamble: branchStartNote(title), transcript: [] });

/** A node's context as the app builds it: its own copy to edit, and its MCP endpoint. */
function contextOf(nodeId: string, message: string, session: SessionPlan): ReplyContext {
  const dir = path.join(workDir, '.harness', 'work', nodeId);
  mkdirSync(dir, { recursive: true });
  return { nodeId, workDir, message, session, request: { system: SYSTEM_PROMPT, turns: [] }, model, effort: null, edit: { dir }, mcpUrl: `${mcpBase}/${nodeId}` };
}

async function reply(nodeId: string, message: string, session: SessionPlan, query = '') {
  const ctx = contextOf(nodeId, message, session);
  ctx.mcpUrl += query;
  let usage: TokenUsage | null = null;
  let sessionId = '';
  let text = '';
  for await (const e of provider.streamReply(ctx, new AbortController().signal)) {
    if (e.type === 'usage') usage = e.usage;
    if (e.type === 'session') sessionId = e.sessionId;
    if (e.type === 'text') text += e.text;
  }
  if (!usage) throw new Error(`no usage reported for ${nodeId}`);
  return { usage, sessionId, text };
}

const total = (u: TokenUsage) => u.input + u.cacheRead + u.cacheWrite;
const describe = (u: TokenUsage) => `read ${u.cacheRead} from the cache, wrote ${u.cacheWrite}, uncached ${u.input}`;
let failed = false;
function check(required: boolean, label: string, ok: boolean, u: TokenUsage | string) {
  console.log(`${ok ? 'ok  ' : required ? 'FAIL' : 'note'}  ${label}: ${typeof u === 'string' ? u : describe(u)}`);
  if (required && !ok) failed = true;
}

console.log(`Claude Code prompt-cache check on ${model}\n`);
// A failure (e.g. the usage limit) ends the check with what was measured so far.
process.on('uncaughtException', (err) => {
  console.error(`\nStopped: ${err instanceof Error ? err.message : String(err)}`);
  provider.dispose();
  mcpServer.close();
  process.exit(2);
});

// 1. Inside one live process, the next turn reads the conversation from the cache.
const first = await reply('parent', `Read these notes, then just say "ready".\n\n${filler}`, NEW);
const second = await reply('parent', 'Say OK.', NEW);
check(true, 'next turn in the same process', second.usage.cacheRead >= 0.8 * total(first.usage), second.usage);
const parentSize = total(second.usage);
provider.release('parent'); // forking stops the parent's process, as the app does

// 2. Sibling branches started one after another: the later one reads what the earlier one wrote
//    (their first messages differ only after the shared history).
const a = await reply('branch-a', 'Which shelf holds item 70?', forkOf(first.sessionId, 'Shelf of item 70'));
const b = await reply('branch-b', 'Which shelf holds item 140?', forkOf(first.sessionId, 'Shelf of item 140'));
check(true, 'second sibling branch (started after the first)', b.usage.cacheRead >= 0.8 * parentSize, b.usage);
void a;

// 3. Sibling branches started at the same moment, as the fork dialog does: both read the
//    parent's cache.
const [c, d] = await Promise.all([
  reply('branch-c', 'Which shelf holds item 210?', forkOf(first.sessionId, 'Shelf of item 210')),
  reply('branch-d', 'Which shelf holds item 280?', forkOf(first.sessionId, 'Shelf of item 280')),
]);
check(true, 'sibling branches started together (first)', c.usage.cacheRead >= 0.8 * parentSize, c.usage);
check(true, 'sibling branches started together (second)', d.usage.cacheRead >= 0.8 * parentSize, d.usage);

// 4. The forked parent goes on, as the app does: in a copy of its session (`planSession`), so
//    the session its branches came from stays the fork point. The copy reads the cache.
const word = `PELICAN${stamp % 1000}`;
const goesOn = await reply('parent', `Remember this code word for later: ${word}. Reply with just "noted".`, { mode: 'fork', sessionId: first.sessionId, preamble: null, transcript: [] });
check(true, 'forked parent goes on in a copy of its session', goesOn.usage.cacheRead >= 0.8 * parentSize, goesOn.usage);
check(true, 'the copy is a new session', goesOn.sessionId !== '' && goesOn.sessionId !== first.sessionId, `${first.sessionId} -> ${goesOn.sessionId}`);
provider.release('parent');

// 5. A branch started from the fork point after that (e.g. a retry) doesn't see what the parent
//    said later; the parent, resumed in a new process (after an idle stop or Stop), does.
const late = await reply('branch-e', 'Was a code word mentioned anywhere in this conversation? Answer with the word, or NONE.', forkOf(first.sessionId, 'Code word'));
check(true, 'a later branch sees only the fork point', !late.text.includes(word), late.text.trim().slice(0, 80));
const resumed = await reply('parent', 'What was the code word? Answer with just the word.', { mode: 'resume', sessionId: goesOn.sessionId, preamble: null, transcript: [] });
check(true, 'parent resumed in a new process', resumed.usage.cacheRead >= 0.8 * parentSize, resumed.usage);
check(true, 'the resumed parent kept what it said after the fork', resumed.text.includes(word), resumed.text.trim().slice(0, 80));

// 6. ask_node: another node's question is answered by a throwaway fork of the parent's session,
//    which reads the parent's cache (same tools, though the edit tools aren't allowed there).
const asked = await provider.askNode(
  { ...contextOf('parent', 'Which shelf holds item 350? Answer in one line.', { mode: 'resume', sessionId: goesOn.sessionId, preamble: null, transcript: [] }), edit: null },
  new AbortController().signal,
);
if (!asked.usage) throw new Error('no usage reported for ask_node');
check(true, 'ask_node answered from the parent', asked.usage.cacheRead >= 0.8 * parentSize, asked.usage);

// 7. A plugin was enabled: the node's process is restarted (its MCP address changed) and has the
//    new tool. The tools come first in the prompt, so the conversation is read again once; the
//    next restart finds it in the cache.
pluginOn = true;
const plugged = await reply('parent', 'Call the check_code tool and answer with just the code it gives.', { mode: 'resume', sessionId: goesOn.sessionId, preamble: null, transcript: [] }, '?tools=1');
check(true, 'a new plugin\'s tool works in a resumed node', plugged.text.includes('TOUCAN1'), plugged.text.trim().slice(0, 80));
console.log(`note  the reply after enabling a plugin (two model calls, for the tool): ${describe(plugged.usage)}`);
provider.release('parent');
const after = await reply('parent', 'Say OK.', { mode: 'resume', sessionId: goesOn.sessionId, preamble: null, transcript: [] }, '?tools=1');
check(true, 'the reply after that, in a new process', after.usage.cacheRead >= 0.8 * parentSize, after.usage);

provider.dispose();
mcpServer.close();
console.log(failed ? '\nA required check failed: branches no longer share the prompt cache.' : '\nRequired checks passed.');
process.exit(failed ? 1 : 0);
