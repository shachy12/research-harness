import type { Content, Idea } from './map.ts';

export interface Size { width: number; height: number }
export interface Point { x: number; y: number }

const COLUMN_GAP = 56;
const ROW_GAP = 14;
const TREE_GAP = 48;

/**
 * Where each idea goes (its top left corner): a tree growing to the right, each idea in the middle of
 * what is under it. An idea the user placed stays there, and what is under it is laid out around it.
 */
export function layout({ ideas }: Content, sizeOf: (id: string) => Size): Map<string, Point> {
  const children = Map.groupBy(ideas, (i) => i.parent);
  const placed = (i: Idea) => i.x !== undefined && i.y !== undefined;
  const flowing = (parent: string | null) => (children.get(parent) ?? []).filter((i) => !placed(i));
  const heights = new Map<string, number>();
  const heightOf = (i: Idea): number => {
    let height = heights.get(i.id);
    if (height === undefined) {
      height = Math.max(sizeOf(i.id).height, stack(flowing(i.id)));
      heights.set(i.id, height);
    }
    return height;
  };
  const stack = (list: Idea[]) => list.reduce((sum, i) => sum + heightOf(i) + ROW_GAP, -ROW_GAP);

  const points = new Map<string, Point>();
  const place = (i: Idea, x: number, middle: number) => {
    const { width, height } = sizeOf(i.id);
    points.set(i.id, { x, y: middle - height / 2 });
    const under = flowing(i.id);
    let top = middle - stack(under) / 2;
    for (const child of under) {
      place(child, x + width + COLUMN_GAP, top + heightOf(child) / 2);
      top += heightOf(child) + ROW_GAP;
    }
  };
  let top = 0;
  for (const root of flowing(null)) {
    place(root, 0, top + heightOf(root) / 2);
    top += heightOf(root) + TREE_GAP;
  }
  for (const i of ideas) if (placed(i)) place(i, i.x!, i.y! + sizeOf(i.id).height / 2);
  return points;
}
