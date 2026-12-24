import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SessionPlan } from '../dag/session.ts';
import { ClaudeCodeProvider, absoluteRule, cliEnv, findClaudeExecutable, mapEvent, newTurnState, parseSearchLinks, toolArgs } from './claude-code.ts';
import { KNOWN_MODELS } from './claude-models.ts';
import type { ReplyContext, ReplyEvent } from './provider.ts';

const FAKE_CLI = path.join(import.meta.dirname, 'fake-claude.mjs');
/** The session id the fake CLI reports for a tag ('new', or 'f' + the forked session's id). */
const fakeSessionId = (tag: string) => `00000000-0000-4000-8000-${Buffer.from(tag).toString('hex').slice(0, 12).padStart(12, '0')}`;

let dir: string;
let logFile: string;
let provider: ClaudeCodeProvider;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'harness-cc-'));
  logFile = path.join(dir, 'calls.jsonl');
  process.env.FAKE_CLAUDE_LOG = logFile;
  provider = new ClaudeCodeProvider({ command: process.execPath, prefixArgs: [FAKE_CLI], model: 'claude-opus-5-5', effort: 'high' });
});

afterEach(() => provider.dispose());

const log = () =>
  readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as { argv?: string[]; cwd?: string; message?: string; prompt?: string });

const ctx = (message: string, session: SessionPlan, nodeId = 'n1'): ReplyContext => ({
  nodeId,
  workDir: dir,
  message,
  session,
  request: { system: '', turns: [] },
  model: null,
  effort: null,
  edit: null,
  mcpUrl: null,
});

const NEW: SessionPlan = { mode: 'new', sessionId: null, preamble: null, transcript: [] };

async function collect(events: AsyncIterable<ReplyEvent>): Promise<ReplyEvent[]> {
  const all: ReplyEvent[] = [];
  for await (const e of events) all.push(e);
  return all;
}

const replyText = (events: ReplyEvent[]) =>
  events.flatMap((e) => (e.type === 'text' ? [e.text] : [])).join('');

describe('ClaudeCodeProvider', () => {
  it('streams a reply and reports the session id', async () => {
    const events = await collect(provider.streamReply(ctx('hello', NEW), new AbortController().signal));
    expect(events[0]).toEqual({ type: 'session', sessionId: fakeSessionId('new') });
    expect(events).toContainEqual({ type: 'thinking' });
    expect(replyText(events)).toBe('echo: hello');
  });

  it("runs in the project's working folder; only web tools are pre-approved", async () => {
    await collect(provider.streamReply(ctx('hello', NEW), new AbortController().signal));
    const [start] = log();
    expect(path.resolve(start.cwd!)).toBe(path.resolve(dir));
    expect(start.argv).toEqual(expect.arrayContaining(['--tools', 'WebSearch,WebFetch,Read,Glob,Grep']));
    expect(start.argv).toEqual(expect.arrayContaining(['--allowedTools', 'WebSearch,WebFetch']));
  });

  it("with file editing, adds Edit/Write (only inside the node's copy) and Bash", async () => {
    const signal = new AbortController().signal;
    const edit = { dir: path.join(dir, '.harness', 'work', 'abcd1234') };
    await collect(provider.streamReply({ ...ctx('first', NEW), edit }, signal));
    await collect(provider.streamReply({ ...ctx('second', NEW), edit }, signal)); // same process
    const starts = log().filter((e) => e.argv).map((e) => e.argv!);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toEqual(expect.arrayContaining(['--tools', 'WebSearch,WebFetch,Read,Glob,Grep,Edit,Write,Bash']));
    // Relative and absolute rules: the CLI may move its working folder into the copy after a `cd`.
    const allowed = `WebSearch,WebFetch,Edit(.harness/work/abcd1234/**),Edit(${absoluteRule(edit.dir)}/**),Read(${absoluteRule(dir)}/**),Bash`;
    expect(starts[0]).toEqual(expect.arrayContaining(['--allowedTools', allowed]));
    expect(() => toolArgs(dir, { dir: path.dirname(dir) })).toThrow(/inside the project folder/);
  });

  it('a node working in the project folder edits anywhere in it except Harness\'s own folder', () => {
    const flag = (list: string[], name: string) => list[list.indexOf(name) + 1];
    const args = toolArgs(dir, { dir });
    expect(flag(args, '--tools')).toBe('WebSearch,WebFetch,Read,Glob,Grep,Edit,Write,Bash');
    expect(flag(args, '--allowedTools')).toBe(`WebSearch,WebFetch,Edit(./**),Edit(${absoluteRule(dir)}/**),Read(${absoluteRule(dir)}/**),Bash`);
    expect(flag(args, '--disallowedTools')).toBe(`Edit(./.harness/**),Edit(${absoluteRule(path.join(dir, '.harness'))}/**)`);
    // The same tool list as a copy's, so the prompt cache carries over between the two.
    expect(flag(args, '--tools')).toBe(flag(toolArgs(dir, { dir: path.join(dir, 'copy') }), '--tools'));
  });

  it('writes absolute permission rules in the form the CLI matches', () => {
    if (process.platform === 'win32') {
      expect(absoluteRule('C:\\Users\\Me\\GPU OS\\.harness\\work\\ab')).toBe('//c/Users/Me/GPU OS/.harness/work/ab');
    } else {
      expect(absoluteRule('/home/me/GPU OS/.harness/work/ab')).toBe('//home/me/GPU OS/.harness/work/ab');
    }
  });

  it('reports shell commands with the end of their output', async () => {
    const events = await collect(provider.streamReply(ctx('compile the thesis', NEW), new AbortController().signal));
    const call = events.flatMap((e) => (e.type === 'tool' ? [e.call] : [])).at(-1)!;
    expect(call).toMatchObject({ name: 'shell', input: 'latexmk -pdf main.tex', status: 'done' });
    expect(call.output).toMatch(/^….*Output written on main\.pdf$/s);
    expect(call.output!.length).toBe(4001);
  });

  it('reports file reads as tool calls', async () => {
    const events = await collect(provider.streamReply(ctx('see the attached paper', NEW), new AbortController().signal));
    const calls = events.flatMap((e) => (e.type === 'tool' ? [e.call] : []));
    expect(calls.at(-1)).toMatchObject({ name: 'read_file', input: 'C:\\p\\.harness\\uploads\\paper.pdf', status: 'done', results: [] });
  });

  it("passes the node's model and effort, and restarts the process (resuming) when they change", async () => {
    const signal = new AbortController().signal;
    const first = await collect(provider.streamReply({ ...ctx('first', NEW), model: 'claude-sonnet-5-5', effort: 'low' }, signal));
    expect(first).toContainEqual({ type: 'model', model: 'claude-sonnet-5-5' });
    // Same settings: the running process answers.
    await collect(provider.streamReply({ ...ctx('second', NEW), model: 'claude-sonnet-5-5', effort: 'low' }, signal));
    const resume: SessionPlan = { mode: 'resume', sessionId: 'new-session', preamble: null, transcript: [] };
    await collect(provider.streamReply({ ...ctx('third', resume), model: 'claude-opus-5-5', effort: 'max' }, signal));

    const starts = log().filter((e) => e.argv).map((e) => e.argv!);
    expect(starts).toHaveLength(2);
    expect(starts[0]).toEqual(expect.arrayContaining(['--model', 'claude-sonnet-5-5', '--effort', 'low']));
    expect(starts[1]).toEqual(expect.arrayContaining(['--resume', 'new-session', '--model', 'claude-opus-5-5', '--effort', 'max']));
    expect(log().filter((e) => e.message).map((e) => e.message)).toEqual(['first', 'second', 'third']);
  });

  it('uses the default model and effort for nodes without their own, and no effort for Haiku', async () => {
    provider = new ClaudeCodeProvider({ command: process.execPath, prefixArgs: [FAKE_CLI], model: 'claude-opus-5-5', effort: 'high' });
    const signal = new AbortController().signal;
    await collect(provider.streamReply(ctx('a', NEW, 'n1'), signal));
    await collect(provider.streamReply({ ...ctx('b', NEW, 'n2'), model: 'claude-haiku-4-5' }, signal));
    const [a, b] = log().filter((e) => e.argv).map((e) => e.argv!);
    expect(a).toEqual(expect.arrayContaining(['--model', 'claude-opus-5-5', '--effort', 'high']));
    expect(b).toEqual(expect.arrayContaining(['--model', 'claude-haiku-4-5']));
    expect(b).not.toContain('--effort');
  });

  // The prompt cache only works across branches if their requests start identically. Two things
  // broke that before (measured 2026-10-02): CLAUDE* variables leaking in from a parent Claude Code
  // session, and any difference in the flags. scripts/check-cache.ts checks the real CLI.
  describe('keeps forks cacheable', () => {
    it('never passes a parent Claude Code session\'s CLAUDE* variables to the CLI', async () => {
      const saved = { ...process.env };
      Object.assign(process.env, { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'parent', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_EFFORT: 'medium', HARNESS_ISOLATE_CLAUDE_ENV: '1' });
      try {
        await collect(provider.streamReply(ctx('hello', NEW), new AbortController().signal));
      } finally {
        for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
        Object.assign(process.env, saved);
      }
      const [start] = log() as { claudeEnv?: string[] }[];
      expect(start.claudeEnv).toEqual(['CLAUDE_CODE_TETHER_LIVE']);
    });

    it('starts sibling branches with the same flags and session, so their prompts share a prefix', async () => {
      const signal = new AbortController().signal;
      const fork = (title: string): SessionPlan => ({ mode: 'fork', sessionId: 'parent-session', preamble: `[Branch ${title}]`, transcript: [] });
      const settings = { model: 'claude-sonnet-5-5', effort: 'high' } as const;
      await collect(provider.streamReply({ ...ctx('question A', fork('A'), 'a'), ...settings }, signal));
      await collect(provider.streamReply({ ...ctx('question B', fork('B'), 'b'), ...settings }, signal));
      const [a, b] = log().filter((e) => e.argv).map((e) => e.argv!);
      expect(a).toEqual(b);
      expect(a).toEqual(expect.arrayContaining(['--resume', 'parent-session', '--fork-session']));
    });

    it('reports the reply\'s cache use', async () => {
      const events = await collect(provider.streamReply(ctx('hello', NEW), new AbortController().signal));
      expect(events).toContainEqual({ type: 'usage', usage: { input: 3, cacheRead: 100, cacheWrite: 20 } });
    });
  });

  it('offers HARNESS_MODELS ids and the default model next to the built-in ones, once each', async () => {
    const p = new ClaudeCodeProvider({ command: 'x', model: 'bedrock-a', effort: 'low', extraModels: ['bedrock-b', 'bedrock-a', 'claude-opus-5-5'] });
    const ids = (await p.models()).models.map((m) => m.id);
    expect(ids).toEqual(['bedrock-a', 'bedrock-b', ...KNOWN_MODELS.map((m) => m.id)]);
  });

  it('passes the environment through unchanged by default', () => {
    const env = { PATH: 'p', CLAUDECODE: '1', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9', AWS_REGION: 'us-east-1' };
    expect(cliEnv(env)).toEqual({ ...env, CLAUDE_CODE_TETHER_LIVE: 'false' });
  });

  describe('with HARNESS_ISOLATE_CLAUDE_ENV', () => {
    it('removes the variables a parent Claude Code session sets', () => {
      expect(cliEnv({ HARNESS_ISOLATE_CLAUDE_ENV: '1', PATH: 'p', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_EFFORT: 'medium', CLAUDE_CONFIG_DIR: 'c', ANTHROPIC_API_KEY: 'k' }))
        .toEqual({ HARNESS_ISOLATE_CLAUDE_ENV: '1', PATH: 'p', CLAUDE_CONFIG_DIR: 'c', ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_TETHER_LIVE: 'false' });
    });

    it('keeps the variables that point the CLI at Bedrock, Vertex or Foundry', () => {
      const env = { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', CLAUDE_CODE_USE_VERTEX: '1', AWS_REGION: 'us-east-1' };
      expect(cliEnv({ HARNESS_ISOLATE_CLAUDE_ENV: '1', ...env })).toMatchObject(env);
    });
  });

  it('turns off the CLI\'s Message Threads, which keep forks and resumes from reading the cache', () => {
    expect(cliEnv({ CLAUDE_CODE_TETHER_LIVE: 'true' }).CLAUDE_CODE_TETHER_LIVE).toBe('false');
  });

  it('keeps one process per node across messages', async () => {
    const signal = new AbortController().signal;
    await collect(provider.streamReply(ctx('first', NEW), signal));
    await collect(provider.streamReply(ctx('second', NEW), signal));
    const entries = log();
    expect(entries.filter((e) => e.argv)).toHaveLength(1); // started once
    expect(entries.filter((e) => e.message).map((e) => e.message)).toEqual(['first', 'second']);
  });

  it('forks the source session and sends the preamble with the first message', async () => {
    const plan: SessionPlan = { mode: 'fork', sessionId: 'S0', preamble: '[branch note]', transcript: [] };
    const events = await collect(provider.streamReply(ctx('question', plan), new AbortController().signal));
    expect(events[0]).toEqual({ type: 'session', sessionId: fakeSessionId('fS0') });

    const [start, first] = log();
    expect(start.argv).toEqual(expect.arrayContaining(['--resume', 'S0', '--fork-session']));
    expect(start.argv).toEqual(expect.arrayContaining(['--tools', 'WebSearch,WebFetch']));
    expect(first.message).toBe('[branch note]\n\nquestion');
  });

  it('resumes an existing session and sends only the message', async () => {
    const plan: SessionPlan = { mode: 'resume', sessionId: 'S1', preamble: null, transcript: [] };
    await collect(provider.streamReply(ctx('again', plan), new AbortController().signal));
    const [start, first] = log();
    expect(start.argv).toEqual(expect.arrayContaining(['--resume', 'S1']));
    expect(start.argv).not.toContain('--fork-session');
    expect(first.message).toBe('again');
  });

  it('reports web searches as tool calls with their result links', async () => {
    const events = await collect(provider.streamReply(ctx('please search', NEW), new AbortController().signal));
    const calls = events.flatMap((e) => (e.type === 'tool' ? [e.call] : []));
    expect(calls.map((c) => c.status)).toEqual(['running', 'done']);
    expect(calls[1]).toMatchObject({ name: 'web_search', input: 'q', results: [{ title: 'Doc [1]', url: 'https://example.org/a' }] });
  });

  it('fails the reply if the process dies, and starts a fresh one next time', async () => {
    const signal = new AbortController().signal;
    await expect(collect(provider.streamReply(ctx('crash now', NEW), signal))).rejects.toThrow(/stopped unexpectedly/);
    const events = await collect(provider.streamReply(ctx('ok', NEW), signal));
    expect(replyText(events)).toBe('echo: ok');
    expect(log().filter((e) => e.argv)).toHaveLength(2);
  });

  it("shows the CLI's own reason when a run fails before the model answers", async () => {
    await expect(collect(provider.streamReply(ctx('no-session', NEW), new AbortController().signal))).rejects.toThrow('No conversation found');
  });

  it('knows which sessions Claude Code still has', () => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = dir;
    try {
      const id = fakeSessionId('new');
      expect(provider.hasSession(id, dir)).toBe(false);
      mkdirSync(path.join(dir, 'projects', 'x'), { recursive: true });
      writeFileSync(path.join(dir, 'projects', 'x', `${id}.jsonl`), '{}');
      expect(provider.hasSession(id, dir)).toBe(true);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    }
  });

  it('explains a reached usage limit, with its reset time, and starts fresh next time', async () => {
    const signal = new AbortController().signal;
    const events: ReplyEvent[] = [];
    const failed = (async () => {
      for await (const e of provider.streamReply(ctx('hit-limit please', NEW), signal)) events.push(e);
    })();
    await expect(failed).rejects.toMatchObject({
      kind: 'usage_limit',
      resetsAt: new Date(1790000000 * 1000).toISOString(),
      message: expect.stringContaining("You've hit your limit"),
    });
    expect(events).toContainEqual({
      type: 'limit',
      limit: { status: 'reached', resetsAt: new Date(1790000000 * 1000).toISOString(), limitType: 'five_hour', utilization: 1 },
    });
    await collect(provider.streamReply(ctx('ok', NEW), signal));
    expect(log().filter((e) => e.argv)).toHaveLength(2); // the failed process was not reused
  });

  it('passes on a warning when close to the limit, with how much is used', async () => {
    const events = await collect(provider.streamReply(ctx('warn me', NEW), new AbortController().signal));
    expect(events).toContainEqual({
      type: 'limit',
      limit: { status: 'warning', resetsAt: new Date(1790000000 * 1000).toISOString(), limitType: 'seven_day', utilization: 0.25 },
    });
    expect(replyText(events)).toBe('echo: warn me');
  });

  it('explains a usage limit when drafting a result', async () => {
    const plan: SessionPlan = { mode: 'resume', sessionId: 'SA', preamble: null, transcript: [] };
    await expect(provider.draftResult(ctx('hit-limit', plan), new AbortController().signal)).rejects.toMatchObject({ kind: 'usage_limit' });
  });

  it('suggests a title with a small model, without tools or a saved session', async () => {
    const title = await provider.suggestTitle({ prompt: 'Compare A and B', reply: 'A is…', workDir: dir }, new AbortController().signal);
    expect(title).toBe('"Fake Title."'); // cleaned up by the caller
    const [run] = log();
    expect(run.argv).toEqual(expect.arrayContaining(['--model', 'haiku', '--no-session-persistence', '--tools', '']));
    expect(run.prompt).toContain('Compare A and B');
  });

  it('drafts a result in a throwaway fork', async () => {
    const plan: SessionPlan = { mode: 'resume', sessionId: 'SA', preamble: null, transcript: [] };
    const result = await provider.draftResult(ctx('write the result', plan), new AbortController().signal);
    expect(result.findings).toBe('drafted by fake');

    const [run] = log();
    expect(run.argv).toEqual(expect.arrayContaining(['--resume', 'SA', '--fork-session', '--no-session-persistence', '--json-schema']));
    expect(run.prompt).toBe('write the result');
  });

  describe('harness MCP tools', () => {
    const url = (node: string) => `http://127.0.0.1:8787/api/mcp/${node}`;
    const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

    it('connects each node to its own endpoint, with the tools pre-approved and never deferred', () => {
      const args = toolArgs(dir, null, url('a'));
      expect(JSON.parse(flag(args, '--mcp-config'))).toEqual({
        mcpServers: { harness: { type: 'http', url: url('a'), timeout: 30 * 60_000, alwaysLoad: true } },
      });
      expect(flag(args, '--allowedTools').split(',')).toContain('mcp__harness');
      expect(toolArgs(dir, { dir: path.join(dir, 'copy') }, url('a'))).toContain('--mcp-config');
      expect(toolArgs(dir, null)).not.toContain('--mcp-config');
    });

    it('siblings differ only in the URL, which the model never sees', () => {
      const a = toolArgs(dir, null, url('a'));
      const b = toolArgs(dir, null, url('b'));
      expect(a.map((x) => x.replace(url('a'), 'URL'))).toEqual(b.map((x) => x.replace(url('b'), 'URL')));
    });

    it('shows ask_node calls with the asked node and its answer, and proposals with their titles', () => {
      const state = newTurnState();
      const ask = { type: 'tool_use', id: 't1', name: 'mcp__harness__ask_node', input: { nodeId: 'abc', question: 'Which bound?' } };
      expect(mapEvent({ type: 'assistant', message: { content: [ask] } }, state)).toEqual([
        { type: 'tool', call: { id: 't1', name: 'ask_node', input: 'Which bound?', status: 'running', results: [], node: { id: 'abc', title: '' } } },
      ]);
      const answer = { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'The 2^128 bound.' }] };
      expect(mapEvent({ type: 'user', message: { content: [answer] } }, state)[0]).toMatchObject({
        call: { name: 'ask_node', status: 'done', output: 'The 2^128 bound.' },
      });

      const fork = { type: 'tool_use', id: 't2', name: 'mcp__harness__fork_branches', input: { branches: [{ title: 'X', prompt: 'Do X' }, { prompt: 'Do Y\nin detail' }] } };
      expect(mapEvent({ type: 'assistant', message: { content: [fork] } }, state)[0]).toMatchObject({
        call: { name: 'fork_branches', input: 'X · Do Y' },
      });
    });

    it('answers a question in a throwaway fork of the node, with the same tools so it reads the cache', async () => {
      const plan: SessionPlan = { mode: 'resume', sessionId: 'SA', preamble: null, transcript: [] };
      const { answer, usage } = await provider.askNode({ ...ctx('the question', plan, 'asked'), mcpUrl: url('asked') }, new AbortController().signal);
      expect(answer).toBe('answer: the question');
      expect(usage).toEqual({ input: 5, cacheRead: 900, cacheWrite: 10 });

      const [run] = log();
      expect(run.argv).toEqual(expect.arrayContaining(['--resume', 'SA', '--fork-session', '--no-session-persistence', '--mcp-config']));
      expect(run.argv).not.toContain('--json-schema');
      // The edit tools are listed like in the node's replies, but not allowed.
      expect(flag(run.argv!, '--tools')).toBe(flag(toolArgs(dir, { dir: path.join(dir, 'copy') }), '--tools'));
      expect(flag(run.argv!, '--allowedTools')).toBe('WebSearch,WebFetch,mcp__harness');
    });
  });
});

describe('parseSearchLinks', () => {
  it('extracts the links list, even with brackets in titles', () => {
    const text = 'Links: [{"title":"A [x]","url":"https://a"},{"title":"B","url":"https://b"}]\n\nmore';
    expect(parseSearchLinks(text)).toEqual([
      { title: 'A [x]', url: 'https://a' },
      { title: 'B', url: 'https://b' },
    ]);
  });

  it('returns nothing when there is no list', () => {
    expect(parseSearchLinks('no links here')).toEqual([]);
  });
});

describe('a missing CLI', () => {
  it('says how to fix it', async () => {
    const missing = new ClaudeCodeProvider({ command: '/nonexistent/claude', model: 'claude-opus-5-5', effort: 'high' });
    await expect(missing.suggestTitle({ prompt: 'hi', reply: 'hello', workDir: tmpdir() }, new AbortController().signal)).rejects.toThrow(/HARNESS_CLAUDE_PATH/);
  });
});

describe('findClaudeExecutable', () => {
  it('prefers HARNESS_CLAUDE_PATH', () => {
    expect(findClaudeExecutable({ HARNESS_CLAUDE_PATH: '/x/claude', HOME: '/nowhere' }, 'linux')).toBe('/x/claude');
  });

  it('finds the native install in ~/.local/bin on macOS and Linux (not on PATH when started from a launcher)', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'harness-home-'));
    mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    writeFileSync(path.join(home, '.local', 'bin', 'claude'), '');
    for (const platform of ['linux', 'darwin'] as const) {
      expect(findClaudeExecutable({ HOME: home }, platform)).toBe(path.join(home, '.local', 'bin', 'claude'));
    }
  });

  it('falls back to `claude` on PATH', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'harness-home-'));
    expect(findClaudeExecutable({ HOME: home }, 'win32')).toBe('claude');
  });
});
