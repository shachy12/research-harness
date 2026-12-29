import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { type DagNode, type ForkProposal, type KnowledgePage, type Suggestion, MAIN_PAGE, MAX_PAGE_CHARS, nameOfPath, ancestors } from '@harness/shared';
import { Hono } from 'hono';
import { z } from 'zod/v4';
import { untrustedContext } from '../dag/context.ts';
import { buildChatRequest } from '../dag/prompt.ts';
import type { GraphSnapshot } from '../dag/graph.ts';
import type { Repository } from '../db/repository.ts';
import { type Knowledge, describe, occurrences } from '../knowledge.ts';
import { classifyError } from '../llm/errors.ts';
import type { LLMProvider, ReplyContext } from '../llm/index.ts';
import { HttpError, notFound } from '../routes/errors.ts';
import type { RunManager } from '../runs.ts';
import type { Workspaces } from '../workspace.ts';

/**
 * The harness's own MCP server: tools that let the model work with the research graph.
 *
 *   fork_branches  propose branches of the current node; the user reviews and starts them
 *   ask_node       ask an earlier node (e.g. a branch merged here) a question about its conversation
 *   list_pages, read_page        the project's knowledge base (knowledge.ts)
 *   suggest_edit, suggest_page, suggest_move, suggest_folder
 *                                suggest a change to it; the user accepts or rejects it
 *
 * Each node has its own endpoint, `/api/mcp/<nodeId>`, so the tools know which node calls them
 * without the model naming it. The tool definitions are the same for every node: they are part of
 * the prompt, and identical prompts let sibling branches share the prompt cache.
 */

/** A tool call the model got wrong (unknown node, nothing running, …): sent back to it as an error. */
export class ToolError extends Error {}

const forkInput = {
  branches: z
    .array(z.object({
      prompt: z.string().trim().min(1).describe(
        "The branch's first message, sent as the user's message that starts it: a self-contained instruction saying what this branch should investigate or do. The branch sees this whole conversation, including the reply you are writing now.",
      ),
      title: z.string().trim().min(1).max(80).optional().describe('A short title for the graph (3-7 words).'),
    }))
    .min(1)
    .max(12),
};

const askInput = {
  nodeId: z.string().trim().min(1).describe('The id of the node to ask, as given in a merge note.'),
  question: z.string().trim().min(1).describe('A specific, self-contained question. The node does not see your conversation.'),
};

const pageRef = z.string().trim().min(1).describe('The page: its path as list_pages gives it (e.g. "attacks.md").');
const reasonInput = z.string().trim().min(1).max(500).describe('One sentence for the user: why this change, and what it rests on.');

const replacesInput = z.array(z.string().trim().min(6)).max(20).optional().describe('Ids of your own undecided suggestions that this one takes the place of.');

const readPageInput = { page: pageRef };

const suggestEditInput = {
  page: pageRef,
  old_string: z.string().min(1).max(MAX_PAGE_CHARS).describe('The text to replace, copied exactly from the page (Markdown as written). It must occur exactly once. To insert text, take the line next to it and repeat that line in new_string.'),
  new_string: z.string().max(MAX_PAGE_CHARS).describe('The text to put in its place (empty: remove it).'),
  reason: reasonInput,
  replaces: replacesInput,
};

const suggestPageInput = {
  title: z.string().trim().min(1).max(120).describe('The page title: a topic, not a task.'),
  content: z.string().trim().min(1).max(MAX_PAGE_CHARS).describe('The page in Markdown, without its title.'),
  folder: z.string().trim().min(1).optional().describe('The folder it goes in (e.g. "attacks"); made if it does not exist. Left out: top level.'),
  reason: reasonInput,
  replaces: replacesInput,
};

const suggestMoveInput = {
  from: z.string().trim().min(1).describe('The page ("attacks.md") or folder ("attacks/") to move, as list_pages gives it.'),
  to: z.string().trim().min(1).describe('Its new path: "crypto/attacks.md" for a page, "crypto/attacks" for a folder. For a page also just a folder, ending in "/". Folders that do not exist are made.'),
  title: z.string().trim().min(1).max(120).optional().describe('The page\'s new title. Needed to rename a page: its title is not taken from the path.'),
  reason: reasonInput,
  replaces: replacesInput,
};

const suggestFolderInput = {
  path: z.string().trim().min(1).describe('The new folder, e.g. "attacks" or "attacks/lattice".'),
  reason: reasonInput,
  replaces: replacesInput,
};

const LIST_PAGES_DESCRIPTION = `List the pages of the project's knowledge base: Markdown pages, organized by topic in folders, that record what this research has established. The user owns them and every conversation of the project can read them.
main.md is the main page: what the research is about, where it stands, and links to the other pages.
Look here first when a question may build on earlier work. Pages can change at any time: the ones that changed since you read them are marked. A page you have read that is not marked is still as you read it, so don't read it again while you have its text.`;

const READ_PAGE_DESCRIPTION = 'Read a page of the knowledge base, together with your own suggestions for it that the user has not decided on yet.';

const SUGGEST_EDIT_DESCRIPTION = `Suggest an edit to a knowledge base page. The page does not change: the user reviews the suggestion and accepts, rewords or rejects it. Don't wait for that; you are told what they decided with a later message.
When the user asks for suggestions for the knowledge base, call the suggest_ tools for each one: do not only describe them in your reply, and do not ask first, because the user reviews them in the app. Otherwise suggest only when something is settled that the user will want to remember. Keep edits few, small and separate (one point each), in the page's own style. Write for a reader who has not seen this conversation: conclusions, not a log of the work.
To revise a suggestion the user has not decided on (they tell you in the conversation what to change about it), suggest it again in its new form and give the old one's id in replaces: the new one takes its place. Do that right away, do not only answer in text. old_string is still what the page says now, not what you suggested before. Each suggestion's id is in the answer to the call that made it, in read_page and in list_pages.
Say how sure a claim is (verified, tentative or refuted) and cite its source. Keep what was ruled out and why, so nobody repeats it. Never record something this conversation did not establish.
Links: another page by its path relative to this page, as in [Attacks](attacks.md) or [ISD](../attacks/isd.md) (a folder can't be linked); a file of your copy of the project as [main.py](node:this/src/main.py), with the path from the project folder; this conversation as [details](node:this).
Never change the knowledge base's files directly.`;

const SUGGEST_PAGE_DESCRIPTION = `Suggest a new knowledge base page. It is created only if the user accepts it. The rules of suggest_edit apply (when to suggest, how to revise one, how to write, links).
Check list_pages first: prefer an edit to an existing page, and suggest a new one only for a topic that has no place yet. Also suggest a link to the new page where a reader would look for it (the main page, or a page on a related topic); the answer says what its path will be.`;

const SUGGEST_MOVE_DESCRIPTION = `Suggest moving a knowledge base page or folder to another folder, or renaming it (the same folder with another name). Nothing moves until the user accepts it. Links to and from moved pages are kept right automatically: don't suggest edits for them.
Use it when the user asks you to organize the pages, one call per page or folder. The main page (main.md) can't move.`;

const SUGGEST_FOLDER_DESCRIPTION = 'Suggest a new, empty knowledge base folder. Only needed when the user wants an empty one: suggest_page and suggest_move make the folders they name.';

const FORK_DESCRIPTION = `Propose forking this conversation into parallel branches, one per sub-question or direction. Each branch inherits this whole conversation (including the reply you are writing now) and starts with its prompt as its first message.
The branches are not created right away: when your reply ends, the user reviews the proposal, can edit, add or remove branches, and starts them.
Use it when the user asks you to fork or branch out, or when the research clearly splits into independent directions that deserve separate investigation (then say so in your reply).
Calling it again in the same reply replaces the earlier proposal. After calling it, end your reply briefly; don't start the branches' work yourself.`;

const ASK_DESCRIPTION = `Ask an earlier conversation (node) of this research graph a question. Some conversations are not in your context in full: a branch merged into this conversation contributes only its result, and merge notes list such conversations with their node ids.
The node answers from its own full context (its conversation, the files it read, its sources), without changing it. Only nodes this conversation descends from can be asked.
Use it when you need details a result leaves out: evidence, reasoning, exact numbers, sources. Each question runs a model call, so ask specific questions and combine related ones.
A few questions per reply are free; after that each question waits for the user's approval. Each answer says how many free questions are left.`;

/** What the model hears when a question doesn't run. */
const REFUSED = {
  'no-reply': 'Other nodes can only be asked while writing a reply.',
  denied: "The user declined this question. Continue without its answer (asking again later needs the user's approval again).",
  away: "The user did not respond to the request to approve this question; they are probably away. Don't continue the research: end your reply briefly, say what you wanted to ask and why, and wait for the user's instructions.",
};

/** The message the asked node gets, in front of the question. */
export function askMessage(askerTitle: string, question: string): string {
  return `[Another conversation in this research graph, "${askerTitle}", asks this conversation a question. Answer from what this conversation established (findings, reasoning, evidence, sources), self-contained so it can be read without this conversation, and say plainly if this conversation did not cover it. Don't continue the research beyond what the question needs.]\n\n${question}`;
}

/**
 * The node `ref` names, if the asking node may ask it: one of its ancestors (its context, the
 * branches merged into it and what led to them). `ref` is a node id or an unambiguous start of one.
 */
export function askableNode(graph: GraphSnapshot, askerId: string, ref: string): DagNode {
  const allowed = [...ancestors((id) => graph.node(id), askerId)].map((id) => graph.node(id));
  const exact = allowed.find((n) => n.id === ref);
  if (exact) return exact;
  const matches = ref.length >= 6 ? allowed.filter((n) => n.id.startsWith(ref)) : [];
  if (matches.length === 1) return matches[0];
  throw new ToolError(
    `"${ref}" is not a node this conversation descends from, so it can't be asked. Use a node id from a merge note.`,
  );
}

export class HarnessTools {
  private readonly repo: Repository;
  private readonly llm: LLMProvider;
  private readonly runs: RunManager;
  private readonly workspaces: Workspaces;
  private readonly knowledge: Knowledge;
  private readonly mcpUrl: (nodeId: string, chargeTo?: string) => string | null;

  constructor(deps: {
    repo: Repository;
    llm: LLMProvider;
    runs: RunManager;
    workspaces: Workspaces;
    knowledge: Knowledge;
    mcpUrl: (nodeId: string, chargeTo?: string) => string | null;
  }) {
    this.repo = deps.repo;
    this.llm = deps.llm;
    this.runs = deps.runs;
    this.workspaces = deps.workspaces;
    this.knowledge = deps.knowledge;
    this.mcpUrl = deps.mcpUrl;
  }

  /** fork_branches: attach the proposal to the node's running reply; it is saved with the reply. */
  proposeBranches(nodeId: string, branches: { prompt: string; title?: string }[]): string {
    const proposal: ForkProposal = { branches: branches.map((b) => ({ prompt: b.prompt, title: b.title ?? null })) };
    if (!this.runs.propose(nodeId, proposal)) {
      throw new ToolError('Branches can only be proposed while writing a reply in an open conversation.');
    }
    const n = proposal.branches.length;
    return `Proposed ${n} ${n === 1 ? 'branch' : 'branches'}. When your reply ends, the user reviews the proposal and starts the branches (possibly edited). Nothing has been created yet.`;
  }

  /** list_pages: the pages and folders as an indented list, and where the files are (for Grep). */
  listPages(nodeId: string): string {
    const { project } = this.nodeAndProject(nodeId);
    const pages = this.knowledge.pages(project);
    const mine = this.pendingOf(nodeId, project.id);
    const changed = new Set(this.knowledge.changedSinceRead(project, nodeId).map((p) => p.page));
    const row = (path: string, text: string) => ({ path, line: `${'  '.repeat(path.split('/').length - 1)}- ${text}` });
    const list = [
      ...this.knowledge.folders(project).map((f) => row(f, `${f}/`)),
      ...pages.map((p) => row(p.path, `${p.path}: ${p.title}${p.path === MAIN_PAGE ? ' (the main page)' : ''}${changed.has(p.path) ? ' (changed since you read it)' : ''}`)),
    ].sort((a, b) => comparePaths(a.path, b.path)).map((r) => r.line).join('\n');
    return [
      `Pages and folders:\n${list}`,
      `The files are in ${this.knowledge.folderOf(project)}: you may search them with Grep, but read a page with read_page and never change the files directly.`,
      ...(mine.length ? [`Your suggestions waiting for the user:\n${mine.map(shortSuggestion).join('\n')}`] : []),
    ].join('\n\n');
  }

  /** read_page: the page's text, then the caller's own suggestions for it that are still undecided. */
  readPage(nodeId: string, chargeTo: string, ref: string): string {
    const { project } = this.nodeAndProject(nodeId);
    const page = this.findPage(nodeId, ref);
    const mine = this.pendingOf(nodeId, project.id).filter((s) => s.kind === 'edit' && s.page === page.path);
    const pending = mine.map((s) => `Suggestion ${shortId(s)}, replace:\n${s.oldText}\nwith:\n${s.newText || '(nothing)'}`).join('\n\n');
    // A node that is only being asked something forgets what it read.
    const { content } = nodeId === chargeTo ? this.knowledge.readFor(project, nodeId, page) : this.knowledge.read(project, page);
    return content + (mine.length ? `\n\n[Not in the page: your edits of it that wait for the user]\n${pending}` : '');
  }

  /** suggest_edit: save the suggestion for the user, if its text is in the page exactly once. */
  suggestEdit(nodeId: string, chargeTo: string, edit: { page: string; old_string: string; new_string: string; reason: string; replaces?: string[] }): string {
    this.requireReply(nodeId, chargeTo);
    const { project } = this.nodeAndProject(nodeId);
    const replaces = this.ownPending(nodeId, project.id, edit.replaces);
    const page = this.findPage(nodeId, edit.page);
    const oldText = edit.old_string.replaceAll('\r\n', '\n');
    const newText = this.ownLinks(nodeId, edit.new_string);
    const content = this.knowledge.read(project, page).content;
    const found = occurrences(content, oldText);
    if (found === 0) throw new ToolError(`old_string is not in ${page.path}. Read the page again and copy the text exactly (from the page itself, not from a suggestion).`);
    if (found > 1) throw new ToolError(`old_string is in ${page.path} more than once. Include more of the text around it.`);
    if (oldText === newText) throw new ToolError('new_string is the same as old_string.');
    // Two edits of the same text can't both be accepted: usually a revision that didn't say so.
    const overlapping = this.pendingOf(nodeId, project.id).find((s) =>
      s.kind === 'edit' && s.page === page.path && s.oldText !== oldText && !replaces.includes(s.id) && overlap(content, s.oldText!, oldText));
    if (overlapping) {
      throw new ToolError(`This changes the same text as your suggestion ${shortId(overlapping)}, which the user has not decided on. To put this one in its place, repeat the call with replaces: ["${shortId(overlapping)}"].`);
    }
    return this.suggest(nodeId, { kind: 'edit', page: page.path, title: null, oldText, newText, reason: edit.reason }, replaces);
  }

  /** suggest_page: save the suggested page for the user. */
  suggestPage(nodeId: string, chargeTo: string, page: { title: string; content: string; folder?: string; reason: string; replaces?: string[] }): string {
    this.requireReply(nodeId, chargeTo);
    const { project } = this.nodeAndProject(nodeId);
    const replaces = this.ownPending(nodeId, project.id, page.replaces);
    const folder = this.knowledge.folderPath(project, page.folder ?? '');
    const answer = this.suggest(nodeId, { kind: 'page', page: folder || null, title: page.title, oldText: null, newText: this.ownLinks(nodeId, page.content), reason: page.reason }, replaces);
    return `${answer} Its path will be ${this.knowledge.newPagePath(project, page.title, folder)}.`;
  }

  /** suggest_move: another place or name for a page or folder. */
  suggestMove(nodeId: string, chargeTo: string, move: { from: string; to: string; title?: string; reason: string; replaces?: string[] }): string {
    this.requireReply(nodeId, chargeTo);
    const { project } = this.nodeAndProject(nodeId);
    const item = this.knowledge.item(project, move.from);
    if (!item) throw new ToolError(`There is no page or folder "${move.from}". Use a path from list_pages.`);
    const to = this.knowledge.destination(project, item, move.to);
    const title = item.page && move.title && move.title !== item.page.title ? move.title : null;
    const problem = this.knowledge.moveProblem(project, item, to) ?? (to === item.path && !title ? 'It is there already.' : null);
    if (problem) throw new ToolError(problem);
    // One place per page or folder: a new suggestion takes the place of the earlier one.
    const earlier = this.pendingOf(nodeId, project.id).filter((s) => s.kind === 'move' && s.page === item.path).map((s) => s.id);
    const answer = this.suggest(nodeId, { kind: 'move', page: item.path, title, oldText: null, newText: to, reason: move.reason },
      [...this.ownPending(nodeId, project.id, move.replaces), ...earlier]);
    const renamed = item.page && !title && nameOfPath(to) !== nameOfPath(item.path);
    return renamed ? `${answer} The page keeps its title "${item.page!.title}": call this again with a title if that should change too.` : answer;
  }

  /** suggest_folder: an empty folder. */
  suggestFolder(nodeId: string, chargeTo: string, folder: { path: string; reason: string; replaces?: string[] }): string {
    this.requireReply(nodeId, chargeTo);
    const { project } = this.nodeAndProject(nodeId);
    const path = this.knowledge.folderPath(project, folder.path);
    if (!path) throw new ToolError('That is not a name for a folder.');
    if (this.knowledge.folders(project).includes(path)) throw new ToolError(`There is a folder "${path}" already.`);
    return this.suggest(nodeId, { kind: 'folder', page: path, title: null, oldText: null, newText: '', reason: folder.reason },
      this.ownPending(nodeId, project.id, folder.replaces));
  }

  private suggest(nodeId: string, s: Pick<Suggestion, 'kind' | 'page' | 'title' | 'oldText' | 'newText' | 'reason'>, replaces: string[]): string {
    const { node } = this.nodeAndProject(nodeId);
    const untrusted = untrustedContext(this.repo.snapshot(node.projectId), nodeId);
    const { suggestion, replaced } = this.repo.addSuggestion({ ...s, projectId: node.projectId, nodeId, untrusted }, replaces);
    return `Suggested, id ${shortId(suggestion)}${replaced ? ' (in place of your earlier suggestion)' : ''}. The user reviews it; nothing has changed yet. Continue without waiting.`;
  }

  /** Suggestions belong to the reply the user is reading, not to a node that is only being asked something. */
  private requireReply(nodeId: string, chargeTo: string): void {
    if (nodeId !== chargeTo || !this.runs.isRunning(nodeId)) {
      throw new ToolError('Changes to the knowledge base can only be suggested while writing a reply to the user.');
    }
  }

  private nodeAndProject(nodeId: string) {
    const node = this.repo.getNode(nodeId);
    const project = node && this.repo.getProject(node.projectId);
    if (!node || !project) throw new ToolError('Unknown node.');
    return { node, project };
  }

  private findPage(nodeId: string, ref: string): KnowledgePage {
    const page = this.knowledge.find(this.nodeAndProject(nodeId).project, ref);
    if (!page) throw new ToolError(`There is no page "${ref}". Use a path from list_pages (a page you suggested exists only once the user accepts it).`);
    return page;
  }

  private pendingOf(nodeId: string, projectId: string): Suggestion[] {
    return this.repo.pendingSuggestions(projectId).filter((s) => s.nodeId === nodeId);
  }

  /** The ids of the node's own undecided suggestions that `refs` (ids or their starts) name. */
  private ownPending(nodeId: string, projectId: string, refs: string[] = []): string[] {
    const mine = this.pendingOf(nodeId, projectId);
    return refs.map((ref) => {
      const found = mine.filter((s) => s.id.startsWith(ref));
      if (found.length === 1) return found[0].id;
      const list = mine.length ? ` Yours that are undecided:\n${mine.map(shortSuggestion).join('\n')}` : ' None of yours is undecided.';
      throw new ToolError(`"${ref}" is not a suggestion of yours that waits for the user (it may have been decided already; then suggest without replaces).${list}`);
    });
  }

  /** `node:this` in links stands for the calling node (the tool definitions can't name it: they are the same for all). */
  private ownLinks(nodeId: string, text: string): string {
    return text.replaceAll('\r\n', '\n').replace(/\]\(node:this(?=[/)])/g, `](node:${nodeId}`);
  }

  /**
   * ask_node: a one-off answer from the asked node's full context; its conversation is not changed.
   * The question counts against the reply running on `chargeTo`: the asking node's own reply, or
   * for a node that was itself asked (and asks further), the reply that started the chain.
   */
  async ask(askerId: string, chargeTo: string, ref: string, question: string, signal: AbortSignal): Promise<string> {
    const asker = this.repo.getNode(askerId);
    if (!asker) throw new ToolError('Unknown node.');
    if (!this.llm.askNode) throw new ToolError('This model provider cannot ask other nodes.');
    const graph = this.repo.snapshot(asker.projectId);
    const target = askableNode(graph, askerId, ref);
    if (graph.messages(target.id).length === 0) throw new ToolError(`"${target.title}" has no conversation yet.`);

    const from = askerId === chargeTo ? null : asker.title;
    const outcome = await this.runs.allowAsk(chargeTo, { nodeTitle: target.title, from, question }, signal);
    if (outcome.decision !== 'allowed') throw new ToolError(REFUSED[outcome.decision]);
    const left = `(${outcome.freeLeft} of ${this.runs.askLimit} free questions left in this reply; after that, questions need the user's approval.)`;

    const message = askMessage(asker.promptTitle, question);
    const ctx: ReplyContext = {
      nodeId: target.id,
      workDir: this.workspaces.prepare(this.repo.getProject(asker.projectId)!),
      request: buildChatRequest(graph, target.id, [{ role: 'user', content: message }], this.runs.systemOf(asker.projectId)),
      message,
      session: this.runs.planFor(graph, target.id),
      model: target.model,
      effort: target.effort,
      edit: null,
      // Its own questions (if it asks further) count against the same reply.
      mcpUrl: this.mcpUrl(target.id, chargeTo),
    };
    try {
      // A sandboxed node answers from inside its sandbox, like its replies.
      ctx.sandbox = await this.runs.sandboxFor(target);
      const answer = (await this.llm.askNode(ctx, signal)).answer.trim();
      return `${answer || `"${target.title}" gave no answer.`}\n\n${left}`;
    } catch (err) {
      if (signal.aborted) throw new ToolError('The question was cancelled.');
      console.error(`[ask_node] ${askerId} → ${target.id}:`, err);
      const error = classifyError(err);
      this.runs.noteFailure(error);
      throw new ToolError(`"${target.title}" could not answer: ${error.message}`);
    }
  }
}

const shortId = (s: Suggestion) => s.id.slice(0, 8);
const shortSuggestion = (s: Suggestion) => `- ${shortId(s)}: ${s.kind === 'edit' ? `an edit of ${s.page}` : describe(s)} (${s.reason})`;

/** Folder by folder: each right before what is in it, the main page first. */
function comparePaths(a: string, b: string): number {
  if (a === MAIN_PAGE || b === MAIN_PAGE) return a === b ? 0 : a === MAIN_PAGE ? -1 : 1;
  const [x, y] = [a.split('/'), b.split('/')];
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i].localeCompare(y[i]);
  return x.length - y.length;
}

/** Whether `a` and `b` (each in `text` once, else they can't be compared) share any of its characters. */
function overlap(text: string, a: string, b: string): boolean {
  if (occurrences(text, a) !== 1) return false;
  const [i, j] = [text.indexOf(a), text.indexOf(b)];
  return i < j + b.length && j < i + a.length;
}

/** What the MCP endpoint needs (check-cache serves it with stand-ins). */
export type ToolHandlers = Pick<HarnessTools, 'proposeBranches' | 'ask' | 'listPages' | 'readPage' | 'suggestEdit' | 'suggestPage' | 'suggestMove' | 'suggestFolder'>;

/** Handlers that all answer with `answer`, for when only the tool definitions matter. */
export function standInTools(answer: () => string): ToolHandlers {
  return { proposeBranches: answer, ask: async () => answer(), listPages: answer, readPage: answer, suggestEdit: answer, suggestPage: answer, suggestMove: answer, suggestFolder: answer };
}

/** An MCP server for one node's requests (stateless: a new one per HTTP request). */
function serverFor(tools: ToolHandlers, nodeId: string, chargeTo: string, requestSignal: AbortSignal): McpServer {
  const server = new McpServer({ name: 'harness', version: '1.0.0' });
  const run = async (fn: () => string | Promise<string>) => {
    try {
      return { content: [{ type: 'text' as const, text: await fn() }] };
    } catch (err) {
      if (!(err instanceof ToolError)) console.error(`[mcp] node ${nodeId}:`, err);
      return { content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }], isError: true };
    }
  };
  server.registerTool('fork_branches', { description: FORK_DESCRIPTION, inputSchema: forkInput }, ({ branches }) =>
    run(() => tools.proposeBranches(nodeId, branches)),
  );
  server.registerTool('ask_node', { description: ASK_DESCRIPTION, inputSchema: askInput }, ({ nodeId: ref, question }, extra) =>
    run(() => tools.ask(nodeId, chargeTo, ref, question, AbortSignal.any([requestSignal, extra.signal]))),
  );
  server.registerTool('list_pages', { description: LIST_PAGES_DESCRIPTION, inputSchema: {} }, () => run(() => tools.listPages(nodeId)));
  server.registerTool('read_page', { description: READ_PAGE_DESCRIPTION, inputSchema: readPageInput }, ({ page }) =>
    run(() => tools.readPage(nodeId, chargeTo, page)),
  );
  server.registerTool('suggest_edit', { description: SUGGEST_EDIT_DESCRIPTION, inputSchema: suggestEditInput }, (edit) =>
    run(() => tools.suggestEdit(nodeId, chargeTo, edit)),
  );
  server.registerTool('suggest_page', { description: SUGGEST_PAGE_DESCRIPTION, inputSchema: suggestPageInput }, (page) =>
    run(() => tools.suggestPage(nodeId, chargeTo, page)),
  );
  server.registerTool('suggest_move', { description: SUGGEST_MOVE_DESCRIPTION, inputSchema: suggestMoveInput }, (move) =>
    run(() => tools.suggestMove(nodeId, chargeTo, move)),
  );
  server.registerTool('suggest_folder', { description: SUGGEST_FOLDER_DESCRIPTION, inputSchema: suggestFolderInput }, (folder) =>
    run(() => tools.suggestFolder(nodeId, chargeTo, folder)),
  );
  return server;
}

/** The tools of a node's project's plugins (plugins/plugins.ts), served next to ours. */
export interface PluginTools {
  list(nodeId: string): Promise<unknown[]>;
  /** Null: no plugin has a tool of that name. */
  call(nodeId: string, chargeTo: string, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError: boolean } | null>;
}

interface JsonRpc {
  id?: string | number;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
  result?: { tools?: unknown[] };
}

/**
 * `/api/mcp/:nodeId`: the MCP endpoint (Streamable HTTP) the node's Claude Code process connects to.
 * `?for=<node>`: the node was asked a question by that node's reply, and its own questions count there.
 * `?tools=<version>` is only there to make the address differ when the plugins' tools do (RunManager).
 */
export function harnessMcpRoutes(tools: ToolHandlers, hasNode: (id: string) => boolean, plugins?: PluginTools) {
  return new Hono().all('/:nodeId', async (c) => {
    // Only the CLI calls this. A web page always sends an Origin, so no page can call the tools.
    if (c.req.header('origin')) throw new HttpError(403, 'Not available to web pages');
    const nodeId = c.req.param('nodeId');
    const chargeTo = c.req.query('for') ?? nodeId;
    if (!hasNode(nodeId) || !hasNode(chargeTo)) throw notFound('Node');
    // A plugin's tools have JSON Schemas of their own, which McpServer doesn't take: calls of them are
    // answered here, and they are added at the end of the list (ours stay a prefix of it).
    const asked = plugins && c.req.method === 'POST' ? ((await c.req.raw.clone().json().catch(() => null)) as JsonRpc | null) : null;
    if (plugins && asked?.method === 'tools/call' && asked.params?.name) {
      const answer = await plugins.call(nodeId, chargeTo, asked.params.name, asked.params.arguments ?? {}, c.req.raw.signal);
      if (answer) return c.json({ jsonrpc: '2.0', id: asked.id, result: { content: [{ type: 'text', text: answer.text }], isError: answer.isError } });
    }
    const server = serverFor(tools, nodeId, chargeTo, c.req.raw.signal);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      const res = await transport.handleRequest(c.req.raw);
      if (!plugins || asked?.method !== 'tools/list' || !res.ok) return res;
      const body = (await res.json()) as JsonRpc;
      body.result?.tools?.push(...(await plugins.list(nodeId)));
      return c.json(body);
    } finally {
      await server.close();
    }
  });
}

/**
 * The harness tools' definitions exactly as the MCP server lists them (`tools/list`), for the
 * sandbox's stand-in server (sandbox/stub.ts), so a sandboxed model sees the same tools.
 */
export async function harnessToolDefinitions(): Promise<unknown[]> {
  const server = serverFor(standInTools(() => 'unused'), 'definitions', 'definitions', new AbortController().signal);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    const res = await transport.handleRequest(new Request('http://localhost/', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }));
    const body = (await res.json()) as { result?: { tools: unknown[] } };
    if (!body.result) throw new Error('The harness MCP server listed no tools.');
    return body.result.tools;
  } finally {
    await server.close();
  }
}

export type HarnessToolName = 'fork_branches' | 'ask_node' | 'list_pages' | 'read_page' | 'suggest_edit' | 'suggest_page' | 'suggest_move' | 'suggest_folder';

/**
 * Call a harness tool over MCP the way the CLI does (one JSON-RPC request). Used by the placeholder
 * provider's test triggers and by tests. Returns the tool's text and whether it was an error.
 */
export async function callHarnessTool(
  url: string,
  /** One of ours, or a plugin's (`mindmap_add`). */
  name: HarnessToolName | (string & {}),
  args: Record<string, unknown>,
  fetchFn: (req: Request) => Response | Promise<Response> = fetch,
): Promise<{ text: string; isError: boolean }> {
  const res = await fetchFn(new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));
  const body = (await res.json()) as { result?: { content: { text: string }[]; isError?: boolean }; error?: { message: string } };
  if (!body.result) throw new Error(`MCP call failed (${res.status}): ${body.error?.message ?? 'no result'}`);
  return { text: body.result.content.map((c) => c.text).join('\n'), isError: body.result.isError === true };
}
