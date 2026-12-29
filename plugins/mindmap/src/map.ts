// The mindmap and everything that can be done to it, used by both the tools and the page. Every
// function returns a new map; none changes the one it gets.

export const SHAPES = ['rounded', 'rectangle', 'ellipse', 'diamond', 'text'] as const;
export const COLORS = ['gray', 'blue', 'green', 'yellow', 'red', 'purple'] as const;
export const STATUSES = ['chosen', 'rejected'] as const;
export type Shape = (typeof SHAPES)[number];
export type Color = (typeof COLORS)[number];
export type Status = (typeof STATUSES)[number];

export interface Idea {
  id: string;
  text: string;
  /** The idea it hangs from; null: it stands on its own. */
  parent: string | null;
  /** Left out: a rounded gray box. */
  shape?: Shape;
  color?: Color;
  status?: Status;
  /** Where the user put it; left out, it is laid out automatically. */
  x?: number;
  y?: number;
  /** The node whose model wrote or changed it last (with its title then); left out: the user did. */
  by?: { id: string; title: string };
}

/** An arrow between two ideas, besides the tree. */
export interface Link {
  id: string;
  from: string;
  to: string;
  label: string;
}

export interface Content {
  ideas: Idea[];
  links: Link[];
}

/** The document, saved under KEY. */
export interface MindMap extends Content {
  /** Number of the next id. */
  next: number;
}

export const KEY = 'map';
export const EMPTY: MindMap = { ideas: [], links: [], next: 1 };
const MAX_IDEAS = 500;
export const MAX_TEXT = 300;

export interface NewIdea extends Partial<Pick<Idea, 'shape' | 'color' | 'status' | 'x' | 'y' | 'by'>> {
  text: string;
  /** An idea on the map, or the `ref` of one earlier in the same list. */
  parent?: string | null;
  ref?: string;
  /** The page chooses its own ids: it goes on with an idea (writes one under it) before it is saved. */
  id?: string;
}

/** An id that no other change, made at the same time, can choose too. */
export const newId = (kind: 'i' | 'l') => `${kind}-${crypto.randomUUID().slice(0, 6)}`;

/** What an edit changes; null takes a colour, shape or status away. */
export interface IdeaEdit {
  id: string;
  text?: string;
  parent?: string | null;
  shape?: Shape | null;
  color?: Color | null;
  status?: Status | null;
  x?: number | null;
  y?: number | null;
  by?: Idea['by'] | null;
}

function textOf(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('An idea needs a text.');
  if (trimmed.length > MAX_TEXT) throw new Error(`Keep the text of an idea short (up to ${MAX_TEXT} characters): the reasoning belongs in the chat.`);
  return trimmed;
}

function requireIdea(map: Content, id: string): Idea {
  const idea = map.ideas.find((i) => i.id === id);
  if (!idea) throw new Error(`There is no idea "${id}" on the map. The map now:\n${outline(map)}`);
  return idea;
}

/** The ideas under `id`, itself included. */
export function branchOf(map: Content, id: string): Set<string> {
  const ids = new Set([id]);
  for (let size = 0; size !== ids.size;) {
    size = ids.size;
    for (const i of map.ideas) if (i.parent && ids.has(i.parent)) ids.add(i.id);
  }
  return ids;
}

/** Only the fields that say something: undefined and null ones are left out (`parent` always stays). */
function clean(idea: Record<string, unknown>): Idea {
  return Object.fromEntries(Object.entries(idea).filter(([k, v]) => k === 'parent' || (v !== undefined && v !== null))) as unknown as Idea;
}

export function add(map: MindMap, items: NewIdea[]): { map: MindMap; ids: string[] } {
  const next: MindMap = { ...map, ideas: [...map.ideas] };
  const refs = new Map<string, string>();
  const ids = items.map(({ ref, text, parent, id = `i${next.next++}`, ...look }) => {
    const under = parent ? (refs.get(parent) ?? requireIdea(next, parent).id) : null;
    next.ideas.push(clean({ id, text: textOf(text), parent: under, ...look }));
    if (ref) refs.set(ref, id);
    return id;
  });
  if (next.ideas.length > MAX_IDEAS) throw new Error(`A map holds up to ${MAX_IDEAS} ideas.`);
  return { map: next, ids };
}

export function edit(map: MindMap, edits: IdeaEdit[]): MindMap {
  let next = map;
  for (const { id, ...change } of edits) {
    const idea = requireIdea(next, id);
    if (change.text !== undefined) change.text = textOf(change.text);
    if (change.parent) {
      requireIdea(next, change.parent);
      if (branchOf(next, id).has(change.parent)) throw new Error(`"${id}" can't go under "${change.parent}", which is part of it.`);
    }
    const given = Object.fromEntries(Object.entries(change).filter(([, v]) => v !== undefined));
    next = { ...next, ideas: next.ideas.map((i) => (i === idea ? clean({ ...i, ...given }) : i)) };
  }
  return next;
}

/** Remove ideas with everything under them, and links. */
export function remove(map: MindMap, ids: string[]): MindMap {
  const gone = new Set<string>();
  for (const id of ids) {
    if (map.links.some((l) => l.id === id)) gone.add(id);
    else for (const under of branchOf(map, requireIdea(map, id).id)) gone.add(under);
  }
  return {
    ...map,
    ideas: map.ideas.filter((i) => !gone.has(i.id)),
    links: map.links.filter((l) => !gone.has(l.id) && !gone.has(l.from) && !gone.has(l.to)),
  };
}

/** Draw arrows, or give an existing one (same two ideas) another label. */
export function connect(map: MindMap, links: { from: string; to: string; label?: string; id?: string }[]): { map: MindMap; ids: string[] } {
  const next: MindMap = { ...map, links: [...map.links] };
  const ids = links.map(({ from, to, label = '', id }) => {
    requireIdea(next, from);
    requireIdea(next, to);
    if (from === to) throw new Error('An idea can\'t be linked to itself.');
    const at = next.links.findIndex((l) => l.from === from && l.to === to);
    const link: Link = { id: at === -1 ? (id ?? `l${next.next++}`) : next.links[at].id, from, to, label: label.trim().slice(0, 80) };
    if (at === -1) next.links.push(link);
    else next.links[at] = link;
    return link.id;
  });
  return { map: next, ids };
}

/** Take back the change from `before` to `after`; what changed since then (also by the model) stays. */
export function undo(map: MindMap, before: Content, after: Content): MindMap {
  const undone = patch(map, after, before);
  const ids = new Set(undone.ideas.map((i) => i.id));
  return {
    ...undone,
    // What hung from an idea that is gone now stands on its own; an arrow needs both its ends.
    ideas: undone.ideas.map((i) => (i.parent && !ids.has(i.parent) ? { ...i, parent: null } : i)),
    links: undone.links.filter((l) => ids.has(l.from) && ids.has(l.to)),
  };
}

/** Do to `target` what turned `before` into `after`, field by field, leaving alone what else differs. */
function patch<T extends Content>(target: T, before: Content, after: Content): T {
  const list = <I extends { id: string }>(t: I[], b: I[], a: I[]): I[] => {
    const was = new Map(b.map((i) => [i.id, i]));
    const is = new Map(a.map((i) => [i.id, i]));
    const kept = t.filter((i) => is.has(i.id) || !was.has(i.id)).map((i) => {
      const [from, to] = [was.get(i.id), is.get(i.id)];
      if (!from || !to || from === to) return i;
      const changed: Record<string, unknown> = { ...i };
      for (const key of new Set([...Object.keys(from), ...Object.keys(to)])) {
        const [x, y] = [(from as Record<string, unknown>)[key], (to as Record<string, unknown>)[key]];
        if (x === y) continue;
        if (y === undefined) delete changed[key];
        else changed[key] = y;
      }
      return changed as I;
    });
    a.forEach((i, at) => {
      if (was.has(i.id) || kept.some((k) => k.id === i.id)) return;
      // Where it is in `after`: behind the one before it, as far as that one is still there.
      const before = at === 0 ? -1 : kept.findIndex((k) => k.id === a[at - 1].id);
      kept.splice(at === 0 ? 0 : before === -1 ? kept.length : before + 1, 0, i);
    });
    return kept;
  };
  return { ...target, ideas: list(target.ideas, before.ideas, after.ideas), links: list(target.links, before.links, after.links) };
}

const look = (i: Idea) => [i.status, i.color, i.shape].filter(Boolean).join(', ');
const quote = (text: string) => `"${text.replace(/\s+/g, ' ')}"`;

/** The map as an indented list with ids, for the model. */
export function outline(map: Content): string {
  if (map.ideas.length === 0) return '(The map is empty.)';
  const lines: string[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const i of map.ideas.filter((x) => x.parent === parent)) {
      lines.push(`${'  '.repeat(depth)}- [${i.id}] ${i.text.replace(/\s+/g, ' ')}${look(i) ? ` (${look(i)})` : ''}`);
      walk(i.id, depth + 1);
    }
  };
  walk(null, 0);
  if (map.links.length) lines.push('Links:', ...map.links.map((l) => `- [${l.id}] ${l.from} -> ${l.to}${l.label ? `: ${l.label}` : ''}`));
  return lines.join('\n');
}

const MAX_NEWS = 30;

/** What is different from the map as a node last saw it (null: it never did), in words for its model. Null: nothing it can see. */
export function news(seen: Content | null, map: Content): string | null {
  if (!seen) return map.ideas.length ? `The map as it is:\n${outline(map)}` : null;
  const [was, is] = [new Map(seen.ideas.map((i) => [i.id, i])), new Map(map.ideas.map((i) => [i.id, i]))];
  const under = (i: Idea) => (i.parent ? `under ${i.parent}` : 'on its own');
  const lines: string[] = [];
  for (const i of map.ideas) {
    const old = was.get(i.id);
    if (!old) {
      lines.push(`added [${i.id}] ${quote(i.text)} ${under(i)}${look(i) ? ` (${look(i)})` : ''}`);
      continue;
    }
    const changes = [
      ...(old.text !== i.text ? [`now says ${quote(i.text)} (was ${quote(old.text)})`] : []),
      ...(old.parent !== i.parent ? [`moved ${under(i)}`] : []),
      ...(old.status !== i.status ? [i.status ? `marked ${i.status}` : `no longer ${old.status}`] : []),
      ...(old.color !== i.color ? [`colour ${i.color ?? 'gray'}`] : []),
      ...(old.shape !== i.shape ? [`shape ${i.shape ?? 'rounded'}`] : []),
    ];
    if (changes.length) lines.push(`[${i.id}] ${old.text === i.text ? `${quote(i.text)} ` : ''}${changes.join(', ')}`);
  }
  for (const i of seen.ideas) if (!is.has(i.id)) lines.push(`removed [${i.id}] ${quote(i.text)}`);
  for (const l of map.links) {
    const old = seen.links.find((x) => x.id === l.id);
    if (!old || old.label !== l.label) lines.push(`${old ? 'relabelled' : 'linked'} [${l.id}] ${l.from} -> ${l.to}${l.label ? `: ${l.label}` : ''}`);
  }
  for (const l of seen.links) if (!map.links.some((x) => x.id === l.id)) lines.push(`removed the link ${l.from} -> ${l.to}`);
  if (lines.length === 0) return null;
  const more = lines.length > MAX_NEWS ? [`… and ${lines.length - MAX_NEWS} more changes: look at the map with mindmap_read`] : [];
  return `What the user or other conversations changed since you last saw it:\n${[...lines.slice(0, MAX_NEWS), ...more].map((l) => `- ${l}`).join('\n')}`;
}
