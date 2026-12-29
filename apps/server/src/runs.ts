import {
  type Attachment,
  type ChatStreamEvent,
  type DagNode,
  type FolderHolder,
  type ForkProposal,
  type MergedResult,
  type MergeState,
  type Message,
  type Project,
  type RunStatus,
  type ToolCall,
  type UsageLimit,
  toolActivity,
} from '@harness/shared';
import { fullSegments, lastReplySandboxed } from './dag/context.ts';
import type { GraphSnapshot } from './dag/graph.ts';
import { COMPACT_INSTRUCTION, DRAFT_RESULT_INSTRUCTION, SYSTEM_PROMPT, buildChatRequest, changedPagesNote, decisionsNote, directNote, editNote, hostNote, sandboxNote, segmentTurns, withAttachments } from './dag/prompt.ts';
import { type SessionPlan, planSession } from './dag/session.ts';
import type { Repository } from './db/repository.ts';
import type { ChangedPage, Knowledge } from './knowledge.ts';
import { ProviderError, classifyError } from './llm/errors.ts';
import type { LLMProvider, ReplyContext } from './llm/index.ts';
import type { SandboxRun } from './llm/provider.ts';
import { cleanTitle } from './llm/title.ts';
import { conflict, notFound } from './routes/errors.ts';
import { containerPath } from './sandbox/paths.ts';
import { FakeSandbox, type Sandbox } from './sandbox/service.ts';
import { pluginPrompt } from './plugins/builder.ts';
import type { Plugins } from './plugins/plugins.ts';
import type { Workspaces } from './workspace.ts';
import type { NodeWorktree, Worktrees } from './worktrees.ts';

type Listener = (event: ChatStreamEvent) => void;

interface Run {
  nodeId: string;
  projectId: string;
  /** The node works in the project folder itself (only one such run per project, see `folderHolder`). */
  direct: boolean;
  startedAt: string;
  /** What the model is doing right now, for the "Working" indicators. */
  activity: string;
  text: string;
  toolCalls: Map<string, ToolCall>;
  thinking: boolean;
  /** The provider's session, saved once the reply has produced something (see execute). */
  sessionId: string | null;
  /** The model that answered, as the provider reported it. */
  model: string | null;
  /** Branches the model proposed (fork_branches); saved with the reply. */
  proposal: ForkProposal | null;
  /** ask_node questions this reply may still ask without the user's approval. */
  asksLeft: number;
  /** Questions waiting for the user's approval (see allowAsk). */
  waiting: WaitingAsks | null;
  /** Knowledge base suggestions whose outcome this reply's message tells the model. */
  told: string[];
  /** Knowledge base pages this reply's message says have changed. */
  toldPages: ChangedPage[];
  /** The reply runs in the sandbox (decided when it starts). */
  sandboxed: boolean;
  listeners: Set<Listener>;
  abort: AbortController;
}

/** A merge node drafting the results of the nodes it merges, before its first message. */
interface MergeJob {
  startedAt: string;
  activity: string;
  abort: AbortController;
}

/** What happened to a question that needed the user's approval ('away': no answer in time). */
type AskDecision = 'allowed' | 'denied' | 'away';

interface WaitingAsks {
  asks: { nodeTitle: string; from: string | null; question: string; decide: (d: AskDecision) => void }[];
  expiresAt: string;
  timer: NodeJS.Timeout;
}

/** Whether an ask_node question may run, and if so how many free ones are left in the reply. */
export type AskOutcome = { decision: 'allowed'; freeLeft: number } | { decision: 'denied' | 'away' | 'no-reply' };

export interface RunOptions {
  /** A node's endpoint on the harness MCP server; `chargeTo` is the reply its questions count against. */
  mcpUrl?: (nodeId: string, chargeTo?: string) => string | null;
  /** ask_node questions one user message allows without approval (HARNESS_ASK_LIMIT). */
  askLimit?: number;
  /** How long a question waits for the user's approval before it counts as unanswered. */
  approvalTimeoutMs?: number;
  /** How long to wait before the automatic second try of a model call that failed. */
  retryDelayMs?: number;
  /** Runs sandboxed nodes (default: the stand-in that runs nothing, for tests). */
  sandbox?: Sandbox;
  /** Without it, models aren't told when knowledge base pages they read change. */
  knowledge?: Knowledge;
  plugins?: Plugins;
}

/** A user message waiting for its reply: its text and files (the note telling the model about them is added when the run starts). */
interface Pending {
  content: string;
  attachments: Attachment[];
}

export const DEFAULT_ASK_LIMIT = 3;
// The CLI gives up on an MCP tool call after 30 minutes (the timeout in its --mcp-config).
const APPROVAL_TIMEOUT_MS = 25 * 60_000;
const RETRY_DELAY_MS = 1000;

/**
 * Runs model replies on the server, one per node at a time, independent of any open page.
 * Pages watch a run by subscribing; leaving the page only unsubscribes. The reply is saved when
 * it finishes (or whatever arrived, if it fails or is stopped).
 */
export class RunManager {
  private readonly runs = new Map<string, Run>();
  private readonly repo: Repository;
  private readonly llm: LLMProvider;
  private readonly workspaces: Workspaces;
  private readonly worktrees: Worktrees;
  /** The account's usage limit as last reported (it applies to every node). */
  private limit: UsageLimit | null = null;
  /** Nodes whose model-written title is being generated. */
  private readonly titling = new Set<string>();
  /** Merge nodes drafting their results, and why the last attempt failed (until it is retried). */
  private readonly merges = new Map<string, MergeJob>();
  private readonly mergeErrors = new Map<string, string>();
  /** Result drafts running, by node, so two merges of the same node share one. */
  private readonly drafts = new Map<string, Promise<MergedResult>>();
  /** Compact branches waiting for their compact, and why the last attempt failed (until retried). */
  private readonly compactJobs = new Map<string, MergeJob>();
  private readonly compactErrors = new Map<string, string>();
  /**
   * Compacts being written, by `<node id>:<message count>`: branches forked from the same point
   * share one. `users`: branches still waiting for it (the last one to stop also stops it).
   */
  private readonly compactDrafts = new Map<string, { promise: Promise<string>; abort: AbortController; users: number }>();
  /** A node's endpoint on the harness MCP server (null: no MCP tools). */
  private readonly mcpUrl: (nodeId: string) => string | null;
  readonly askLimit: number;
  private readonly approvalTimeoutMs: number;
  private readonly retryDelayMs: number;
  readonly sandbox: Sandbox;
  private readonly knowledge: Knowledge | null;
  private readonly plugins: Plugins | null;

  constructor(repo: Repository, llm: LLMProvider, workspaces: Workspaces, worktrees: Worktrees, options: RunOptions = {}) {
    this.repo = repo;
    this.llm = llm;
    this.workspaces = workspaces;
    this.worktrees = worktrees;
    this.mcpUrl = options.mcpUrl ?? (() => null);
    this.askLimit = options.askLimit ?? DEFAULT_ASK_LIMIT;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
    this.retryDelayMs = options.retryDelayMs ?? RETRY_DELAY_MS;
    this.sandbox = options.sandbox ?? new FakeSandbox();
    this.knowledge = options.knowledge ?? null;
    this.plugins = options.plugins ?? null;
  }

  /**
   * Where a one-off run on the node's conversation (a result draft, a compact, an ask_node answer)
   * runs: in the sandbox if the node's replies do, so its conversation never runs outside with tools.
   */
  async sandboxFor(node: DagNode): Promise<SandboxRun | null> {
    if (!node.sandboxed) return null;
    return this.sandbox.prepare(this.repo.getProject(node.projectId)!, node, null, () => {});
  }

  /** The plugins, if the project is one where Claude makes a plugin. */
  private makingPlugin(projectId: string): Plugins | null {
    return this.repo.getProject(projectId)?.pluginFor != null ? this.plugins : null;
  }

  /** The system prompt of the project's nodes: the same for all of them, so they share the prompt cache. */
  systemOf(projectId: string): string {
    const making = this.makingPlugin(projectId);
    return making ? pluginPrompt(making) : SYSTEM_PROMPT;
  }

  isRunning(nodeId: string): boolean {
    return this.runs.has(nodeId);
  }

  /** A reply is running, or its start is being prepared (a merge's results, a branch's compact). */
  isBusy(nodeId: string): boolean {
    return this.runs.has(nodeId) || this.merges.has(nodeId) || this.compactJobs.has(nodeId);
  }

  /**
   * A merge node that hasn't started its first message: drafting its results, or stopped (the
   * error says why; Retry starts it again). Null for other nodes.
   */
  mergeState(node: DagNode, messageCount: number): MergeState | null {
    const job = this.merges.get(node.id);
    if (job) return { running: true, startedAt: job.startedAt, activity: job.activity, error: null };
    if (node.mergePrompt === null || messageCount > 0) return null;
    return {
      running: false,
      startedAt: null,
      activity: null,
      error: this.mergeErrors.get(node.id) ?? 'The merge stopped before its results were written (was the app closed?).',
    };
  }

  /**
   * Draft the result of each node a merge node merges (in the background), save them on the merge
   * node, then send its first message. A node that is replying is waited for; a node whose stored
   * result still covers all its messages isn't drafted again.
   */
  startMerge(nodeId: string): void {
    const node = this.repo.getNode(nodeId);
    if (!node) throw notFound('Node');
    if (node.mergePrompt === null || this.repo.listMessages(nodeId).length > 0) throw conflict('This merge has already started.');
    if (this.isBusy(nodeId)) throw conflict('This merge is already running.');
    const job: MergeJob = { startedAt: new Date().toISOString(), activity: 'Starting', abort: new AbortController() };
    this.merges.set(nodeId, job);
    this.mergeErrors.delete(nodeId);
    void this.runMerge(node, job);
  }

  private async runMerge(node: DagNode, job: MergeJob): Promise<void> {
    const signal = job.abort.signal;
    const state = new Map<string, 'waiting' | 'drafting' | 'done'>(node.parentIds.map((id) => [id, 'waiting']));
    const update = () => {
      const waiting = [...state].find(([id, s]) => s === 'waiting' && this.isBusy(id));
      const done = [...state.values()].filter((s) => s === 'done').length;
      job.activity = waiting
        ? `Waiting for "${this.repo.getNode(waiting[0])?.title ?? 'a node'}" to finish`
        : `Writing the results: ${done} of ${state.size} done`;
    };
    try {
      update();
      const results = await Promise.all(node.parentIds.map(async (id) => {
        await this.whenIdle(id, signal, update);
        state.set(id, 'drafting');
        update();
        const result = await this.resultOf(id, signal);
        state.set(id, 'done');
        update();
        return result;
      }));
      this.merges.delete(node.id);
      if (!this.repo.getNode(node.id)) return; // deleted meanwhile (the project was reset)
      this.repo.setMergeResults(node.id, results);
      this.start(node.id, node.mergePrompt!);
    } catch (err) {
      const stopped = signal.aborted;
      job.abort.abort(); // stop the other drafts
      this.merges.delete(node.id);
      if (!this.repo.getNode(node.id)) return;
      if (err instanceof MergeError) {
        this.mergeErrors.set(node.id, err.message);
      } else if (stopped) {
        this.mergeErrors.set(node.id, 'The merge was stopped.');
      } else {
        console.error(`[merge] node ${node.id}:`, err);
        const error = classifyError(err, this.limit?.resetsAt ?? null);
        this.noteFailure(error);
        this.mergeErrors.set(node.id, `Could not write the results: ${error.message}`);
      }
    }
  }

  /** How the provider should continue the node's conversation (see `planSession`), given the sessions it still has. */
  planFor(graph: GraphSnapshot, nodeId: string, options: { retry?: boolean } = {}): SessionPlan {
    const { projectId } = graph.node(nodeId);
    return planSession(graph, nodeId, { ...options, hasSession: (id) => this.hasSession(projectId, id) });
  }

  private hasSession(projectId: string, sessionId: string): boolean {
    if (!this.llm.hasSession) return true;
    return this.llm.hasSession(sessionId, this.workspaces.prepare(this.repo.getProject(projectId)!));
  }

  /** Wait until nothing runs on the node (a reply, or its own merge). */
  private async whenIdle(nodeId: string, signal: AbortSignal, onWait: () => void): Promise<void> {
    while (this.isBusy(nodeId)) {
      if (signal.aborted) throw new Error('The merge was stopped.');
      onWait();
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  /** The node's result for a merge: the stored one if it covers all its messages, else a new draft. */
  private resultOf(nodeId: string, signal: AbortSignal): Promise<MergedResult> {
    const node = this.repo.getNode(nodeId);
    if (!node) return Promise.reject(new MergeError('A merged node no longer exists.'));
    const graph = this.repo.snapshot(node.projectId);
    const messages = graph.messages(nodeId);
    if (!messages.some((m) => m.role === 'assistant')) {
      return Promise.reject(new MergeError(`"${node.title}" has no replies yet, so there is nothing to merge from it. Retry once it has one.`));
    }
    if (node.result && node.resultUpto === messages.length) {
      return Promise.resolve({ nodeId, upto: node.resultUpto, result: node.result });
    }
    const running = this.drafts.get(nodeId);
    if (running) return running;

    const ctx: ReplyContext = {
      nodeId,
      workDir: this.workspaces.prepare(this.repo.getProject(node.projectId)!),
      request: buildChatRequest(graph, nodeId, [{ role: 'user', content: DRAFT_RESULT_INSTRUCTION }], this.systemOf(node.projectId)),
      message: DRAFT_RESULT_INSTRUCTION,
      session: this.planFor(graph, nodeId),
      model: node.model,
      effort: node.effort,
      edit: null, // drafting runs without tools
      mcpUrl: null,
    };
    const upto = messages.length;
    const draft = this.sandboxFor(node)
      .then((sandbox) => this.twice(() => this.llm.draftResult({ ...ctx, sandbox }, signal), signal))
      .then((result) => {
        this.repo.setResult(nodeId, result, upto);
        return { nodeId, upto, result };
      })
      .finally(() => this.drafts.delete(nodeId));
    this.drafts.set(nodeId, draft);
    return draft;
  }

  /**
   * A compact branch waiting for its compact: being written, or stopped (the error says why; Retry
   * starts it again). Null for other nodes and once it has its compact.
   */
  compactState(node: DagNode): MergeState | null {
    const job = this.compactJobs.get(node.id);
    if (job) return { running: true, startedAt: job.startedAt, activity: job.activity, error: null };
    if (!node.compact || node.compactText !== null) return null;
    return {
      running: false,
      startedAt: null,
      activity: null,
      error: this.compactErrors.get(node.id) ?? 'The compact stopped before it was written (was the app closed?).',
    };
  }

  /**
   * Get the compact a compact branch starts from (in the background), save it on the branch, then
   * answer its first message (already saved). Branches forked from the same point share one
   * compact, and one written before for that point is reused.
   */
  startCompact(nodeId: string): void {
    const node = this.repo.getNode(nodeId);
    if (!node) throw notFound('Node');
    if (!node.compact || node.compactText !== null) throw conflict('This branch already has its compact.');
    if (this.isBusy(nodeId)) throw conflict('Its compact is already being written.');
    const job: MergeJob = { startedAt: new Date().toISOString(), activity: 'Writing the compact', abort: new AbortController() };
    this.compactJobs.set(nodeId, job);
    this.compactErrors.delete(nodeId);
    void this.runCompact(node, job);
  }

  private async runCompact(node: DagNode, job: MergeJob): Promise<void> {
    const signal = job.abort.signal;
    try {
      const parent = node.parentIds.length === 1 ? this.repo.getNode(node.parentIds[0]) : null;
      if (!parent) throw new MergeError('The node it was forked from no longer exists, so there is nothing to compact.');
      const text = await this.compactOf(node, parent, signal);
      this.compactJobs.delete(node.id);
      if (!this.repo.getNode(node.id)) return; // deleted meanwhile
      this.repo.setCompactText(node.id, text);
      const last = this.repo.listMessages(node.id).at(-1);
      if (last?.role === 'user') this.answerLast(node.id);
    } catch (err) {
      const stopped = signal.aborted;
      this.compactJobs.delete(node.id);
      if (!this.repo.getNode(node.id)) return;
      if (err instanceof MergeError) {
        this.compactErrors.set(node.id, err.message);
      } else if (stopped) {
        this.compactErrors.set(node.id, 'The compact was stopped.');
      } else {
        console.error(`[compact] node ${node.id}:`, err);
        const error = classifyError(err, this.limit?.resetsAt ?? null);
        this.noteFailure(error);
        this.compactErrors.set(node.id, `Could not write the compact: ${error.message}`);
      }
    }
  }

  /**
   * The compact of `parent` at the branch's fork point: one stored earlier, the one being written
   * for another branch, or a new one. It runs on the parent's session at the fork point with the
   * parent's own model and effort, so it reads the parent's prompt cache.
   */
  private compactOf(branch: DagNode, parent: DagNode, signal: AbortSignal): Promise<string> {
    const graph = this.repo.snapshot(parent.projectId);
    const upto = branch.forkPoint ?? graph.messages(parent.id).length;
    const stored = this.repo.getCompact(parent.id, upto);
    if (stored !== null) return Promise.resolve(stored);

    const key = `${parent.id}:${upto}`;
    let draft = this.compactDrafts.get(key);
    if (!draft) {
      const turns = fullSegments(graph, parent.id, upto).flatMap(segmentTurns);
      if (!turns.some((t) => t.role === 'assistant')) {
        return Promise.reject(new MergeError(`"${parent.title}" has no replies yet, so there is nothing to compact.`));
      }
      const ctx: ReplyContext = {
        nodeId: parent.id,
        workDir: this.workspaces.prepare(this.repo.getProject(parent.projectId)!),
        request: { system: this.systemOf(parent.projectId), turns: [...turns, { role: 'user', content: COMPACT_INSTRUCTION }] },
        message: COMPACT_INSTRUCTION,
        // The parent's session as it was at the fork (it goes on in a copy); without one, the transcript.
        session: branch.forkSession && this.hasSession(parent.projectId, branch.forkSession)
          ? { mode: 'fork', sessionId: branch.forkSession, preamble: null, transcript: [] }
          : { mode: 'new', sessionId: null, preamble: null, transcript: turns },
        model: parent.model,
        effort: parent.effort,
        edit: null,
        mcpUrl: this.mcpUrl(parent.id),
      };
      const abort = new AbortController();
      const promise = this.sandboxFor(parent)
        .then((sandbox) => this.twice(() => this.llm.compact({ ...ctx, sandbox }, abort.signal), abort.signal))
        .then((text) => {
          this.repo.saveCompact(parent.id, upto, text);
          return text;
        })
        .finally(() => this.compactDrafts.delete(key));
      draft = { promise, abort, users: 0 };
      this.compactDrafts.set(key, draft);
    }
    const shared = draft;
    shared.users++;
    return new Promise<string>((resolve, reject) => {
      let waiting = true;
      const done = () => {
        if (!waiting) return false;
        waiting = false;
        shared.users--;
        signal.removeEventListener('abort', onAbort);
        return true;
      };
      // This branch stops waiting; the compact itself stops only once no branch waits for it.
      const onAbort = () => {
        if (!done()) return;
        if (shared.users === 0) shared.abort.abort();
        reject(new Error('The compact was stopped.'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      shared.promise.then(
        (text) => done() && resolve(text),
        (err: unknown) => done() && reject(err),
      );
    });
  }

  /** When the node's reply started and what it is doing, or null if nothing is running. */
  status(nodeId: string): RunStatus | null {
    const run = this.runs.get(nodeId);
    return run ? { startedAt: run.startedAt, activity: run.activity, approval: this.approvalOf(run) } : null;
  }

  /**
   * May the reply running on `nodeId` ask another node now? Each user message allows `askLimit`
   * questions; after that a question waits until the user allows it (which grants `askLimit` again)
   * or denies it, or counts as unanswered after a while (the user is probably away). Questions
   * asked while others wait join them, so one decision covers all of them.
   * `from`: the asking node's title, when a node asked by this reply asks further (it counts here).
   */
  allowAsk(nodeId: string, ask: { nodeTitle: string; from: string | null; question: string }, signal: AbortSignal): Promise<AskOutcome> {
    const run = this.runs.get(nodeId);
    if (!run) return Promise.resolve({ decision: 'no-reply' });
    if (run.asksLeft > 0) {
      run.asksLeft--;
      return Promise.resolve({ decision: 'allowed', freeLeft: run.asksLeft });
    }
    return new Promise((resolve) => {
      if (!run.waiting) {
        run.waiting = {
          asks: [],
          expiresAt: new Date(Date.now() + this.approvalTimeoutMs).toISOString(),
          timer: setTimeout(() => this.settleAsks(run, 'away'), this.approvalTimeoutMs),
        };
      }
      const entry = {
        ...ask,
        decide: (d: AskDecision) => resolve(d === 'allowed' ? { decision: 'allowed', freeLeft: run.asksLeft } : { decision: d }),
      };
      run.waiting.asks.push(entry);
      // The question was given up (the CLI stopped): it no longer waits.
      signal.addEventListener('abort', () => {
        if (!run.waiting?.asks.includes(entry)) return;
        run.waiting.asks = run.waiting.asks.filter((a) => a !== entry);
        if (run.waiting.asks.length === 0) this.settleAsks(run, 'denied');
        else this.emit(run, { type: 'approval', approval: this.approvalOf(run) });
        resolve({ decision: 'denied' });
      }, { once: true });
      run.activity = 'Waiting for your approval';
      this.emit(run, { type: 'approval', approval: this.approvalOf(run) });
    });
  }

  /** The user allowed or denied the questions the node's reply waits on. False if none wait. */
  decideAsks(nodeId: string, allow: boolean): boolean {
    const run = this.runs.get(nodeId);
    return run ? this.settleAsks(run, allow ? 'allowed' : 'denied') : false;
  }

  private settleAsks(run: Run, decision: AskDecision): boolean {
    const waiting = run.waiting;
    if (!waiting) return false;
    clearTimeout(waiting.timer);
    run.waiting = null;
    // Allowing resets the count: the waiting questions use the first of the newly free ones.
    if (decision === 'allowed') run.asksLeft = Math.max(0, this.askLimit - waiting.asks.length);
    run.activity = 'Thinking';
    this.emit(run, { type: 'approval', approval: null });
    for (const a of waiting.asks) a.decide(decision);
    return true;
  }

  private approvalOf(run: Run) {
    const w = run.waiting;
    if (!w) return null;
    return { asks: w.asks.map(({ nodeTitle, from, question }) => ({ nodeTitle, from, question })), limit: this.askLimit, expiresAt: w.expiresAt };
  }

  private emit(run: Run, event: ChatStreamEvent): void {
    run.listeners.forEach((l) => l(event));
  }

  isTitling(nodeId: string): boolean {
    return this.titling.has(nodeId);
  }

  /** The usage limit, if close to it or reached; null once a known reset time has passed. */
  usage(): UsageLimit | null {
    if (this.limit?.resetsAt && Date.parse(this.limit.resetsAt) <= Date.now()) this.limit = null;
    return this.limit;
  }

  /** Record a failed model call made outside a run (e.g. a result draft), in case it hit the limit. */
  noteFailure(error: ProviderError): void {
    if (error.kind === 'usage_limit') this.limitReached(error.resetsAt);
  }

  /**
   * Save the user message and start the reply in the background. Returns the saved message.
   * Attachments must already be validated (`Workspaces.validate`).
   */
  start(nodeId: string, content: string, attachments: Attachment[] = []): Message {
    const node = this.requireWritable(nodeId);
    // Plan the provider session before saving the message (it depends on what the node had so far).
    const session = this.planFor(this.repo.snapshot(node.projectId), nodeId);
    const userMessage = this.repo.addMessage(nodeId, 'user', content, { attachments });
    this.launch(node, session, { content, attachments });
    return userMessage;
  }

  /**
   * Answer the node's last message again: it got no reply (the reply failed or was stopped early).
   * A merge node that stopped before its first message starts the merge again.
   */
  retry(nodeId: string): void {
    const pending = this.repo.getNode(nodeId);
    if (pending?.mergePrompt != null && this.repo.listMessages(nodeId).length === 0) return this.startMerge(nodeId);
    if (pending?.compact && pending.compactText === null && !this.isBusy(nodeId)) return this.startCompact(nodeId);
    this.answerLast(nodeId);
  }

  /** Answer the node's last message, a saved user message that has no reply yet. */
  private answerLast(nodeId: string): void {
    const node = this.requireWritable(nodeId);
    const graph = this.repo.snapshot(node.projectId);
    const last = graph.messages(nodeId).at(-1);
    if (last?.role !== 'user') throw conflict('The last message already has a reply.');
    this.launch(node, this.planFor(graph, nodeId, { retry: true }), { content: last.content, attachments: last.attachments });
  }

  /**
   * Watch a node's running reply. The listener first gets a snapshot of the reply so far (unless
   * `snapshot: false`), then every new event.
   * Returns an unsubscribe function, or null if nothing is running.
   */
  subscribe(nodeId: string, listener: Listener, { snapshot = true } = {}): (() => void) | null {
    const run = this.runs.get(nodeId);
    if (!run) return null;
    if (snapshot) {
      listener({
        type: 'snapshot',
        text: run.text,
        toolCalls: [...run.toolCalls.values()],
        thinking: run.thinking,
        startedAt: run.startedAt,
        approval: this.approvalOf(run),
      });
    }
    run.listeners.add(listener);
    return () => run.listeners.delete(listener);
  }

  /**
   * Attach branches the model proposed (fork_branches) to the node's running reply, replacing an
   * earlier proposal. False if no reply is running there.
   */
  propose(nodeId: string, proposal: ForkProposal): boolean {
    const run = this.runs.get(nodeId);
    if (!run) return false;
    run.proposal = proposal;
    return true;
  }

  /** Stop a running reply (what arrived so far is kept), a merge drafting its results, or a compact. */
  stop(nodeId: string): void {
    this.runs.get(nodeId)?.abort.abort();
    this.merges.get(nodeId)?.abort.abort();
    this.compactJobs.get(nodeId)?.abort.abort();
  }

  private requireWritable(nodeId: string): DagNode {
    const node = this.repo.getNode(nodeId);
    if (!node) throw notFound('Node');
    if (this.runs.has(nodeId)) throw conflict('A reply is already being generated for this node.');
    if (this.merges.has(nodeId)) throw conflict('This merge is still writing its results; it starts on its own when they are done.');
    if (node.mergePrompt !== null && node.mergeResults === null) {
      throw conflict('This merge has not finished writing its results. Retry it first.');
    }
    if (this.compactJobs.has(nodeId)) throw conflict('This branch is still waiting for its compact; it starts on its own once it is written.');
    if (node.compact && node.compactText === null) throw conflict('This branch has no compact yet. Retry it first.');
    const holder = node.direct ? this.folderHolder(node.projectId, node.id) : null;
    if (holder) throw conflict(folderBusyMessage(holder));
    return node;
  }

  /**
   * The node of the project replying in the project folder itself right now (`DagNode.direct`), if
   * any besides `exceptId`. Only one such reply runs at a time: they would edit the same files.
   */
  folderHolder(projectId: string, exceptId?: string): FolderHolder | null {
    for (const run of this.runs.values()) {
      if (!run.direct || run.projectId !== projectId || run.nodeId === exceptId) continue;
      return { id: run.nodeId, title: this.repo.getNode(run.nodeId, { includeDeleted: true })?.title ?? 'Another node' };
    }
    return null;
  }

  /** For a node working in the project folder: the other node replying there now (it has to wait). */
  folderBusy(node: DagNode): FolderHolder | null {
    return node.direct ? this.folderHolder(node.projectId, node.id) : null;
  }

  /** Start answering the node's last (already saved) user message. A node marked done is open again. */
  private launch(node: DagNode, session: SessionPlan, pending: Pending): void {
    if (node.status === 'finished') this.repo.setStatus(node.id, 'open');
    const workDir = this.workspaces.prepare(this.repo.getProject(node.projectId)!);
    const request = buildChatRequest(this.repo.snapshot(node.projectId), node.id, [], this.systemOf(node.projectId));
    const run: Run = {
      nodeId: node.id,
      projectId: node.projectId,
      direct: node.direct,
      startedAt: new Date().toISOString(),
      activity: 'Starting',
      text: '',
      toolCalls: new Map(),
      thinking: false,
      sessionId: null,
      model: null,
      proposal: null,
      asksLeft: this.askLimit,
      waiting: null,
      told: [],
      toldPages: [],
      sandboxed: node.sandboxed && !node.direct,
      listeners: new Set(),
      abort: new AbortController(),
    };
    this.runs.set(node.id, run);
    const making = this.makingPlugin(node.projectId);
    const ctx: ReplyContext = {
      nodeId: node.id, workDir, request, message: withAttachments(pending.content, pending.attachments), session,
      model: node.model, effort: node.effort, edit: null, mcpUrl: this.mcpUrl(node.id), sandbox: null,
      ...(making ? { readable: [making.reference] } : {}),
    };
    void this.execute(run, ctx, pending);
  }

  /**
   * Get the run ready: the node's own editable copy of the project (created if needed; a provider
   * that can't edit runs read-only), the sandbox if the node runs in one, and the message with the
   * notes the model needs: where its copy is (the first message that runs with it), and that the
   * reply now runs in the sandbox, or outside it again (paths differ between the two).
   */
  private async prepare(run: Run, ctx: ReplyContext, pending: Pending): Promise<ReplyContext> {
    const node = this.repo.getNode(ctx.nodeId)!;
    const project = this.repo.getProject(node.projectId)!;
    // A node working in the project folder edits it directly: no copy, never in the sandbox.
    if (node.direct) return this.prepareDirect(node, project, ctx, pending);
    let copy: NodeWorktree | null = null;
    if (this.llm.canEdit) {
      run.activity = 'Preparing files';
      copy = await this.worktrees.ensure(project, this.repo.snapshot(node.projectId), node).catch((err: unknown) => {
        throw new Error(`Could not prepare this node's copy of the project: ${err instanceof Error ? err.message : String(err)}`);
      });
      if (!node.gitBranch) this.repo.setGitInfo(node.id, copy.branch, null);
    }
    const sandbox = run.sandboxed
      ? await this.sandbox.prepare(project, node, copy, (text) => (run.activity = text))
      : null;
    // In the sandbox, paths are the container's.
    const local = (p: string) => (sandbox ? containerPath(p) : p);

    const graph = this.repo.snapshot(node.projectId);
    const notes: string[] = [];
    const wasSandboxed = lastReplySandboxed(graph, node.id);
    // The notes aren't saved with the messages, so a conversation started over from its transcript needs them again.
    const startsOver = ctx.session.transcript.length > 0;
    if (sandbox && (!wasSandboxed || startsOver)) notes.push(sandboxNote({ hostWorkDir: ctx.workDir, workDir: sandbox.workDir, editDir: sandbox.editDir }));
    if (!sandbox && wasSandboxed) notes.push(hostNote({ hostWorkDir: ctx.workDir, workDir: containerPath(ctx.workDir), editDir: copy?.editDir ?? null }));
    const firstReply = !graph.messages(node.id).some((m) => m.role === 'assistant');
    if (copy && (copy.created || firstReply || startsOver)) {
      notes.push(editNote({ dir: local(copy.editDir), branch: copy.branch, merged: copy.merged, conflicts: copy.conflicts, fromProject: copy.fromProject, sandboxed: sandbox != null }));
    }
    const attachments = pending.attachments.map((a) => ({ ...a, path: local(a.path) }));
    const message = [...notes, withAttachments(pending.content, attachments)].join('\n\n');
    return { ...ctx, message, edit: copy ? { dir: copy.editDir } : null, sandbox };
  }

  /**
   * A node working in the project folder: it edits the folder itself (the project must be a git
   * repository, like for copies, so forks and merges from it can start from its files). Its first
   * reply is told where it works; leaving the sandbox (a branch of a sandboxed node) is said too.
   */
  private async prepareDirect(node: DagNode, project: Project, ctx: ReplyContext, pending: Pending): Promise<ReplyContext> {
    if (!this.llm.canEdit) return { ...ctx, message: withAttachments(pending.content, pending.attachments) };
    await this.worktrees.setUp(project);
    const graph = this.repo.snapshot(node.projectId);
    const notes: string[] = [];
    if (lastReplySandboxed(graph, node.id)) notes.push(hostNote({ hostWorkDir: ctx.workDir, workDir: containerPath(ctx.workDir), editDir: null }));
    if (ctx.session.transcript.length > 0 || !graph.messages(node.id).some((m) => m.role === 'assistant')) {
      notes.push(directNote({ dir: ctx.workDir, branch: await this.worktrees.checkedOut(project) }));
    }
    const message = [...notes, withAttachments(pending.content, pending.attachments)].join('\n\n');
    return { ...ctx, message, edit: { dir: ctx.workDir }, sandbox: null };
  }

  private async scrubCopy(nodeId: string): Promise<void> {
    const node = this.repo.getNode(nodeId, { includeDeleted: true });
    if (!node?.gitBranch) return;
    try {
      const removed = await this.worktrees.scrub(this.repo.getProject(node.projectId)!, nodeId);
      if (removed.length) console.warn(`[sandbox] node ${nodeId}: removed git folders the model made in its copy: ${removed.join(', ')}`);
    } catch (err) {
      console.error(`[sandbox] node ${nodeId}: checking the copy failed:`, err);
    }
  }

  /**
   * Count the files the node's copy changes, for the graph card. Nothing is committed here: the
   * copy is committed when the user applies it, or by the model itself (forks and merges start
   * from the files on disk).
   */
  private async countEdits(nodeId: string): Promise<void> {
    const node = this.repo.getNode(nodeId);
    if (!node?.gitBranch) return;
    const project = this.repo.getProject(node.projectId)!;
    try {
      this.repo.setGitInfo(nodeId, node.gitBranch, await this.worktrees.countChanges(project, nodeId, node.targetBranch));
    } catch (err) {
      console.error(`[git] node ${nodeId}:`, err);
    }
  }

  /**
   * The message with what happened in the knowledge base since the node's last reply: what the user
   * decided on its suggestions, and which pages it read have changed (once per change). It counts
   * as told once a reply is saved, so a retry says it again.
   */
  private withKnowledgeNews(run: Run, ctx: ReplyContext): ReplyContext {
    const outcomes = this.repo.untoldOutcomes(run.nodeId);
    run.told = outcomes.map((o) => o.id);
    const project = this.repo.getProject(run.projectId)!;
    run.toldPages = this.knowledge?.changedSinceRead(project, run.nodeId).filter((p) => !p.told) ?? [];
    const notes = [
      ...(outcomes.length ? [decisionsNote(outcomes.map((o) => o.outcome))] : []),
      ...(run.toldPages.length ? [changedPagesNote(run.toldPages)] : []),
    ];
    return { ...ctx, message: [...notes, ctx.message].join('\n\n') };
  }

  /**
   * Run a model call, and once more if it fails: Claude Code sometimes fails to start and works the
   * second time. Not again if it was stopped or trying again can't help. `startOver` clears what the
   * first try left; false: it got too far to be tried again.
   */
  private async twice<T>(work: () => Promise<T>, signal: AbortSignal, startOver: () => boolean = () => true): Promise<T> {
    try {
      return await work();
    } catch (err) {
      const { kind } = classifyError(err);
      if (signal.aborted || kind === 'usage_limit' || kind === 'billing' || !startOver()) throw err;
      console.warn('[retry] a model call failed, trying once more:', err);
      await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      if (signal.aborted) throw err;
      return work();
    }
  }

  /**
   * The project's plugins: their tools (a model process that started with other ones is restarted,
   * see `Plugins.toolsVersion`) and what they want the model to know, e.g. what the user changed in
   * a plugin's tab. Not in the sandbox, where the model can't reach their tools.
   */
  private async withPlugins(run: Run, ctx: ReplyContext): Promise<ReplyContext> {
    if (!this.plugins || run.sandboxed) return ctx;
    const tools = ctx.mcpUrl ? await this.plugins.toolsVersion(run.projectId) : null;
    const notes = await this.plugins.notes(this.repo.getNode(run.nodeId)!);
    return {
      ...ctx,
      mcpUrl: tools ? `${ctx.mcpUrl}?tools=${tools}` : ctx.mcpUrl,
      message: [...notes.map((n) => `[${n}]`), ctx.message].join('\n\n'),
    };
  }

  private async execute(run: Run, baseCtx: ReplyContext, pending: Pending): Promise<void> {
    const emit = (event: ChatStreamEvent) => this.emit(run, event);
    let failure: ProviderError | null = null;
    let ctx = baseCtx;
    const hasContent = () => run.text !== '' || run.toolCalls.size > 0;

    const reply = async () => {
      for await (const event of this.llm.streamReply(ctx, run.abort.signal)) {
        if (event.type === 'session') {
          run.sessionId = event.sessionId;
        } else if (event.type === 'model') {
          run.model = event.model;
        } else if (event.type === 'usage') {
          // Not shown or stored yet; scripts/check-cache reads it from the provider directly.
        } else if (event.type === 'limit') {
          this.limit = event.limit;
        } else if (event.type === 'thinking') {
          run.thinking = true;
          run.activity = 'Thinking';
          emit({ type: 'thinking' });
        } else if (event.type === 'tool') {
          // Remember where in the text the call started (updates of the same call keep it).
          const offset = run.toolCalls.get(event.call.id)?.offset ?? run.text.length;
          const call = { ...this.withNodeTitle(event.call, run.nodeId), offset };
          run.toolCalls.set(call.id, call);
          run.activity = call.status === 'running' ? toolActivity(call) : 'Thinking';
          emit({ type: 'tool', call });
        } else {
          run.thinking = false;
          run.activity = 'Writing';
          run.text += event.text;
          emit({ type: 'delta', text: event.text });
        }
      }
    };

    try {
      ctx = await this.withPlugins(run, this.withKnowledgeNews(run, await this.prepare(run, baseCtx, pending)));
      // Stopped while the files were being prepared: the provider would never see that abort.
      if (run.abort.signal.aborted) throw new Error('Stopped before the model started.');
      await this.twice(reply, run.abort.signal, () => {
        if (hasContent()) return false; // part of the reply arrived: it is kept as it is
        run.sessionId = null;
        run.thinking = false;
        run.activity = 'Starting';
        return true;
      });
    } catch (err) {
      if (!run.abort.signal.aborted) {
        console.error(`[run] node ${run.nodeId}:`, err);
        failure = classifyError(err, this.limit?.resetsAt ?? null);
        // In the sandbox the login is the token from Sandbox settings, not this machine's.
        if (failure.kind === 'auth' && ctx.sandbox) {
          failure = new ProviderError('auth', 'The sandbox\'s Claude login was refused: the token in Sandbox settings is invalid or expired. Run `claude setup-token` and save the new token there (or check the Bedrock/Vertex variables passed in).');
        }
      }
    }

    // Questions still waiting for approval can't be answered any more (the reply ended or was stopped).
    this.settleAsks(run, 'denied');

    // What a sandboxed model left in its copy that could run code outside (its git link rewritten,
    // nested repositories) is undone before anything on this machine touches the copy.
    if (ctx.edit && ctx.sandbox) await this.scrubCopy(run.nodeId);
    if (ctx.edit) await this.countEdits(run.nodeId);

    // Save the reply, or whatever arrived before a failure or Stop (also on a node deleted
    // mid-reply, so restoring it brings the reply back; not if the node is gone, e.g. the project
    // was reset).
    this.runs.delete(run.nodeId);
    const node = this.repo.getNode(run.nodeId, { includeDeleted: true });
    // Keep the session only if the reply got somewhere. A first reply that failed before writing
    // anything leaves no session behind, so a retry starts that conversation over cleanly.
    if (node && run.sessionId && (hasContent() || !failure)) this.repo.setSessionId(run.nodeId, run.sessionId);
    const saved = hasContent() && node
      ? this.repo.addMessage(run.nodeId, 'assistant', run.text, { toolCalls: [...run.toolCalls.values()], model: run.model, forkProposal: run.proposal, sandboxed: ctx.sandbox != null })
      : null;

    if (saved) {
      this.repo.markTold(run.told);
      this.repo.markPagesTold(run.nodeId, run.toldPages);
      if (!run.sandboxed) this.plugins?.notesDelivered(run.nodeId);
    }

    if (failure) {
      if (failure.kind === 'usage_limit') this.limitReached(failure.resetsAt);
      emit({ type: 'error', error: failure.message, kind: failure.kind, resetsAt: failure.resetsAt });
    } else if (saved) {
      if (this.limit?.status === 'reached') this.limit = null; // a reply went through, so it has reset
      emit({ type: 'done', message: saved });
      if (node) this.maybeTitle(node, ctx.workDir);
    } else {
      emit({ type: 'error', error: 'Stopped before any reply arrived.' });
    }
  }

  /** An ask_node call names the node by id; show its title (also for an id the model shortened). */
  private withNodeTitle(call: ToolCall, nodeId: string): ToolCall {
    if (!call.node || call.node.title) return call;
    const projectId = this.repo.getNode(nodeId)?.projectId;
    const ref = call.node.id;
    const target = this.repo.getNode(ref) ?? (projectId && ref.length >= 6 ? this.repo.listNodes(projectId).find((n) => n.id.startsWith(ref)) : null);
    return target ? { ...call, node: { id: target.id, title: target.title } } : call;
  }

  private limitReached(resetsAt: string | null): void {
    const known = this.limit?.status === 'reached' ? this.limit : null;
    this.limit = {
      status: 'reached',
      resetsAt: resetsAt ?? known?.resetsAt ?? null,
      limitType: known?.limitType ?? null,
      utilization: 1,
    };
  }

  /**
   * After a node's first reply, let a small model replace a title taken from the prompt with a
   * short one. Runs in the background; a rename by the user in the meantime wins.
   */
  private maybeTitle(node: DagNode, workDir: string): void {
    if (node.titleSource !== 'prompt' || !this.llm.suggestTitle) return;
    const messages = this.repo.listMessages(node.id);
    if (messages.filter((m) => m.role === 'assistant').length !== 1) return;
    const prompt = messages.find((m) => m.role === 'user')?.content ?? '';
    const reply = messages.find((m) => m.role === 'assistant')?.content ?? '';

    this.titling.add(node.id);
    this.llm
      .suggestTitle({ prompt, reply, workDir }, AbortSignal.timeout(90_000))
      .then((raw) => {
        const title = cleanTitle(raw);
        if (title && this.repo.getNode(node.id)?.titleSource === 'prompt') this.repo.setTitle(node.id, title, 'model');
      })
      .catch((err: unknown) => console.error(`[title] node ${node.id}:`, err))
      .finally(() => this.titling.delete(node.id));
  }
}

/** A merge that can't go on for a reason the user can act on (not a model failure). */
class MergeError extends Error {}

/** Why a node working in the project folder can't reply now. */
export function folderBusyMessage(holder: FolderHolder): string {
  return `"${holder.title}" is working in the project folder right now. Only one node can work there at a time: wait until it has finished (or stop it), then try again.`;
}
