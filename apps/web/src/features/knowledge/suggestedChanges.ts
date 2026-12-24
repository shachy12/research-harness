import { Fragment, type Mark, type Node } from '@milkdown/kit/prose/model'

/** One change a suggestion makes to the page, at a position in the editor's document. */
export type Change =
  | { kind: 'removed'; from: number; to: number; block: boolean }
  | { kind: 'added'; at: number; nodes: Node[]; block: boolean }

/** A block in the editor's document, and the position it starts at. */
export interface Placed {
  node: Node
  from: number
}

/**
 * What turns the blocks `olds` (next to each other in the document) into `news`: changed words
 * inside paragraphs, headings, list items and table cells; whole blocks, items or rows where they
 * are new, gone, or too different to compare.
 */
export function suggestedChanges(olds: Placed[], news: Node[]): Change[] {
  const changes: Change[] = []
  if (olds.length > 0) diffBlocks(olds, news, olds[0].from, changes)
  return changes
}

function diffBlocks(olds: Placed[], news: Node[], start: number, changes: Change[]): void {
  let at = start // where something new goes: after the last old block passed
  let added: Node[] = []
  const flush = () => {
    if (added.length > 0) changes.push({ kind: 'added', at, nodes: added, block: true })
    added = []
  }
  for (const [old, next] of align(olds, news, (a, b) => similarity(a.node, b))) {
    if (!old) {
      added.push(next!)
      continue
    }
    const to = old.from + old.node.nodeSize
    if (!next) {
      changes.push({ kind: 'removed', from: old.from, to, block: true })
    } else {
      flush()
      diffPair(old, next, changes)
    }
    at = to
  }
  flush()
}

function diffPair(old: Placed, next: Node, changes: Change[]): void {
  if (keyOf(old.node) === keyOf(next)) return
  if (old.node.isTextblock) return diffWords(old, next, changes)
  const inside = childrenOf(old)
  const isRow = inside.some(({ node }) => isCell(node))
  if (isRow || (isCell(old.node) && inside.length === 1 && next.childCount === 1 && next.child(0).isTextblock)) {
    // Cells are compared place by place: a row can't have one too many for a moment.
    inside.forEach((cell, i) => diffPair(cell, next.child(i), changes))
  } else {
    diffBlocks(inside, childList(next), old.from + 1, changes)
  }
}

interface Token {
  key: string
  node: Node
  from: number
}

function diffWords(old: Placed, next: Node, changes: Change[]): void {
  const pairs = align(tokensOf(old.node, old.from + 1), tokensOf(next, 0), (a, b) => (a.key === b.key ? 1 : 0))
  const changed = (i: number) => i >= 0 && i < pairs.length && !(pairs[i][0] && pairs[i][1])
  let from = old.from + 1
  let to = from
  let added: Node[] = []
  const flush = () => {
    if (to > from) changes.push({ kind: 'removed', from, to, block: false })
    if (added.length > 0) changes.push({ kind: 'added', at: to, nodes: fragmentNodes(added), block: false })
    added = []
  }
  pairs.forEach(([a, b], i) => {
    // A space between two changed words changes with them, so a rewritten phrase reads as one change.
    const same = a && b && !(a.node.isText && !a.node.text!.trim() && changed(i - 1) && changed(i + 1))
    if (same) {
      flush()
      from = to = a.from + a.node.nodeSize
      return
    }
    if (a) to = a.from + a.node.nodeSize
    if (b) added.push(b.node)
  })
  flush()
}

/** Neighbouring words with the same marks as one text again. */
const fragmentNodes = (nodes: Node[]) => childList(Fragment.from(nodes))

const WORDS = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu

function tokensOf(block: Node, start: number): Token[] {
  const tokens: Token[] = []
  block.forEach((node, offset) => {
    if (!node.isText) return void tokens.push({ key: keyOf(node), node, from: start + offset })
    for (const word of node.text!.matchAll(WORDS)) {
      const part = node.cut(word.index, word.index + word[0].length)
      tokens.push({ key: keyOf(part), node: part, from: start + offset + word.index })
    }
  })
  return tokens
}

const childList = (parent: Node | Fragment): Node[] => {
  const list: Node[] = []
  parent.forEach((child) => void list.push(child))
  return list
}

function childrenOf({ node, from }: Placed): Placed[] {
  const list: Placed[] = []
  node.forEach((child, offset) => void list.push({ node: child, from: from + 1 + offset }))
  return list
}

const isCell = (node: Node) => /^(header_)?cell$/.test(String(node.type.spec.tableRole ?? ''))

/** Attributes the editor works out itself, or that only say how the Markdown is written. */
const IGNORED = new Set(['id', 'label', 'listType', 'spread', 'order'])
const attrsKey = (of: Node | Mark) =>
  JSON.stringify(Object.entries(of.attrs).filter(([name]) => !IGNORED.has(name)).sort(([a], [b]) => (a < b ? -1 : 1)))

const keys = new WeakMap<Node, string>()
/** The same for two nodes that say the same. */
function keyOf(node: Node): string {
  let key = keys.get(node)
  if (key === undefined) {
    const marks = node.marks.map((m) => m.type.name + attrsKey(m)).sort().join()
    key = `${node.type.name}${attrsKey(node)}[${marks}]${node.isText ? JSON.stringify(node.text) : `(${childList(node).map(keyOf).join()})`}`
    keys.set(node, key)
  }
  return key
}

/** 1: the same. 0: too different to show as changes inside it. */
function similarity(a: Node, b: Node): number {
  if (keyOf(a) === keyOf(b)) return 1
  if (a.type !== b.type || attrsKey(a) !== attrsKey(b) || a.isAtom || a.type.spec.code) return 0
  if (columns(a) !== columns(b)) return 0
  const x = wordsOf(a)
  const y = wordsOf(b)
  if (x.length + y.length === 0) return 0
  const left = new Map<string, number>()
  for (const w of x) left.set(w, (left.get(w) ?? 0) + 1)
  let common = 0
  for (const w of y) {
    const n = left.get(w) ?? 0
    if (n > 0) {
      common++
      left.set(w, n - 1)
    }
  }
  const share = (2 * common) / (x.length + y.length)
  return share >= 0.3 ? share * 0.9 : 0
}

const wordsOf = (node: Node) => node.textBetween(0, node.content.size, ' ', ' ').toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []

/** Of a table or a row; 0 for anything else. */
const columns = (node: Node): number =>
  node.type.spec.tableRole === 'table' ? columns(node.child(0)) : node.childCount > 0 && isCell(node.child(0)) ? node.childCount : 0

/** Comparing grows with n × m: longer texts than this together show as one replacement. */
const MAX_CELLS = 4_000_000

/** Pair the items of two lists in order, as well as `score` (0: never) allows; null where there is no counterpart. */
export function align<A, B>(a: A[], b: B[], score: (a: A, b: B) => number): [A | null, B | null][] {
  let head = 0
  while (head < a.length && head < b.length && score(a[head], b[head]) === 1) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && score(a[a.length - 1 - tail], b[b.length - 1 - tail]) === 1) tail++
  const pairs: [A | null, B | null][] = a.slice(0, head).map((x, i) => [x, b[i]])
  const x = a.slice(head, a.length - tail)
  const y = b.slice(head, b.length - tail)
  if (x.length * y.length > MAX_CELLS) {
    pairs.push(...x.map((item): [A, null] => [item, null]), ...y.map((item): [null, B] => [null, item]))
  } else {
    // Row i, column j: the best total for x from i and y from j.
    const width = y.length + 1
    const best = new Float64Array((x.length + 1) * width)
    const scores = new Float64Array(x.length * y.length)
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        const s = (scores[i * y.length + j] = score(x[i], y[j]))
        best[i * width + j] = Math.max(best[(i + 1) * width + j], best[i * width + j + 1], s > 0 ? s + best[(i + 1) * width + j + 1] : 0)
      }
    }
    let i = 0
    let j = 0
    while (i < x.length || j < y.length) {
      const here = best[i * width + j]
      if (i < x.length && j < y.length && scores[i * y.length + j] > 0 && here === scores[i * y.length + j] + best[(i + 1) * width + j + 1]) {
        pairs.push([x[i++], y[j++]])
      } else if (i < x.length && (j === y.length || here === best[(i + 1) * width + j])) {
        pairs.push([x[i++], null])
      } else {
        pairs.push([null, y[j++]])
      }
    }
  }
  for (let k = tail; k > 0; k--) pairs.push([a[a.length - k], b[b.length - k]])
  return pairs
}
