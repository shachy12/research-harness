import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { type BranchResult, type Effort, type ModelOption, type ToolCall, MANAGED_DIR, branchResultSchema } from '@harness/shared';
import { z } from 'zod/v4';
import { type SessionPlan, firstMessage } from '../dag/session.ts';
import { ALL_EFFORTS, KNOWN_MODELS, listModels, mergeModels } from './claude-models.ts';
import { classifyError, toIsoTime } from './errors.ts';
import { dockerEnv, runDocker } from '../sandbox/docker.ts';
import { SESSION_ID, mountSpec } from '../sandbox/paths.ts';
import { CONTAINER_HOME } from '../sandbox/service.ts';
import { copySessionBack, copySessionIn, findSession, hostClaudeDir } from '../sandbox/sessions.ts';
import { pluginInput } from '../plugins/plugins.ts';
import { STUB_DIR, stubMcpConfig } from '../sandbox/stub.ts';
import type { LLMProvider, ModelCatalog, ReplyContext, ReplyEvent, SandboxRun, TokenUsage } from './provider.ts';
import { TITLE_SYSTEM_PROMPT, titleRequest } from './title.ts';

/**
 * Runs the Claude Code CLI in the background with the user's own Claude login.
 *
 * Each node you chat in gets one long-lived `claude -p` process in stream-json mode: messages are
 * written to its stdin as JSON lines, replies stream back on stdout, and the process stays alive
 * between messages (stopped after a while idle, or when the node is forked or finished).
 * A node's first message starts the process fresh, resumed, or forked from the parent's session.
 */
export interface ClaudeCodeOptions {
  /** The claude executable. */
  command: string;
  /** Arguments placed before the CLI flags (tests run a fake CLI script through node). */
  prefixArgs?: string[];
  /**
   * Model and effort for nodes without their own setting. Always passed: left to the account, the
   * model changes on its own (Opus to Sonnet after heavy use, seen 2026-10-02) and the CLI doesn't
   * report its default effort.
   */
  model: string;
  effort: Effort;
  /** More model ids to offer (HARNESS_MODELS: e.g. Bedrock ids); they take every effort level. */
  extraModels?: string[];
  /** Stop a node's process after this long without messages. */
  idleMs?: number;
}

// Available tools. Only web search/fetch are pre-approved; Read/Glob/Grep work inside the working
// folder by Claude Code's default permissions, and a read outside it is refused (no one is there to
// approve it in -p mode). So the model can read the project's files and uploads, and nothing else.
const TOOLS = 'WebSearch,WebFetch,Read,Glob,Grep';
const PRE_APPROVED = 'WebSearch,WebFetch';
// With an editable copy (always, see worktrees.ts), Edit and Write are added and allowed only inside it
// (`Edit(<path>/**)`; the rule covers Write too, verified with CLI 2.1.287). Edits anywhere else are
// refused like reads outside the folder. The rules are given twice, relative to the project folder and
// as absolute paths (`//c/Users/…`): after the model `cd`s into its copy (a git worktree), the CLI
// sometimes moves its own working folder there (seen 2026-10-08, CLI 2.1.287), and relative rules then
// point inside the copy, so writes were refused. A `Read` rule for the project folder keeps the
// uploads and the project's files readable in that case (by default only the working folder is).
// Bash comes with them and is allowed for every command (the user's call, 2026-10-03): unlike Edit,
// a shell command can't be limited to the copy, so editNote asks the model to run commands there.
// On Windows the CLI runs it in Git Bash.
const EDIT_TOOLS = 'Edit,Write,Bash';
/** How much of a shell command's output a tool call keeps (the end, where errors usually are). */
const SHELL_OUTPUT_CHARS = 4000;
/** How much of a node's answer an ask_node call keeps for the chat. */
const ANSWER_CHARS = 20_000;

// The harness's own MCP server (tools/harness.ts): fork_branches, ask_node and the knowledge base
// tools, all pre-approved (the knowledge base ones only read it or suggest changes to the user).
// Tool definitions are part of the cached prompt prefix, so every node gets the same ones; the node
// id is only in the server's URL, which the model never sees. `alwaysLoad` keeps the tools in the
// prompt instead of behind the CLI's tool search.
const HARNESS_MCP = 'harness';
const HARNESS_ALLOWED = `mcp__${HARNESS_MCP}`;
/** ask_node waits for another node's answer, which can take several minutes on a large model. */
const HARNESS_TOOL_TIMEOUT_MS = 30 * 60_000;

// The CLI's schema validator rejects the `$schema` dialect line zod adds, so leave it out.
const { $schema: _dialect, ...RESULT_JSON_SCHEMA } = z.toJSONSchema(branchResultSchema);
/** How long a model list is used before Claude Code (maybe updated meanwhile) is asked again. */
const MODELS_FRESH_MS = 10 * 60_000;

const TOOL_NAMES: Record<string, string> = {
  WebSearch: 'web_search',
  WebFetch: 'web_fetch',
  Read: 'read_file',
  Glob: 'find_files',
  Grep: 'search_files',
  Edit: 'edit_file',
  Write: 'write_file',
  Bash: 'shell',
  [`mcp__${HARNESS_MCP}__fork_branches`]: 'fork_branches',
  [`mcp__${HARNESS_MCP}__ask_node`]: 'ask_node',
  [`mcp__${HARNESS_MCP}__list_pages`]: 'list_pages',
  [`mcp__${HARNESS_MCP}__read_page`]: 'read_page',
  [`mcp__${HARNESS_MCP}__suggest_edit`]: 'suggest_edit',
  [`mcp__${HARNESS_MCP}__suggest_page`]: 'suggest_page',
  [`mcp__${HARNESS_MCP}__suggest_move`]: 'suggest_move',
  [`mcp__${HARNESS_MCP}__suggest_folder`]: 'suggest_folder',
};

/** The name a call is shown with (undefined: not shown). A plugin's tool keeps its own: `mindmap_add`. */
function toolName(name: string): string | undefined {
  return TOOL_NAMES[name] ?? (name.startsWith(`mcp__${HARNESS_MCP}__`) ? name.slice(`mcp__${HARNESS_MCP}__`.length) : undefined);
}

/**
 * The environment for the CLI: ours, unchanged, so whatever the user set for the CLI (Bedrock,
 * proxy, config dir, …) reaches it.
 *
 * With HARNESS_ISOLATE_CLAUDE_ENV=1 (a development switch, set by `check:cache`; use it when the
 * server is started from inside a Claude Code session) the variables such a session sets for its
 * own child processes (CLAUDECODE, CLAUDE_CODE_SESSION_ID, CLAUDE_EFFORT, …) are removed. They
 * change how the CLI behaves; with them, no run reused the prompt cache of another (measured
 * 2026-10-02). CLAUDE_CONFIG_DIR, a login token and the Bedrock/Vertex/Foundry switches are kept.
 *
 * CLAUDE_CODE_TETHER_LIVE=false turns off the CLI's "tether" (server-side Message Threads, beta
 * message-threads-2026-08-12), which Anthropic enables remotely per account and model. With it,
 * each CLI process gets its own thread and the cache doesn't carry over: on Sonnet 5.5 a fork or
 * resume read only the system prompt from the cache (measured 2026-10-02, CLI 2.1.287; Opus 5.5
 * wasn't enrolled then). The variable is internal and undocumented; `check:cache` notices if it
 * stops working.
 */
export function cliEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!env.HARNESS_ISOLATE_CLAUDE_ENV) return { ...env, CLAUDE_CODE_TETHER_LIVE: 'false' };
  const keep = new Set(['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN']);
  // The second group chooses where the CLI sends requests (Bedrock, Vertex, Foundry).
  const kept = Object.entries(env).filter(
    ([key]) => !/^CLAUDE/i.test(key) || keep.has(key.toUpperCase()) || /^CLAUDE_CODE_(USE_|SKIP_).*(BEDROCK|VERTEX|FOUNDRY|MANTLE)/i.test(key),
  );
  return { ...Object.fromEntries(kept), CLAUDE_CODE_TETHER_LIVE: 'false' };
}

/**
 * Locate the Claude Code CLI: HARNESS_CLAUDE_PATH, the npm global install on Windows, the usual
 * install places on macOS and Linux, else `claude` on PATH.
 *
 * The macOS/Linux places matter for the desktop app: started from the Dock, Finder or a desktop
 * launcher, it doesn't get the PATH your shell sets up (e.g. ~/.local/bin, Homebrew), so a bare
 * `claude` would not be found.
 */
export function findClaudeExecutable(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.HARNESS_CLAUDE_PATH) return env.HARNESS_CLAUDE_PATH;
  if (platform === 'win32') {
    if (env.APPDATA) {
      const exe = path.join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
      if (existsSync(exe)) return exe;
    }
    return 'claude';
  }
  const home = env.HOME;
  const candidates = [
    home && path.join(home, '.local', 'bin', 'claude'), // the native installer (claude.ai/install.sh)
    home && path.join(home, '.claude', 'local', 'claude'), // older local installs (`claude migrate-installer`)
    env.NPM_CONFIG_PREFIX && path.join(env.NPM_CONFIG_PREFIX, 'bin', 'claude'),
    home && path.join(home, '.npm-global', 'bin', 'claude'),
    '/opt/homebrew/bin/claude', // Homebrew on Apple silicon
    '/usr/local/bin/claude', // Homebrew on Intel Macs, npm's default prefix
    '/usr/bin/claude',
  ];
  return candidates.find((file): file is string => !!file && existsSync(file)) ?? 'claude';
}

/** A failure to start the CLI, with a message the user can act on when it isn't installed. */
export function spawnError(err: Error, command: string): Error {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return err;
  return new Error(`Claude Code was not found (tried "${command}"). Install it (https://claude.com/claude-code), or set HARNESS_CLAUDE_PATH to the full path of the claude executable.`);
}

export class ClaudeCodeProvider implements LLMProvider {
  readonly label: string;
  private readonly options: ClaudeCodeOptions;
  readonly kind = 'claude-code';
  readonly canEdit = true;
  private readonly live = new Map<string, LiveProcess>();
  private version: Promise<string | null> | null = null;
  /** The models to choose from: the known ones until Claude Code has been asked. */
  private known: ModelOption[] = KNOWN_MODELS;
  private listing: { at: number; done: Promise<void> } | null = null;

  constructor(options: ClaudeCodeOptions) {
    this.options = options;
    this.label = 'Claude Code';
  }

  /**
   * Claude Code deletes session files nobody used for a while (`cleanupPeriodDays`, 30 by default).
   * Resuming one of those fails, so look before planning a run.
   */
  hasSession(sessionId: string, workDir: string): boolean {
    return findSession(hostClaudeDir(), workDir, sessionId) !== null;
  }

  /** Ask Claude Code for its models, at most every few minutes; if that fails, the list stays as it was. */
  private loadModels(): Promise<void> {
    if (!this.listing || Date.now() - this.listing.at > MODELS_FRESH_MS) {
      const done = listModels(this.options.command, this.options.prefixArgs ?? [], cliEnv()).then(
        (listed) => void (this.known = mergeModels(listed)),
        (err: Error) => console.error('[models] using the built-in list:', spawnError(err, this.options.command).message),
      );
      this.listing = { at: Date.now(), done };
    }
    return this.listing.done;
  }

  async models(): Promise<ModelCatalog> {
    await this.loadModels();
    // The default model (HARNESS_MODEL, maybe an alias such as "opus" or a Bedrock id) and
    // HARNESS_MODELS are offered as they are, next to the full ids.
    const extra = [this.options.model, ...(this.options.extraModels ?? [])]
      .filter((id, i, ids) => ids.indexOf(id) === i && !this.known.some((m) => m.id === id));
    return {
      models: [...extra.map((id) => ({ id, efforts: ALL_EFFORTS })), ...this.known],
      defaultModel: this.options.model,
      defaultEffort: this.options.effort,
      forkKeepsCache: true,
    };
  }

  async *streamReply(ctx: ReplyContext, signal: AbortSignal): AsyncIterable<ReplyEvent> {
    const sandbox = ctx.sandbox ?? null;
    const flags = [...this.modelArgs(ctx), ...(sandbox ? sandboxToolArgs(sandbox.editDir !== null, true) : toolArgs(ctx.workDir, ctx.edit, ctx.mcpUrl, ctx.readable))];
    // The model, effort, tools and where it runs (this machine or which sandbox) are fixed when the
    // process starts: after a change, restart it (the session resumes; a new model re-reads the
    // history without the cache either way).
    const key = [...flags, sandbox ? JSON.stringify({ image: sandbox.image, mounts: sandbox.mounts, env: Object.keys(sandbox.secretEnv) }) : 'host'].join(' ');
    let proc = this.live.get(ctx.nodeId);
    if (proc && proc.flags !== key) {
      this.release(ctx.nodeId);
      proc = undefined;
    }
    let text = ctx.message;
    if (!proc) {
      proc = this.startProcess(ctx, flags, key);
      // A resumed session already holds the context; otherwise send the preamble/transcript first.
      if (ctx.session.mode !== 'resume') text = firstMessage(ctx.session, ctx.message);
    }

    // Stop ends the process; the session is saved up to that point and the next message resumes it.
    const onAbort = () => this.release(ctx.nodeId);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      yield* proc.send(text);
    } catch (err) {
      // Start over after a failure: a retry plans its session afresh.
      this.release(ctx.nodeId);
      throw err;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async draftResult(ctx: ReplyContext, signal: AbortSignal): Promise<BranchResult> {
    // A throwaway fork of the node's session, not saved, so drafting leaves the conversation unchanged.
    const plan = ctx.session;
    const args = [
      '-p',
      ...(plan.mode === 'resume' ? ['--resume', plan.sessionId!, '--fork-session'] : sessionArgs(plan)),
      '--no-session-persistence',
      '--output-format', 'json',
      '--json-schema', JSON.stringify(RESULT_JSON_SCHEMA),
      '--tools', '',
      ...this.commonArgs(ctx),
      ...this.modelArgs(ctx),
    ];
    const prompt = plan.mode === 'resume' ? ctx.message : firstMessage(plan, ctx.message);
    const parsed = await runJson(this.launch(ctx, args, plan.sessionId), prompt, signal);
    if (parsed.is_error) throw classifyError(new Error(parsed.result || 'Claude Code could not draft the result.'));
    const value = parsed.structured_output ?? tryJson(parsed.result);
    const result = branchResultSchema.safeParse(value);
    if (!result.success) throw new Error('The model could not draft a result for this branch. Write it by hand instead.');
    return result.data;
  }

  async askNode(ctx: ReplyContext, signal: AbortSignal): Promise<{ answer: string; usage: TokenUsage | null }> {
    // Like a result draft: a throwaway fork of the node's session, so its conversation stays as it
    // was. The same flags and tool list as the node's own replies (the edit tools listed but not
    // allowed), so the fork reads the node's cached prompt.
    const plan = ctx.session;
    const args = [
      '-p',
      ...(plan.mode === 'resume' ? ['--resume', plan.sessionId!, '--fork-session'] : sessionArgs(plan)),
      '--no-session-persistence',
      '--output-format', 'json',
      ...this.commonArgs(ctx),
      ...this.modelArgs(ctx),
      ...(ctx.sandbox ? sandboxToolArgs(true, false) : answerToolArgs(ctx.mcpUrl)),
    ];
    const prompt = plan.mode === 'resume' ? ctx.message : firstMessage(plan, ctx.message);
    const parsed = await runJson(this.launch(ctx, args, plan.sessionId), prompt, signal);
    if (parsed.is_error) throw classifyError(new Error(parsed.result || 'Claude Code could not answer the question.'));
    return { answer: parsed.result ?? '', usage: parsed.usage ? toUsage(parsed.usage) : null };
  }

  async compact(ctx: ReplyContext, signal: AbortSignal): Promise<string> {
    // Run like an ask_node answer (a throwaway fork with the node's own model, effort and tool
    // list), so it reads the node's cached conversation instead of paying for all of it again.
    const { answer } = await this.askNode(ctx, signal);
    const text = answer.trim();
    if (!text) throw new Error('The model wrote an empty compact.');
    return text;
  }

  async suggestTitle({ prompt, reply, workDir }: { prompt: string; reply: string; workDir: string }, signal: AbortSignal): Promise<string> {
    // A small model, no tools, nothing saved: a fraction of a normal reply.
    const args = [
      '-p',
      '--model', 'haiku',
      '--no-session-persistence',
      '--output-format', 'json',
      '--tools', '',
      '--system-prompt', TITLE_SYSTEM_PROMPT,
      '--setting-sources', '',
      '--strict-mcp-config',
    ];
    const parsed = await runJson(this.hostLaunch(workDir, args), titleRequest(prompt, reply), signal);
    if (parsed.is_error) throw classifyError(new Error(parsed.result || 'Claude Code could not suggest a title.'));
    return parsed.result ?? '';
  }

  /** The installed CLI's version (e.g. "2.1.287"), for the sandbox image; null if it can't be run. */
  cliVersion(): Promise<string | null> {
    this.version ??= new Promise((resolve) => {
      execFile(this.options.command, [...(this.options.prefixArgs ?? []), '--version'], { windowsHide: true, timeout: 30_000 }, (err, stdout) => {
        resolve(err ? null : (/(\d+\.\d+\.\d+)/.exec(stdout)?.[1] ?? null));
      });
    });
    const version = this.version;
    // Not cached when it failed: the CLI may get installed while Harness runs.
    void version.then((v) => {
      if (v === null && this.version === version) this.version = null;
    });
    return version;
  }

  release(nodeId: string): void {
    this.live.get(nodeId)?.kill();
    this.live.delete(nodeId);
  }

  dispose(): void {
    for (const id of [...this.live.keys()]) this.release(id);
  }

  private commonArgs(ctx: ReplyContext): string[] {
    return [
      '--system-prompt', ctx.request.system,
      // Ignore the user's own Claude Code settings, memory files and MCP servers.
      '--setting-sources', '',
      '--strict-mcp-config',
    ];
  }

  /** --model / --effort for this node: its own setting, else the defaults. No effort for a model without levels. */
  private modelArgs(ctx: Pick<ReplyContext, 'model' | 'effort'>): string[] {
    const model = ctx.model ?? this.options.model;
    const takesEffort = this.known.find((m) => m.id === model)?.efforts.length !== 0;
    return ['--model', model, ...(takesEffort ? ['--effort', ctx.effort ?? this.options.effort] : [])];
  }

  private startProcess(ctx: ReplyContext, flags: string[], key: string): LiveProcess {
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      ...sessionArgs(ctx.session),
      ...this.commonArgs(ctx),
      ...flags,
    ];
    const nodeId = ctx.nodeId;
    const proc = new LiveProcess(this.launch(ctx, args, ctx.session.sessionId), this.options, key, () => {
      if (this.live.get(nodeId) === proc) this.live.delete(nodeId);
    });
    this.live.set(nodeId, proc);
    return proc;
  }

  /** How to start the CLI for this call: on this machine, or in the node's sandbox. */
  private launch(ctx: ReplyContext, args: string[], sessionId: string | null): Launch {
    return ctx.sandbox ? sandboxLaunch(ctx.sandbox, args, sessionId, ctx.workDir) : this.hostLaunch(ctx.workDir, args);
  }

  private hostLaunch(workDir: string, args: string[]): Launch {
    return { command: this.options.command, args: [...(this.options.prefixArgs ?? []), ...args], cwd: workDir, env: cliEnv() };
  }
}

/**
 * --tools / --allowedTools: read-only, or with Edit/Write allowed only inside the node's copy; plus
 * the harness MCP server when there is one.
 */
export function toolArgs(workDir: string, edit: ReplyContext['edit'], mcpUrl: string | null = null, readable: string[] = []): string[] {
  // Allowed besides the editing: the harness tools, and reading other folders.
  const harness = [mcpUrl ? `,${HARNESS_ALLOWED}` : '', ...readable.map((dir) => `,Read(${absoluteRule(dir)}/**)`)].join('');
  if (!edit) return ['--tools', TOOLS, '--allowedTools', PRE_APPROVED + harness, ...mcpArgs(mcpUrl)];
  const rel = path.relative(workDir, edit.dir).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`The editable copy must be inside the project folder: ${edit.dir}`);
  const tools = ['--tools', `${TOOLS},${EDIT_TOOLS}`];
  if (!rel) {
    // A node working in the project folder itself: edits anywhere in it but Harness's own folder
    // (the other nodes' copies are in there). Deny rules win over allow rules.
    const managed = path.join(workDir, MANAGED_DIR);
    const edits = `Edit(./**),Edit(${absoluteRule(workDir)}/**),Read(${absoluteRule(workDir)}/**)`;
    const denied = `Edit(./${MANAGED_DIR}/**),Edit(${absoluteRule(managed)}/**)`;
    return [...tools, '--allowedTools', `${PRE_APPROVED},${edits},Bash${harness}`, '--disallowedTools', denied, ...mcpArgs(mcpUrl)];
  }
  const edits = `Edit(${rel}/**),Edit(${absoluteRule(edit.dir)}/**),Read(${absoluteRule(workDir)}/**)`;
  return [...tools, '--allowedTools', `${PRE_APPROVED},${edits},Bash${harness}`, ...mcpArgs(mcpUrl)];
}

/**
 * A folder as an absolute path in Claude Code's permission rules: `//` and the path in POSIX form
 * (`C:\Users\x` → `//c/Users/x`, `/home/x` → `//home/x`). The `//C:/…` form doesn't match on Windows
 * (verified with CLI 2.1.287).
 */
export function absoluteRule(dir: string): string {
  const posix = path.resolve(dir).split(path.sep).join('/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`);
  return `/${posix}`;
}

/**
 * Tools for answering a question from a finished or forked node (ask_node): the same list as an
 * editing node's (so the cached prompt matches), with nothing beyond reading and the web allowed.
 */
export function answerToolArgs(mcpUrl: string | null): string[] {
  return ['--tools', `${TOOLS},${EDIT_TOOLS}`, '--allowedTools', PRE_APPROVED + (mcpUrl ? `,${HARNESS_ALLOWED}` : ''), ...mcpArgs(mcpUrl)];
}

/**
 * Tools in the sandbox: the same list as outside (so the prompt, and its cache, stay the same),
 * all of them allowed without path rules (the container's mounts are the limit: only the node's
 * copy is writable), and the harness tools served by the stand-in that refuses them
 * (sandbox/stub.ts). `edit` false: read-only (ask_node answers, compacts).
 * `editing`: the run has a copy (a reply); its tool list then has the edit tools like outside.
 */
export function sandboxToolArgs(edit: boolean, editing: boolean): string[] {
  const allowed = edit && editing ? `${PRE_APPROVED},Read,Glob,Grep,Edit,Write,Bash,${HARNESS_ALLOWED}` : `${PRE_APPROVED},Read,Glob,Grep,${HARNESS_ALLOWED}`;
  return ['--tools', edit ? `${TOOLS},${EDIT_TOOLS}` : TOOLS, '--allowedTools', allowed, '--mcp-config', stubMcpConfig(HARNESS_TOOL_TIMEOUT_MS)];
}

/** The `docker run` arguments for one sandboxed CLI (`home`: its throwaway home folder). */
export function dockerRunArgs(run: SandboxRun, options: { name: string; home: string; cliArgs: string[] }): string[] {
  const mounts = [
    { source: options.home, target: CONTAINER_HOME, readonly: false },
    { source: run.stubDir, target: STUB_DIR, readonly: true },
    ...run.mounts,
  ];
  return [
    'run', '-i', '--rm', '--init',
    '--name', options.name,
    '--label', `harness.sandbox=${run.label}`,
    ...(run.user ? ['--user', run.user] : []),
    ...(run.network ? ['--network', run.network] : []),
    // No way to gain privileges, no raw sockets (no spoofing on the sandbox network), no device files.
    '--security-opt', 'no-new-privileges', '--cap-drop', 'NET_RAW', '--cap-drop', 'MKNOD',
    '-w', run.workDir,
    ...mounts.flatMap((m) => ['--mount', mountSpec(m)]),
    ...Object.entries(run.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    // Secrets by name only: docker reads their values from its own environment, so they never
    // show in the command line (visible to every program on the machine).
    ...Object.keys(run.secretEnv).flatMap((k) => ['-e', k]),
    run.image,
    'claude',
    ...options.cliArgs,
  ];
}

/** How to start one CLI process, and what to do around it. */
interface Launch {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** After each turn and when the process ends (the sandbox: copy the session back). */
  afterTurn?: (sessionId: string | null) => void;
  /** When the process is stopped or ends (the sandbox: remove the container and its home folder). */
  cleanup?: () => void;
}

/**
 * Start the CLI in a container: a throwaway home folder with only the session it continues copied
 * in; after every turn that session (validated) is copied back to this machine's Claude folder, so
 * forks, merges and later runs outside the sandbox find it.
 */
function sandboxLaunch(run: SandboxRun, cliArgs: string[], sessionId: string | null, hostWorkDir: string): Launch {
  mkdirSync(run.runsDir, { recursive: true });
  const home = mkdtempSync(path.join(run.runsDir, 'run-'));
  const claudeDir = path.join(home, '.claude');
  mkdirSync(claudeDir, { recursive: true });
  const host = { claudeDir: hostClaudeDir(), workDir: hostWorkDir };
  const inside = { claudeDir, workDir: run.workDir };
  // A missing session file: the CLI says it found no conversation, and the run fails as it would outside.
  if (sessionId) copySessionIn(sessionId, host, inside);
  const name = `harness-${randomBytes(6).toString('hex')}`;
  let cleaned = false;
  return {
    command: run.docker.command,
    args: [...(run.docker.prefixArgs ?? []), ...dockerRunArgs(run, { name, home, cliArgs })],
    cwd: hostWorkDir,
    env: dockerEnv(run.docker.command, { ...process.env, ...run.secretEnv }),
    afterTurn: (id) => {
      if (!id) return;
      try {
        if (!copySessionBack(id, inside, host)) console.error(`[sandbox] could not bring session ${id} back from the sandbox`);
      } catch (err) {
        console.error(`[sandbox] copying session ${id} back:`, err);
      }
    },
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      void runDocker(run.docker, ['rm', '-f', name], { timeoutMs: 60_000 }).finally(() => {
        try {
          rmSync(home, { recursive: true, force: true });
        } catch {
          // still in use (Windows); removed at the next start
        }
      });
    },
  };
}

function mcpArgs(url: string | null): string[] {
  if (!url) return [];
  const config = { mcpServers: { [HARNESS_MCP]: { type: 'http', url, timeout: HARNESS_TOOL_TIMEOUT_MS, alwaysLoad: true } } };
  return ['--mcp-config', JSON.stringify(config)];
}

function sessionArgs(plan: SessionPlan): string[] {
  if (plan.mode === 'resume') return ['--resume', plan.sessionId!];
  if (plan.mode === 'fork') return ['--resume', plan.sessionId!, '--fork-session'];
  return [];
}

function tryJson(text: string | undefined): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/** One long-lived CLI process. Turns run one at a time; each ends with a `result` event. */
class LiveProcess {
  /** The --model / --effort flags it was started with. */
  readonly flags: string;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly idleMs: number;
  private turn: Channel<ReplyEvent> | null = null;
  private turnState: TurnState = newTurnState();
  private idleTimer: NodeJS.Timeout | null = null;
  private stderr = '';
  private exited = false;
  private readonly launch: Launch;
  /** The session the process writes to (from its init event). */
  private sessionId: string | null = null;

  constructor(launch: Launch, options: ClaudeCodeOptions, flags: string, onExit: () => void) {
    this.flags = flags;
    this.launch = launch;
    this.idleMs = options.idleMs ?? 10 * 60_000;
    this.child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      windowsHide: true,
    });
    this.child.stderr.on('data', (d: Buffer) => {
      this.stderr = (this.stderr + d.toString()).slice(-2000);
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => this.handleLine(line));
    this.child.on('error', (err) => this.finishTurn(spawnError(err, launch.command)));
    // Writing to a CLI that already exited fails with EPIPE (on Linux and macOS); unhandled, that
    // would crash the server. The 'close' handler reports the failure instead.
    this.child.stdin.on('error', () => {});
    this.child.on('close', (code) => {
      this.exited = true;
      this.clearIdle();
      this.launch.afterTurn?.(this.sessionId);
      this.launch.cleanup?.();
      onExit();
      const detail = this.stderr.trim().split('\n').at(-1);
      const error = classifyError(new Error(detail || 'no details'), this.turnState.resetsAt);
      this.finishTurn(error.kind === 'other'
        ? new Error(`Claude Code stopped unexpectedly (exit code ${code})${detail ? `: ${detail}` : ''}`)
        : error);
    });
  }

  send(text: string): AsyncIterable<ReplyEvent> {
    if (this.exited) throw new Error('Claude Code is not running');
    if (this.turn) throw new Error('A reply is already being generated');
    this.clearIdle();
    this.turn = new Channel<ReplyEvent>();
    this.turnState = newTurnState();
    this.child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
    return this.turn;
  }

  kill(): void {
    this.clearIdle();
    if (!this.exited) this.child.kill();
    this.launch.cleanup?.();
  }

  private handleLine(line: string): void {
    let event: CliEvent;
    try {
      event = JSON.parse(line) as CliEvent;
    } catch {
      return; // not JSON (shouldn't happen in stream-json mode)
    }
    if (event.type === 'system' && 'session_id' in event && typeof event.session_id === 'string' && SESSION_ID.test(event.session_id)) {
      this.sessionId = event.session_id;
    }
    const turn = this.turn;
    if (!turn) return;

    if (event.type === 'result') {
      const result = event as ResultEvent;
      const failed = result.is_error || result.subtype !== 'success';
      // A usage limit, a missing login etc. arrive as a failed result (and as an `error` on the
      // assistant message); classifyError turns them into a message the user can act on.
      const text = result.result || this.turnState.apiError || result.errors?.join('; ') || `Claude Code error: ${result.subtype}`;
      if (result.usage) turn.push({ type: 'usage', usage: toUsage(result.usage) });
      this.finishTurn(failed ? classifyError(new Error(text), this.turnState.resetsAt) : undefined);
      return;
    }
    for (const out of mapEvent(event, this.turnState)) turn.push(out);
  }

  private finishTurn(error?: unknown): void {
    const turn = this.turn;
    this.turn = null;
    // Before the reply counts as finished: a fork right after must find the session.
    if (turn && !this.exited) this.launch.afterTurn?.(this.sessionId);
    turn?.close(error);
    if (!this.exited && !error) this.idleTimer = setTimeout(() => this.kill(), this.idleMs);
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

// ---- Claude Code stream-json events (only the fields we use) ----

type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: ToolInput }
  | { type: 'tool_result'; tool_use_id: string; is_error?: boolean; content: string | { type: string; text?: string }[] }
  | { type: string };

/** The tool inputs we show (built-in tools, and the harness MCP tools). */
type ToolInput = {
  query?: string; url?: string; file_path?: string; pattern?: string; command?: string;
  page?: string; title?: string; from?: string; to?: string; path?: string;
  nodeId?: string; question?: string; branches?: { title?: string; prompt?: string }[];
};

const isPluginTool = (name: string) => !Object.values(TOOL_NAMES).includes(name);

/** What a tool call shows as its input. */
function shownInput(name: string, input: ToolInput): string {
  if (name === 'ask_node') return input.question ?? '';
  if (name === 'fork_branches') {
    return (input.branches ?? []).map((b) => b.title || b.prompt?.split('\n')[0] || '').join(' · ');
  }
  if (name === 'read_page' || name === 'suggest_edit') return input.page ?? '';
  if (name === 'suggest_page') return input.title ?? '';
  if (name === 'suggest_move') return `${input.from ?? ''} → ${input.to ?? ''}`;
  if (name === 'suggest_folder') return input.path ?? '';
  if (isPluginTool(name)) return pluginInput(input);
  return input.query ?? input.url ?? input.file_path ?? input.pattern ?? input.command ?? '';
}

type CliUsage = { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };

const toUsage = (u: CliUsage): TokenUsage => ({
  input: u.input_tokens ?? 0,
  cacheRead: u.cache_read_input_tokens ?? 0,
  cacheWrite: u.cache_creation_input_tokens ?? 0,
});

type ResultEvent = {
  type: 'result';
  subtype: string;
  is_error?: boolean;
  result?: string;
  /** What went wrong, when the run failed before the model answered (then there is no `result`). */
  errors?: string[];
  session_id?: string;
  usage?: CliUsage;
};

/** Sent when the account's usage limit changes: fine, close to it, or reached. */
type RateLimitEvent = {
  type: 'rate_limit_event';
  rate_limit_info: {
    status: 'allowed' | 'allowed_warning' | 'rejected';
    resetsAt?: number | string | null;
    rateLimitType?: string | null;
    /** Share of the limit used, 0–1 (sent with warnings). */
    utilization?: number | null;
  };
};

type CliEvent =
  | { type: 'system'; subtype: string; session_id?: string; model?: string }
  | { type: 'stream_event'; event: { type: string; content_block?: { type: string }; delta?: { type: string; text?: string } } }
  | { type: 'assistant' | 'user'; message: { content: ContentBlock[] | string }; error?: string }
  | ResultEvent
  | RateLimitEvent
  | { type: string };

export interface TurnState {
  wroteText: boolean;
  calls: Map<string, ToolCall>;
  /** When the usage limit resets, from a rate-limit event this turn. */
  resetsAt: string | null;
  /** The error the CLI attached to an assistant message (e.g. "rate_limit"), with its text. */
  apiError: string | null;
}

export const newTurnState = (): TurnState => ({ wroteText: false, calls: new Map(), resetsAt: null, apiError: null });

/** Translate one CLI event into our reply events. Exported for tests. */
export function mapEvent(event: CliEvent, state: TurnState): ReplyEvent[] {
  if (event.type === 'system' && 'subtype' in event && event.subtype === 'init') {
    const init = event as { session_id?: string; model?: string };
    // Session ids end up in command lines (--resume): only accept what they look like.
    return [
      ...(init.session_id && SESSION_ID.test(init.session_id) ? [{ type: 'session' as const, sessionId: init.session_id }] : []),
      ...(init.model ? [{ type: 'model' as const, model: init.model }] : []),
    ];
  }

  if (event.type === 'rate_limit_event' && 'rate_limit_info' in event && event.rate_limit_info) {
    const info = event.rate_limit_info;
    const resetsAt = toIsoTime(info.resetsAt);
    const limitType = info.rateLimitType ?? null;
    const utilization = typeof info.utilization === 'number' && Number.isFinite(info.utilization) ? info.utilization : null;
    if (info.status === 'rejected') {
      state.resetsAt = resetsAt;
      return [{ type: 'limit', limit: { status: 'reached', resetsAt, limitType, utilization: utilization ?? 1 } }];
    }
    if (info.status === 'allowed_warning') {
      return [{ type: 'limit', limit: { status: 'warning', resetsAt, limitType, utilization } }];
    }
    return [{ type: 'limit', limit: null }];
  }

  if (event.type === 'stream_event' && 'event' in event) {
    const e = event.event;
    if (e.type === 'content_block_start' && e.content_block?.type === 'thinking') return [{ type: 'thinking' }];
    // Separate text written after a search from the text before it.
    if (e.type === 'content_block_start' && e.content_block?.type === 'text' && state.wroteText) {
      return [{ type: 'text', text: '\n\n' }];
    }
    if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text) {
      state.wroteText = true;
      return [{ type: 'text', text: e.delta.text }];
    }
    return [];
  }

  if ((event.type === 'assistant' || event.type === 'user') && 'message' in event && Array.isArray(event.message.content)) {
    if ('error' in event && event.error) {
      // The CLI writes the error as the message's text, e.g. "You've hit your limit · resets 5pm".
      const text = event.message.content.flatMap((b) => (b.type === 'text' && 'text' in b ? [b.text] : [])).join(' ');
      state.apiError = text || event.error;
    }
    const out: ReplyEvent[] = [];
    for (const block of event.message.content) {
      const name = block.type === 'tool_use' && 'name' in block ? toolName(block.name) : undefined;
      if (name && block.type === 'tool_use' && 'name' in block) {
        const call: ToolCall = { id: block.id, name, input: shownInput(name, block.input), status: 'running', results: [] };
        // The title is filled in by the run manager, which knows the graph.
        if (name === 'ask_node' && block.input.nodeId) call.node = { id: block.input.nodeId, title: '' };
        state.calls.set(call.id, call);
        out.push({ type: 'tool', call: { ...call } });
      } else if (block.type === 'tool_result' && 'tool_use_id' in block) {
        const call = state.calls.get(block.tool_use_id);
        if (!call) continue;
        const text = typeof block.content === 'string' ? block.content : block.content.map((c) => c.text ?? '').join('\n');
        if (call.name === 'shell') call.output = text.length > SHELL_OUTPUT_CHARS ? `…${text.slice(-SHELL_OUTPUT_CHARS)}` : text;
        if (isPluginTool(call.name)) call.output = text.slice(0, SHELL_OUTPUT_CHARS);
        if (call.name === 'ask_node') call.output = text.length > ANSWER_CHARS ? `${text.slice(0, ANSWER_CHARS)}…` : text;
        if (block.is_error) {
          call.status = 'error';
          call.error = text.slice(0, 200);
        } else {
          call.status = 'done';
          call.results =
            call.name === 'web_search' ? parseSearchLinks(text)
            : call.name === 'web_fetch' ? [{ title: call.input, url: call.input }]
            : []; // local file reads/searches: nothing to link to
        }
        out.push({ type: 'tool', call: { ...call } });
      }
    }
    return out;
  }

  return [];
}

/** WebSearch results contain `Links: [{"title":…,"url":…}, …]`; pull that list out. */
export function parseSearchLinks(text: string): { title: string; url: string }[] {
  const start = text.indexOf('Links: [');
  if (start === -1) return [];
  const from = start + 'Links: '.length;
  for (let end = text.indexOf(']', from); end !== -1; end = text.indexOf(']', end + 1)) {
    try {
      const list = JSON.parse(text.slice(from, end + 1)) as { title?: string; url?: string }[];
      if (Array.isArray(list)) {
        return list.filter((l) => l?.url).map((l) => ({ title: String(l.title ?? l.url), url: String(l.url) }));
      }
    } catch {
      // not the end of the list yet; try the next ']'
    }
  }
  return [];
}

type OneShotResult = { is_error?: boolean; result?: string; structured_output?: unknown; usage?: CliUsage };

/** Run the CLI once in `--output-format json` mode and parse its answer. */
async function runJson(launch: Launch, prompt: string, signal: AbortSignal): Promise<OneShotResult> {
  const output = await runOnce(launch, prompt, signal);
  try {
    return JSON.parse(output) as OneShotResult;
  } catch {
    throw new Error(`Claude Code returned something unexpected: ${output.slice(0, 200)}`);
  }
}

/** Run the CLI once with the prompt on stdin and return its stdout. */
function runOnce(launch: Launch, prompt: string, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
    const onAbort = () => {
      child.kill();
      launch.cleanup?.();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => reject(spawnError(err, launch.command)));
    child.stdin.on('error', () => {}); // EPIPE if the CLI exits early; 'close' reports it
    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      launch.cleanup?.();
      // A failed run may still print its JSON answer (is_error: true) on stdout; the caller reads it.
      if (stdout.trim().startsWith('{')) resolve(stdout);
      else {
        const detail = stderr.trim().split('\n').at(-1) ?? '';
        const error = classifyError(new Error(detail || 'no details'));
        reject(error.kind === 'other' ? new Error(`Claude Code failed (exit code ${code}): ${detail}`) : error);
      }
    });
    child.stdin.end(prompt);
  });
}

/** A simple async queue: the process pushes events, the reply stream reads them. */
class Channel<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private wake: (() => void) | null = null;
  private closed = false;
  private error: unknown = null;

  push(item: T): void {
    this.buffer.push(item);
    this.notify();
  }

  close(error?: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.error = error ?? null;
    this.notify();
  }

  private notify(): void {
    this.wake?.();
    this.wake = null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.buffer.length > 0) {
        yield this.buffer.shift()!;
      } else if (this.closed) {
        if (this.error) throw this.error;
        return;
      } else {
        await new Promise<void>((resolve) => (this.wake = resolve));
      }
    }
  }
}
