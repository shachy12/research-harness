import type { BranchResult, Effort, ModelOption, ToolCall, UsageLimit } from '@harness/shared';
import type { ChatRequest } from '../dag/prompt.ts';
import type { SessionPlan } from '../dag/session.ts';

export type ReplyEvent =
  | { type: 'thinking' }
  | { type: 'text'; text: string }
  /** A tool call started (status 'running') or finished; later events replace earlier ones with the same id. */
  | { type: 'tool'; call: ToolCall }
  /** The provider's session for this node (session-based providers); the server stores it on the node. */
  | { type: 'session'; sessionId: string }
  /** The provider reported the usage limit: close to it, reached, or fine again (null). */
  | { type: 'limit'; limit: UsageLimit | null }
  /** The model actually answering (its full id), as the provider reports it; saved on the reply. */
  | { type: 'model'; model: string }
  /** Input tokens of the reply, split by prompt cache use (sent once, at the end; see check-cache). */
  | { type: 'usage'; usage: TokenUsage };

export interface TokenUsage {
  /** Read without the cache. */
  input: number;
  cacheRead: number;
  cacheWrite: number;
}

/**
 * Everything a provider might need for one model call. Stateless providers (the API) use `request`,
 * the full prompt. Session-based providers (Claude Code) use `session` and `message`.
 */
export interface ReplyContext {
  nodeId: string;
  /** The project's working folder: session-based providers run there (and can read files only there). */
  workDir: string;
  /** Full context as turns, ending with the new message (or the draft instruction). */
  request: ChatRequest;
  /** Just the new user message, including any attachment note (or the draft instruction). */
  message: string;
  session: SessionPlan;
  /** The node's model and effort; null means the provider's default. */
  model: string | null;
  effort: Effort | null;
  /**
   * The node's editable copy of the project (null if the provider can't edit): the model may create
   * and change files inside `dir` and nowhere else. Null: read-only, as before.
   */
  edit: { dir: string } | null;
  /**
   * This node's endpoint on the harness MCP server (fork_branches, ask_node; see tools/harness.ts),
   * or null when the server doesn't offer it (tests). Providers without MCP support ignore it.
   */
  mcpUrl: string | null;
  /**
   * Run in a Docker container instead of on this machine (secure mode; see sandbox/service.ts).
   * Null: on this machine. Paths in `message` are already the container's.
   */
  sandbox?: SandboxRun | null;
  /** Folders outside the project it may read as well (a reply that makes a plugin: the guide and examples). */
  readable?: string[];
}

/** How to run the CLI in the sandbox: everything decided except the CLI's own arguments. */
export interface SandboxRun {
  docker: { command: string; prefixArgs?: string[] };
  image: string;
  /** Host folders the container sees (the project read-only, the node's copy writable, …). */
  mounts: { source: string; target: string; readonly: boolean }[];
  /** Variables with secrets (login token, user's variables): set on the docker process and passed by name only. */
  secretEnv: Record<string, string>;
  /** Other variables, on the command line. */
  env: Record<string, string>;
  /** The Docker network it runs on: internal, its only way out the egress proxy (null: tests). */
  network: string | null;
  /** The project folder inside the container: the CLI's working folder (its sessions belong to it). */
  workDir: string;
  /** The node's copy inside the container (null: read-only runs such as ask_node answers). */
  editDir: string | null;
  /** `uid:gid` on Linux and macOS, so files it makes belong to the user; null on Windows. */
  user: string | null;
  /** Host folder for each run's throwaway home folder (its Claude folder, with the session copied in). */
  runsDir: string;
  /** Host folder with the MCP stub (mounted read-only at /opt/harness). */
  stubDir: string;
  /** Marks this app's containers, so leftovers can be removed. */
  label: string;
}

/** The models a provider offers and what a node without its own setting uses. */
export interface ModelCatalog {
  models: ModelOption[];
  defaultModel: string;
  defaultEffort: Effort;
  /** See ModelsResponse.forkKeepsCache. */
  forkKeepsCache: boolean;
}

/**
 * What the app needs from a model provider. Each provider (Claude API, Claude Code, later others)
 * implements this with its own official SDK or CLI, so the rest of the app is provider-neutral.
 */
export interface LLMProvider {
  /** The backend, shown in the header, e.g. "Claude Code" (models are chosen per node and project). */
  readonly label: string;
  /** e.g. 'claude-code', 'placeholder'. */
  readonly kind: string;
  /** The provider can let the model edit files (see `ReplyContext.edit`). */
  readonly canEdit: boolean;
  /** Whether a session it reported can still be continued (`workDir`: the project's folder). Absent: always. */
  hasSession?(sessionId: string, workDir: string): boolean;
  /** The models the pickers offer (may ask the provider's API). */
  models(): Promise<ModelCatalog>;
  /** Stream the assistant's reply to the new message. */
  streamReply(ctx: ReplyContext, signal: AbortSignal): AsyncIterable<ReplyEvent>;
  /**
   * Answer a question from another node, from this node's full context (ask_node). Like
   * draftResult, it must not change the node's conversation. Absent: the provider can't.
   */
  askNode?(ctx: ReplyContext, signal: AbortSignal): Promise<{ answer: string; usage: TokenUsage | null }>;
  /** Write a branch's result report from its full context; must not change the node's conversation. */
  draftResult(ctx: ReplyContext, signal: AbortSignal): Promise<BranchResult>;
  /**
   * Write a compact of the node's conversation (`ctx.message` is the instruction) for a branch that
   * starts from it. Like askNode, it must not change the node's conversation, and should run the
   * way the node's replies do, so it reads the node's prompt cache.
   */
  compact(ctx: ReplyContext, signal: AbortSignal): Promise<string>;
  /**
   * A short title (3–7 words) for a conversation, from its first message and the start of the
   * reply. Runs on a small, cheap model and leaves the node's conversation untouched.
   */
  suggestTitle?(input: { prompt: string; reply: string; workDir: string }, signal: AbortSignal): Promise<string>;
  /** The node won't receive more messages for now (forked, finished): free any resources held for it. */
  release?(nodeId: string): void;
  /** The server is shutting down. */
  dispose?(): void;
}
