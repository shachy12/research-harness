import { spawn } from 'node:child_process';
import type { Effort, ModelOption } from '@harness/shared';

export const ALL_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Offered whatever Claude Code lists: an older Claude Code doesn't list the newest models although
 * most run with it (tried with 2.1.287), and its list can fail to load. Models an older version
 * refuses (claude-fable-5-2 needs 2.1.290) are left to its own list.
 */
export const KNOWN_MODELS: ModelOption[] = [
  { id: 'claude-opus-5-6', efforts: ALL_EFFORTS },
  { id: 'claude-opus-5-5', efforts: ALL_EFFORTS },
  { id: 'claude-sonnet-5-6', efforts: ALL_EFFORTS },
  { id: 'claude-sonnet-5-5', efforts: ALL_EFFORTS },
  { id: 'claude-fable-5-1', efforts: ALL_EFFORTS },
  { id: 'claude-haiku-5-5', efforts: ALL_EFFORTS },
  { id: 'claude-haiku-4-5', efforts: [] },
];

/** `models` in the CLI's answer to `initialize`: what its own model picker offers. */
interface ListedModel {
  /** What --model takes: an alias ("opus") or a full id. */
  value?: unknown;
  /** The full id an alias stands for now. */
  resolvedModel?: unknown;
  /** Left out for models without effort levels. */
  supportedEffortLevels?: unknown;
}

const LIST_TIMEOUT_MS = 15_000;

/**
 * Ask the CLI which models it offers. This is the request the Agent SDK's `supportedModels()` makes:
 * the CLI answers when it starts, without calling a model (about 0.3 s).
 */
export function listModels(command: string, prefixArgs: string[], env: NodeJS.ProcessEnv): Promise<ModelOption[]> {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence'];
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...prefixArgs, ...args], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      child.kill();
      settle();
    };
    const timer = setTimeout(() => finish(() => reject(new Error('Claude Code did not list its models in time.'))), LIST_TIMEOUT_MS);
    child.on('error', (err) => finish(() => reject(err)));
    child.on('close', () => finish(() => reject(new Error('Claude Code ended without listing its models.'))));
    child.stdin.on('error', () => {}); // it already ended: 'close' reports that
    let rest = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      const answer = lines.find((line) => line.includes('"control_response"'));
      if (answer) finish(() => {
        try {
          const models = JSON.parse(answer).response?.response?.models;
          if (!Array.isArray(models)) throw new Error('Claude Code did not list its models.');
          resolve(toOptions(models));
        } catch (err) {
          reject(err);
        }
      });
    });
    child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`);
  });
}

/** Full ids only: nodes keep a fixed model, and what an alias stands for changes. */
export function toOptions(listed: ListedModel[]): ModelOption[] {
  const options = new Map<string, ModelOption>();
  for (const { value, resolvedModel, supportedEffortLevels: levels } of listed) {
    const full = typeof resolvedModel === 'string' ? resolvedModel : value;
    if (typeof full !== 'string' || !full.includes('claude')) continue;
    // Anthropic's own ids also work without their date, and nodes have them stored that way.
    const id = full.replace(/^(claude-.+)-\d{8}$/, '$1');
    if (!options.has(id)) options.set(id, { id, efforts: ALL_EFFORTS.filter((e) => Array.isArray(levels) && levels.includes(e)) });
  }
  return [...options.values()];
}

const FAMILIES = ['opus', 'sonnet', 'fable', 'haiku'];

/** What Claude Code listed and the known ones, once each: by family, the newest first; other kinds of ids before them. */
export function mergeModels(listed: ModelOption[]): ModelOption[] {
  const all = [...listed, ...KNOWN_MODELS.filter((k) => !listed.some((m) => m.id === k.id))];
  const rank = ({ id }: ModelOption): number[] => {
    const [, family, major, minor] = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(id) ?? [];
    if (!family) return [-1, 0, 0];
    const place = FAMILIES.indexOf(family);
    return [place < 0 ? FAMILIES.length : place, -Number(major), -Number(minor ?? 0)];
  };
  return all.sort((a, b) => {
    const [x, y] = [rank(a), rank(b)];
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
  });
}
