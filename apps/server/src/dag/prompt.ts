import { type Attachment, type Message, KNOWLEDGE_DIR, MANAGED_DIR } from '@harness/shared';
import path from 'node:path';
import { type Segment, formatResult, fullSegments, inheritedSegments } from './context.ts';
import type { GraphReader } from './graph.ts';

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
  /** Mark the end of a prefix worth caching (the end of the inherited context). */
  cacheBreakpoint?: boolean;
}

export interface ChatRequest {
  system: string;
  turns: ChatTurn[];
}

// Kept identical for every node, so sibling branches share a cacheable prompt prefix.
// Node-specific framing goes into the conversation at the point where the branch starts.
export const SYSTEM_PROMPT = `You are a research assistant in a workspace where research is organized as a graph of conversations.
You should never take a user prompt as a research you conduct yourself; the work is interactive, you should work together with the researcher. 
You should never make up facts or sources; if you do not know something, say so. 
You should give suggestions for next steps, but never make decisions for the user. You should always be concise and specific, and avoid repeating yourself.
Only start a sub-research when the user explicitly asks you to, and only when you have enough context to do so, feel free to suggest doing a specific research.
A conversation can be forked into branches, each exploring one sub-question with the full context of the conversation before it.
When a branch is finished, its result (findings, evidence, open questions, confidence) is merged back into a later node; the branch transcript is not.
Notes in square brackets mark where a branch starts or where branch results are merged in.
The project has a knowledge base: Markdown pages in folders that the user keeps with what the research established; main.md is its main page. Look there when a question may build on earlier work.
Always work with the knowledge base through its tools: list_pages and read_page to read it, the suggest_ tools to propose changes, which the user then accepts or rejects in the app. Never create, edit, move or delete its files yourself, neither with file tools nor with shell commands, and don't open them directly: only read_page keeps track of what you have read, so you can be told when a page changes. (Only where a note says these tools are not available, as in the sandbox, read the pages as files.)
You can search the web and fetch pages. Use them for anything that depends on current or specific facts, and cite your sources with links.

Formatting: write Markdown; use tables for comparisons. Write math as $…$ inline and $$…$$ for displayed equations (not \\(…\\) or \\[…\\]), and escape dollar signs that are not math (\\$5). When giving LaTeX source for the user to copy (document fragments, macros, tables), put it in a \`\`\`latex code block so it is shown as code, not rendered.`;

export function branchStartNote(title: string): string {
  return `[A new branch starts here: "${title}". It explores this sub-question using the conversation above as context. Stay focused on it; the findings will be summarized and merged back later.]`;
}

export function resultsTurn(seg: Extract<Segment, { kind: 'results' }>): string {
  const blocks = seg.results.map(({ node, result }) => formatResult(node.promptTitle, result));
  return [
    `[Merge node "${seg.mergeNode.promptTitle}". The following branches were explored separately and are merged here. Only their final results are included, not their transcripts.]`,
    ...blocks,
    ...(seg.skipped.length ? [skippedNote(seg.skipped)] : []),
  ].join('\n\n');
}

/**
 * Where a compact branch starts: the compact stands in for its parent's whole conversation, which
 * the model can still ask (ask_node) for anything the compact leaves out.
 */
export function compactTurn(seg: Extract<Segment, { kind: 'compact' }>): string {
  const from = seg.source ? `the conversation "${seg.source.promptTitle}" (node ${seg.source.id})` : 'the conversation it was forked from';
  const ask = seg.source ? ' If you need details it leaves out (exact numbers, quotes, reasoning, sources), ask that node with the ask_node tool.' : '';
  return [
    `[A new branch starts here: "${seg.node.promptTitle}". Instead of the earlier conversation, it starts from a compact of ${from}: a summary written in its place. That conversation itself is not in your context.${ask}]`,
    seg.text,
    '[End of the compact. The branch explores the sub-question below using it as context. Stay focused on it; the findings will be summarized and merged back later.]',
  ].join('\n\n');
}

/** Which conversations the merge left out, by node id, so the model can ask them (ask_node tool). */
function skippedNote(nodes: { id: string; promptTitle: string }[]): string {
  const list = nodes.map((n) => `- "${n.promptTitle}" (node ${n.id})`).join('\n');
  return `[These conversations led to the results above but are not in your context:\n${list}\nIf you need details a result leaves out (evidence, reasoning, exact numbers, sources), ask the node with the ask_node tool.]`;
}

/**
 * Raw search results are not kept in the history (they are large). Instead each reply carries a
 * short list of the sources it consulted, so later turns and result drafts can cite them.
 */
export function withSources(m: Message): string {
  const sources = m.toolCalls.flatMap((c) => c.results).slice(0, 30);
  if (sources.length === 0) return m.content;
  const list = sources.map((s) => `- ${s.title} (${s.url})`).join('\n');
  return `${m.content}\n\n[Sources consulted for this reply:\n${list}]`;
}

/**
 * Attached files are not inlined: the message tells the model where they are, and it reads them
 * with its Read tool (Claude Code). Once read, the content is part of the session, so branches
 * forked later inherit it.
 */
export function withAttachments(content: string, attachments: Attachment[]): string {
  if (attachments.length === 0) return content;
  const folders = attachments.filter((a) => a.kind === 'folder');
  const list = attachments
    .map((a) => (a.kind === 'folder' ? `- ${a.path} (folder, ${a.fileCount ?? 'several'} files)` : `- ${a.path}`))
    .join('\n');
  const how = folders.length
    ? 'Read files with the Read tool; for folders, list their contents with Glob and read the files relevant to the question'
    : `Read ${attachments.length === 1 ? 'it' : 'them'} with the Read tool`;
  const what = attachments.length === 1 ? (folders.length ? 'a folder' : 'a file') : `${attachments.length} attachments`;
  return `${content}\n\n[The user attached ${what}. ${how} before answering:\n${list}]`;
}

/**
 * Sent in front of the first message a node runs with an editable copy (projects with file editing
 * on). The project folder stays the working folder (sessions belong to it), so the model has to be
 * told where it may write. A merge node also hears what the merged branches changed, and which
 * files were left with conflict markers.
 */
export function editNote(edit: {
  dir: string;
  branch: string;
  merged: { title: string; files: string[] }[];
  conflicts: string[];
  /** The copy started from the project's checked-out branch (this name), not the conversation's files. */
  fromProject?: string | null;
  /** The reply runs in the sandbox, where the repository is read-only: git can't commit there. */
  sandboxed?: boolean;
}): string {
  const holds = edit.fromProject
    ? `it holds the project files as they are on the project's branch ${edit.fromProject}, not as the conversation above left them: file changes made earlier in this conversation are not in it. `
    : 'it holds the project files as the conversation above left them. ';
  const lines = [
    `[You can edit files in this conversation. Your own copy of the project is at ${edit.dir} (git branch ${edit.branch}); ` +
      holds + 'Make every change there, with Edit or Write and absolute paths. ' +
      'The project folder itself and other copies are read-only for you; copies mentioned earlier in the conversation belong to other branches. ' +
      `You can also run shell commands with the Bash tool (e.g. to compile or run scripts): run them inside your copy (cd ${shellPath(edit.dir)} first) and never change files outside it. ` +
      'Files that commands create there (build outputs too) count as your changes, so delete the ones the user should not get. ' +
      'Your changes are not committed for you. ' + (edit.sandboxed ? SANDBOX_COMMITS : HOST_COMMITS) +
      ' Uncommitted changes still count: the user sees them, and branches forked from here start from them. ' +
      'The user reviews your changes and applies them to the project, which commits whatever is left.',
  ];
  const changed = edit.merged.filter((m) => m.files.length > 0);
  if (changed.length > 0) {
    lines.push(`The merged branches' file changes are combined in your copy: ${changed.map((m) => `"${m.title}" changed ${m.files.join(', ')}`).join('; ')}.`);
  }
  if (edit.conflicts.length > 0) {
    lines.push(`Some changes overlap: ${edit.conflicts.join(', ')} ${edit.conflicts.length === 1 ? 'has' : 'have'} git conflict markers (<<<<<<<, =======, >>>>>>>). Resolve them in your copy first, keeping what each branch meant.`);
  }
  return `${lines.join('\n')}]`;
}

/**
 * For the first reply of a node working in the project folder itself (`DagNode.direct`): it edits
 * the user's own files, with no copy and nothing to apply.
 */
export function directNote(d: { dir: string; branch: string | null }): string {
  const checkout = d.branch ? `the user's own checkout, on git branch ${d.branch}` : "the user's own checkout";
  return `[You can edit files in this conversation, directly in the project folder ${d.dir} (${checkout}). ` +
    'There is no separate copy: every change you make is in the user\'s files right away, and there is no review step before it lands, so change only what the task needs. ' +
    'Make changes with Edit or Write and absolute paths. ' +
    `You can also run shell commands with the Bash tool (e.g. to compile or run scripts) in the project folder (cd ${shellPath(d.dir)} first). ` +
    `Never change anything under ${shellPath(path.join(d.dir, MANAGED_DIR))}: it is Harness's own data, including other branches' copies of the project. ` +
    'Copies mentioned earlier in the conversation belong to other branches; their changes are in the project folder only if the user applied them. ' +
    'Your changes are not committed for you. When you decide a change is worth keeping as a version of its own (a finished step, or the user asks), commit it with git, with a short message saying what changed; this is the user\'s branch, so keep commits deliberate. ' +
    'Delete files that commands create (build outputs) when the user should not get them.]';
}

const HOST_COMMITS = 'When you decide a change is worth keeping as a version of its own (a finished step, or the user asks), commit it with git in your copy, with a short message saying what changed.';
const SANDBOX_COMMITS = "In the sandbox git can read the repository but not commit (it is read-only there), so don't try; outside the sandbox you could.";

/** The first words of the note when a reply moves into the sandbox (the user's wording). */
export const INTO_SANDBOX = 'You are now running inside docker container.';
/** The first words of the note when a reply moves out of the sandbox (the user's wording). */
export const OUT_OF_SANDBOX = 'You are now running without sandbox.';

/**
 * In front of the first message whose reply runs in the sandbox after the sandbox was switched on
 * (the reply before it ran outside, or there is none): that it runs in a container now, where
 * things are there, and how the user's paths in the conversation map.
 */
export function sandboxNote(s: { hostWorkDir: string; workDir: string; editDir: string | null }): string {
  const copy = s.editDir ? `, and your own copy at ${s.editDir}, the only place where you can change files (git can read the repository here but not commit)` : '';
  const mapping = s.hostWorkDir === s.workDir
    ? ''
    : ` Paths of the user's machine earlier in this conversation map to it: ${s.hostWorkDir} is ${s.workDir} here (with forward slashes).`;
  return `[${INTO_SANDBOX} This reply runs in a sandbox: a Linux container (Ubuntu) that sees the project folder, read-only, at ${s.workDir}${copy}, and nothing else of the user's machine.${mapping} ` +
    "Internet access goes through a proxy that refuses the user's machine and local network. " +
    'Shell commands run in the container; software you install there is gone once the sandbox stops. ' +
    'Asking other nodes (ask_node), proposing branches (fork_branches) and the knowledge base tools are not available in the sandbox; ' +
    `you can read the knowledge base's pages, if there are any, as files in ${s.workDir}/${MANAGED_DIR}/${KNOWLEDGE_DIR}.]`;
}

/** In front of the first message whose reply runs outside the sandbox after it was switched off. */
export function hostNote(s: { hostWorkDir: string; workDir: string; editDir: string | null }): string {
  const copy = s.editDir ? ` Your copy is at ${s.editDir}; make every change there. You can commit there with git again when you decide a change is worth keeping as a version.` : '';
  return `[${OUT_OF_SANDBOX} This reply runs on the user's machine again, outside the sandbox: the project folder is ${s.hostWorkDir} (it was ${s.workDir} in the sandbox).${copy} Asking other nodes, proposing branches and the knowledge base tools work again.]`;
}

/** In front of the next message to a node after the user decided on its knowledge base suggestions. */
export function decisionsNote(outcomes: string[]): string {
  return `[The user went through your knowledge base suggestions:\n${outcomes.map((o) => `- ${o}`).join('\n')}\nDon't suggest a rejected change again unless the user asks.]`;
}

/** In front of the next message to a node when knowledge base pages it saw have changed since. */
export function changedPagesNote(pages: { page: string; deleted: boolean }[]): string {
  const list = pages.map((p) => `- ${p.page}${p.deleted ? ' (deleted)' : ''}`).join('\n');
  return `[Knowledge base pages that this conversation, or one it builds on, has read and that changed since:\n${list}\nWhat you remember of them may be out of date. Read a page again before you rely on it or suggest an edit to it.]`;
}

/** A path as the shell needs it, quoted; forward slashes work in Git Bash on Windows too. */
function shellPath(p: string): string {
  return `"${p.replaceAll('\\', '/')}"`;
}

export function segmentTurns(seg: Segment): ChatTurn[] {
  switch (seg.kind) {
    case 'messages':
      return seg.messages.map((m) => ({
        role: m.role,
        content: m.role === 'user' ? withAttachments(m.content, m.attachments) : withSources(m),
      }));
    case 'branch-start':
      return [{ role: 'user', content: branchStartNote(seg.node.promptTitle) }];
    case 'results':
      return [{ role: 'user', content: resultsTurn(seg) }];
    case 'compact':
      return [{ role: 'user', content: compactTurn(seg) }];
  }
}

/**
 * Build the model request for a node: its full context as turns.
 * The last inherited turn carries a cache breakpoint, so sibling branches reuse the cached prefix.
 */
export function buildChatRequest(graph: GraphReader, nodeId: string, extraTurns: ChatTurn[] = [], system = SYSTEM_PROMPT): ChatRequest {
  const inheritedCount = inheritedSegments(graph, nodeId).flatMap(segmentTurns).length;
  const turns = fullSegments(graph, nodeId).flatMap(segmentTurns);
  if (inheritedCount > 0) turns[inheritedCount - 1] = { ...turns[inheritedCount - 1], cacheBreakpoint: true };
  return { system, turns: [...turns, ...extraTurns] };
}

export const COMPACT_INSTRUCTION = `[A new branch is being forked from this conversation, and it will start from a compact of it instead of the whole conversation. Write that compact now: a self-contained summary that replaces this conversation for the new branch, which will see only what you write.
Keep everything a continuation needs, as briefly as possible:
- the goal of the work and the context the user gave
- what was established: findings, decisions and conclusions, with the specific numbers, names and definitions
- sources consulted (names and links)
- files read, created or changed, with their paths and current state
- open questions and the next steps that were planned
Use only what this conversation established. Do not use any tools. Reply with the compact only, in Markdown, with no preamble.]`;

export const DRAFT_RESULT_INSTRUCTION =`[This conversation is being merged with others into a new node. Write its result report: only this report goes into the merge, not the conversation.
Use only what this conversation established.
- findings: the key conclusions, self-contained and specific
- evidence: the sources, data or reasoning that support them (keep source names and links)
- openQuestions: what is still unresolved or worth a follow-up (empty if none)
- confidence: low, medium or high]`;
