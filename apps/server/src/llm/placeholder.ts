import { appendFileSync } from 'node:fs';
import path from 'node:path';
import type { BranchResult, ToolCall } from '@harness/shared';
import { type HarnessToolName, callHarnessTool } from '../tools/harness.ts';
import { ProviderError } from './errors.ts';
import { KNOWN_MODELS } from './claude-models.ts';
import type { LLMProvider, ModelCatalog, ReplyContext, ReplyEvent, TokenUsage } from './provider.ts';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Used only when HARNESS_PROVIDER=placeholder (tests, previews), so the app can be clicked through without a model.
 * Replies explain how to connect a real model; a message mentioning "search" shows a sample
 * search, so the tool display can be tried out. Results are drafted from the last reply.
 * "[test:limit]" in a message acts as if the usage limit was reached, "[test:warning]" as if it is close.
 * "[test:edit]" adds a line to `placeholder-notes.md` in the node's editable copy, so the changes view and Apply can be tried out.
 * "[test:shell]" shows a sample shell command with its output (nothing is run).
 * "[test:fork]" proposes branches through the harness MCP server: one per "- " line in the message, else three samples.
 * "[test:ask <node id>]" asks that node through the harness MCP server; "[test:ask]" asks the first node a merge note lists.
 * "[test:page <title>]" suggests a knowledge base page with the rest of the message as its text; "[test:suggest <page>]" suggests
 * replacing the message's first "- " line with its second one in that page; "[test:move <from> -> <to>]" suggests a move.
 * "[test:tool <name> <JSON arguments>]" calls a tool, e.g. a plugin's: [test:tool mindmap_add {"ideas": [{"text": "One"}]}].
 * It offers Claude's model ids so the pickers can be tried out, and says which one it was asked for.
 */
export class PlaceholderProvider implements LLMProvider {
  readonly label = 'placeholder (no model)';
  readonly kind = 'placeholder';
  readonly canEdit = true;
  private readonly wordDelayMs: number;

  /** `wordDelayMs` slows the reply down, e.g. to test what the UI shows during a long reply. */
  constructor(wordDelayMs = 15) {
    this.wordDelayMs = wordDelayMs;
  }

  async models(): Promise<ModelCatalog> {
    return {
      models: KNOWN_MODELS,
      defaultModel: 'claude-opus-5-5',
      defaultEffort: 'high',
      forkKeepsCache: true,
    };
  }

  async *streamReply({ request, model, effort, edit, mcpUrl, sandbox }: ReplyContext, signal: AbortSignal): AsyncIterable<ReplyEvent> {
    yield { type: 'model', model: model ?? 'claude-opus-5-5' };
    if (sandbox) yield { type: 'text', text: '*(Placeholder: this reply would run in the sandbox.)*\n\n' };
    const question = request.turns.at(-1)?.content ?? '';
    if (question.includes('[test:limit]')) {
      const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
      await pause(20 * this.wordDelayMs);
      yield { type: 'limit', limit: { status: 'reached', resetsAt, limitType: 'five_hour', utilization: 1 } };
      throw new ProviderError('usage_limit', 'Claude usage limit reached (placeholder test).', resetsAt);
    }
    if (question.includes('[test:warning]')) {
      const resetsAt = new Date(Date.now() + 6 * 24 * 3600_000).toISOString();
      yield { type: 'limit', limit: { status: 'warning', resetsAt, limitType: 'seven_day', utilization: 0.25 } };
    }
    if (question.includes('[test:edit]') && edit) {
      const file = path.join(edit.dir, 'placeholder-notes.md');
      const call = { id: `edit-${Date.now()}`, name: 'edit_file', input: file, status: 'running' as const, results: [] };
      yield { type: 'tool', call };
      await pause(20 * this.wordDelayMs);
      appendFileSync(file, `- ${new Date().toISOString()}: ${question.split('\n')[0].slice(0, 80)}\n`);
      yield { type: 'tool', call: { ...call, status: 'done' } };
    }
    if (question.includes('[test:shell]')) {
      // Shows a shell command row with output; nothing is run.
      const call = { id: `shell-${Date.now()}`, name: 'shell', input: 'latexmk -pdf main.tex', status: 'running' as const, results: [] };
      yield { type: 'tool', call };
      await pause(20 * this.wordDelayMs);
      yield { type: 'tool', call: { ...call, status: 'done', output: 'Latexmk: All targets (main.pdf) are up-to-date\n(placeholder, nothing was run)' } };
    }
    if (question.includes('[test:fork]') && mcpUrl) {
      const items = question.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim());
      const branches = (items.length ? items : ['First direction', 'Second direction', 'Third direction'])
        .map((item) => ({ prompt: `Investigate: ${item}`, title: item.slice(0, 60) }));
      yield* this.harnessCall(mcpUrl, 'fork_branches', { branches }, branches.map((b) => b.title).join(' · '));
    }
    const ask = /\[test:ask(?: ([0-9a-f-]+))?\]/.exec(question);
    if (ask && mcpUrl) {
      const nodeId = ask[1] ?? /\(node ([0-9a-f-]{36})\)/.exec(request.turns.map((t) => t.content).join('\n'))?.[1] ?? 'none';
      const q = 'What did this conversation find? (placeholder test)';
      yield* this.harnessCall(mcpUrl, 'ask_node', { nodeId, question: q }, q, { id: nodeId, title: '' });
    }
    const page = /\[test:page ([^\]]+)\]/.exec(question);
    if (page && mcpUrl) {
      const content = question.replace(page[0], '').split('\n\n[')[0].trim() || 'Placeholder text.';
      yield* this.harnessCall(mcpUrl, 'suggest_page', { title: page[1], content, reason: 'Placeholder test of a new page.' }, page[1]);
    }
    const suggest = /\[test:suggest ([^\]]+)\]/.exec(question);
    if (suggest && mcpUrl) {
      const [old_string = '', new_string = ''] = question.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim());
      yield* this.harnessCall(mcpUrl, 'suggest_edit', { page: suggest[1], old_string, new_string, reason: 'Placeholder test of an edit.' }, suggest[1]);
    }
    const move = /\[test:move (\S+) -> ([^\]]+)\]/.exec(question);
    if (move && mcpUrl) {
      yield* this.harnessCall(mcpUrl, 'suggest_move', { from: move[1], to: move[2], reason: 'Placeholder test of a move.' }, `${move[1]} → ${move[2]}`);
    }
    const tool = /\[test:tool (\w+) (\{.*\})\]/.exec(question);
    if (tool && mcpUrl) yield* this.harnessCall(mcpUrl, tool[1], JSON.parse(tool[2]) as Record<string, unknown>, tool[2]);
    if (/search/i.test(question)) {
      // Some text first, then the search, then the rest: the chat shows the search in between.
      yield { type: 'text', text: 'Searching first (placeholder sample).\n\n' };
      const call = { id: `sample-${Date.now()}`, name: 'web_search', input: question.slice(0, 80), status: 'running' as const, results: [] };
      yield { type: 'tool', call };
      await pause(40 * this.wordDelayMs);
      yield {
        type: 'tool',
        call: { ...call, status: 'done', results: [{ title: 'Sample result (placeholder, not a real search)', url: 'https://example.com/' }] },
      };
    }

    const text =
      `No model is connected yet, so this is a placeholder reply. ` +
      `This node's prompt has ${request.turns.length} turns, including everything it inherits. ` +
      `Asked for model ${model ?? 'default'}, effort ${effort ?? 'default'}. ` +
      `To get real answers, remove HARNESS_PROVIDER=placeholder (Claude Code is the default) and restart the server.` +
      // Echo the message, so formatting (Markdown, math) can be tried out.
      `\n\nYour message, rendered:\n\n${question.split('\n\n[')[0]}`;
    for (const word of text.split(/(?<= )/)) {
      if (signal.aborted) return;
      await pause(this.wordDelayMs);
      yield { type: 'text', text: word };
    }
  }

  /** Call a harness tool for real (over MCP) and show it as a tool row. */
  private async *harnessCall(url: string, name: HarnessToolName | (string & {}), args: Record<string, unknown>, input: string, node?: ToolCall['node']): AsyncIterable<ReplyEvent> {
    const call: ToolCall = { id: `${name}-${Date.now()}`, name, input, status: 'running', results: [], ...(node ? { node } : {}) };
    yield { type: 'tool', call };
    try {
      const { text, isError } = await callHarnessTool(url, name, args);
      yield { type: 'tool', call: { ...call, status: isError ? 'error' : 'done', ...(isError ? { error: text } : name === 'ask_node' ? { output: text } : {}) } };
    } catch (err) {
      yield { type: 'tool', call: { ...call, status: 'error', error: err instanceof Error ? err.message : String(err) } };
    }
  }

  async askNode({ request, message }: ReplyContext): Promise<{ answer: string; usage: TokenUsage | null }> {
    await pause(40 * this.wordDelayMs);
    const question = message.split('\n\n').at(-1) ?? message;
    return { answer: `Placeholder answer from a node with ${request.turns.length} turns of context, to: ${question}`, usage: null };
  }

  async suggestTitle({ prompt }: { prompt: string }): Promise<string> {
    await pause(10 * this.wordDelayMs);
    return `Placeholder: ${prompt.split(/\s+/).slice(0, 4).join(' ')}`;
  }

  async compact({ request }: ReplyContext, signal: AbortSignal): Promise<string> {
    await pause(this.wordDelayMs * 25); // like a short model call, so "Compacting…" can be seen
    if (signal.aborted) throw new Error('Stopped.');
    const replies = request.turns.filter((t) => t.role === 'assistant').length;
    const lastReply = request.turns.findLast((t) => t.role === 'assistant')?.content ?? '';
    return `**Placeholder compact** of a conversation with ${request.turns.length - 1} turns (${replies} replies).\n\nLast reply began: ${lastReply.slice(0, 300) || '(no reply yet)'}`;
  }

  async draftResult({ request }: ReplyContext): Promise<BranchResult> {
    await pause(this.wordDelayMs * 25); // like a short model call, so the "Merging…" state can be seen
    const lastReply = request.turns.findLast((t) => t.role === 'assistant')?.content ?? '';
    return {
      findings: lastReply.slice(0, 500) || 'No findings yet.',
      evidence: '',
      openQuestions: '',
      confidence: 'low',
    };
  }
}
