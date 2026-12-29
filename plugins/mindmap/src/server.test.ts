import type { Harness, Storage } from '@harness/plugin-api';
import { expect, it } from 'vitest';
import { type MindMap, EMPTY, KEY, add, edit } from './map.ts';
import plugin from './server.ts';

/** Documents in memory; like the real ones, they take a moment. */
function storage(): Storage {
  const documents = new Map<string, unknown>();
  const moment = () => new Promise((r) => setTimeout(r, 1));
  return {
    async get<T>(key: string) {
      await moment();
      return (documents.get(key) ?? null) as T | null;
    },
    async update<T>(key: string, change: (current: T | null) => T) {
      await moment();
      const value = change((documents.get(key) ?? null) as T | null);
      documents.set(key, value);
      return value;
    },
  };
}

const { read, add: addTool, edit: editTool } = plugin.tools;

function project() {
  const projectStorage = storage();
  const node = (id: string, own = storage()): Harness => ({
    node: { id, title: `Node ${id}`, status: 'open', parentIds: [] }, project: { id: 'p', name: 'P' }, asked: false, storage: own, projectStorage,
  });
  return {
    node,
    map: async () => (await projectStorage.get<MindMap>(KEY)) ?? EMPTY,
    user: (by: (map: MindMap) => MindMap) => projectStorage.update<MindMap>(KEY, (m) => by(m ?? EMPTY)),
  };
}
const texts = (map: MindMap) => map.ideas.map((i) => i.text);

it('shares one map between nodes, and says where ideas come from', async () => {
  const { node, map } = project();
  expect(await addTool.run({ ideas: [{ text: 'Question' }] }, node('a'))).toBe('Added:\n- [i1] Question');
  expect(await read.run({}, node('b'))).toBe('- [i1] Question');
  expect((await map()).ideas[0].by).toEqual({ id: 'a', title: 'Node a' });
});

it('shows a node what changed when it tries to change the map, before anything is changed', async () => {
  const { node, map, user } = project();
  const [a, b] = [node('a'), node('b')];
  await addTool.run({ ideas: [{ text: 'Question' }] }, a);
  // b never saw the map: it gets all of it.
  const first = await addTool.run({ ideas: [{ text: 'Mine', parent: 'i1' }] }, b);
  expect(first).toContain('Nothing was changed yet');
  expect(first).toContain('- [i1] Question');
  expect(texts(await map())).toEqual(['Question']);
  expect(await addTool.run({ ideas: [{ text: 'Mine', parent: 'i1' }] }, b)).toContain('Added');

  await user((m) => edit(m, [{ id: 'i1', text: 'Better question' }]));
  const second = await editTool.run({ ideas: [{ id: 'i1', text: 'Old idea of it' }] }, a);
  expect(second).toContain('[i1] now says "Better question" (was "Question")');
  expect(second).toContain('added [i2] "Mine" under i1');
  expect(texts(await map())).toEqual(['Better question', 'Mine']);
  expect(await editTool.run({ ideas: [{ id: 'i1', status: 'chosen' }] }, a)).toBe('Changed.');
});

it('lets one node make several changes at the same time', async () => {
  const { node, map } = project();
  const a = node('a');
  const answers = await Promise.all(['One', 'Two', 'Three'].map((text) => addTool.run({ ideas: [{ text }] }, a)));
  expect(answers.every((x) => x.startsWith('Added'))).toBe(true);
  expect(texts(await map())).toEqual(['One', 'Two', 'Three']);
});

it('goes on after a call that made no sense, and saves nothing for a node that is only asked', async () => {
  const { node, user } = project();
  const a = node('a');
  await expect(editTool.run({ ideas: [{ id: 'nope', text: 'x' }] }, a)).rejects.toThrow('no idea "nope"');
  expect(await addTool.run({ ideas: [{ text: 'One' }] }, a)).toContain('Added');
  await user((m) => add(m, [{ text: 'Two' }]).map);
  expect(await read.run({}, { ...a, asked: true })).toContain('Two');
  expect(await addTool.run({ ideas: [{ text: 'Three' }] }, a)).toContain('Nothing was changed yet');
});
