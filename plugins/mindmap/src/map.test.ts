import { expect, it } from 'vitest';
import { layout } from './layout.ts';
import { EMPTY, type MindMap, add, connect, edit, news, outline, remove, undo } from './map.ts';

const start = (): MindMap => connect(add(EMPTY, [
  { ref: 'q', text: 'Lower bound' },
  { ref: 'a', text: 'Spectral', parent: 'q' },
  { text: 'Needs regularity', parent: 'a', shape: 'diamond' },
  { text: 'Counting', parent: 'q', status: 'rejected' },
]).map, [{ from: 'i4', to: 'i2', label: 'suggests' }]).map;

it('writes the map as a list', () => {
  expect(outline(start())).toBe([
    '- [i1] Lower bound', '  - [i2] Spectral', '    - [i3] Needs regularity (diamond)', '  - [i4] Counting (rejected)', 'Links:', '- [l5] i4 -> i2: suggests',
  ].join('\n'));
});

it('removes an idea with what is under it and its links', () => {
  const map = remove(start(), ['i2']);
  expect(map.ideas.map((i) => i.id)).toEqual(['i1', 'i4']);
  expect(map.links).toEqual([]);
});

it('refuses what makes no sense, saying what is there', () => {
  expect(() => edit(start(), [{ id: 'i1', parent: 'i3' }])).toThrow('part of it');
  expect(() => add(start(), [{ text: 'x', parent: 'nope' }])).toThrow('[i2] Spectral');
  expect(() => add(start(), [{ text: ' ' }])).toThrow('needs a text');
});

it('says what changed since a node last saw the map', () => {
  const seen = start();
  expect(news(seen, seen)).toBeNull();
  let map = add(seen, [{ text: 'Entropy', parent: 'i1' }]).map; // i6
  map = edit(map, [{ id: 'i2', text: 'Spectral gap', x: 5, y: 5 }, { id: 'i4', status: null }]);
  map = remove(map, ['i3']);
  expect(news(seen, map)).toBe([
    'What the user or other conversations changed since you last saw it:',
    '- [i2] now says "Spectral gap" (was "Spectral")',
    '- [i4] "Counting" no longer rejected',
    '- added [i6] "Entropy" under i1',
    '- removed [i3] "Needs regularity"',
  ].join('\n'));
  // Where things are, and who wrote them, is not news.
  expect(news(seen, edit(seen, [{ id: 'i2', x: 1, y: 1, by: { id: 'n', title: 'N' } }]))).toBeNull();
  expect(news(null, seen)).toContain('- [i1] Lower bound');
  expect(news(null, EMPTY)).toBeNull();
});

it('undoes one change and keeps the later ones', () => {
  const before = start();
  const after = edit(remove(before, ['i4']), [{ id: 'i2', color: 'red' }]);
  const later = add(after, [{ text: 'New', parent: 'i2' }]).map;
  const undone = undo(later, before, after);
  expect(undone.ideas.map((i) => [i.id, i.color])).toEqual([['i1', undefined], ['i2', undefined], ['i3', undefined], ['i4', undefined], ['i6', undefined]]);
  expect(undone.links).toHaveLength(1);
});

it('lays out the tree, around ideas the user placed', () => {
  const size = () => ({ width: 100, height: 20 });
  const auto = layout(start(), size);
  expect(auto.get('i1')!.x).toBe(0);
  expect(auto.get('i2')!.x).toBe(auto.get('i4')!.x);
  expect(auto.get('i4')!.y - auto.get('i2')!.y).toBeGreaterThanOrEqual(20);
  const moved = layout(edit(start(), [{ id: 'i2', x: 500, y: 300 }]), size);
  expect(moved.get('i2')).toEqual({ x: 500, y: 300 });
  expect(moved.get('i3')).toEqual({ x: 656, y: 300 });
  expect(moved.get('i4')!.y).toBe(moved.get('i1')!.y);
});
