import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeProvider } from './claude-code.ts';
import { KNOWN_MODELS, listModels, mergeModels, toOptions } from './claude-models.ts';

const FAKE_CLI = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));

describe('the model list', () => {
  it('takes full ids from what Claude Code lists, once each and without dates', () => {
    expect(toOptions([
      { value: 'default', resolvedModel: 'claude-opus-9', supportedEffortLevels: ['low', 'high', 'new-level'] },
      { value: 'opus', resolvedModel: 'claude-opus-9', supportedEffortLevels: ['low', 'high'] },
      { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001' },
      { value: 'sonnet' },
      { value: 'us.anthropic.claude-opus-9-20270101-v1:0', supportedEffortLevels: ['low'] },
    ])).toEqual([
      { id: 'claude-opus-9', efforts: ['low', 'high'] },
      { id: 'claude-haiku-4-5', efforts: [] },
      { id: 'us.anthropic.claude-opus-9-20270101-v1:0', efforts: ['low'] },
    ]);
  });

  it('adds the known models and puts the newest of each family first', () => {
    const listed = ['claude-opus-5', 'claude-haiku-4-5', 'claude-nova-1', 'claude-opus-10', 'claude-opus-4-8', 'bedrock-x'].map((id) => ({ id, efforts: [] }));
    expect(mergeModels(listed).map((m) => m.id)).toEqual([
      'bedrock-x', 'claude-opus-10', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8',
      'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-haiku-5-5', 'claude-haiku-4-5', 'claude-nova-1',
    ]);
    expect(mergeModels([])).toEqual(KNOWN_MODELS);
  });

  it('asks the CLI', async () => {
    const env = { ...process.env, FAKE_CLAUDE_LOG: '' };
    expect(await listModels(process.execPath, [FAKE_CLI], env)).toEqual([
      { id: 'claude-opus-9', efforts: ['low', 'high'] },
      { id: 'claude-haiku-9', efforts: [] },
    ]);
    await expect(listModels(process.execPath, ['-e', 'process.exit(1)', '--'], env)).rejects.toThrow('without listing');
  });

  it('is asked for once, also by requests at the same time', async () => {
    const p = new ClaudeCodeProvider({ command: process.execPath, prefixArgs: [FAKE_CLI], model: 'claude-opus-5-5', effort: 'high' });
    const [a, b] = await Promise.all([p.models(), p.models()]);
    expect(a.models[0]).toEqual({ id: 'claude-opus-9', efforts: ['low', 'high'] });
    expect(b.models).toEqual(a.models);
  });
});
