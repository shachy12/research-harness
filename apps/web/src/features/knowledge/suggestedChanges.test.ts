import { type Node, Schema } from '@milkdown/kit/prose/model'
import { expect, it } from 'vitest'
import { align, suggestedChanges } from './suggestedChanges'

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*' },
    list: { group: 'block', content: 'item+' },
    item: { content: 'paragraph block*' },
    text: {},
  },
  marks: { strong: {} },
})
const p = (...parts: (string | Node)[]) => schema.node('paragraph', null, parts.map((t) => (typeof t === 'string' ? schema.text(t) : t)))
const list = (...items: string[]) => schema.node('list', null, items.map((t) => schema.node('item', null, [p(t)])))
const bold = (text: string) => schema.text(text, [schema.mark('strong')])

/** The changes with the text they remove or add. */
function changes(olds: Node[], news: Node[]) {
  const doc = schema.node('doc', null, olds)
  let at = 0
  const placed = olds.map((node) => ({ node, from: (at += node.nodeSize) - node.nodeSize }))
  return suggestedChanges(placed, news).map((c) =>
    c.kind === 'removed' ? `-${c.block ? '#' : ''}${doc.textBetween(c.from, c.to)}` : `+${c.block ? '#' : ''}${c.nodes.map((n) => n.textContent).join('|')}`)
}

it('marks changed words, a rewritten phrase as one', () => {
  expect(changes([p('The key is 128 bits.')], [p('The key is 256 bits long.')])).toEqual(['-128', '+256', '+ long'])
  expect(changes([p('We use a very old key here.')], [p('We use a much newer key here.')])).toEqual(['-very old', '+much newer'])
  expect(changes([p('a plain word')], [p('a ', bold('plain'), ' word')])).toEqual(['-plain', '+plain'])
  expect(changes([p('same')], [p('same')])).toEqual([])
})

it('marks whole blocks and items where they are new, gone or different', () => {
  expect(changes([p('One.')], [p('One.'), p('Two.'), p('Three.')])).toEqual(['+#Two.|Three.'])
  expect(changes([p('One.'), p('Two.')], [p('Two.')])).toEqual(['-#One.'])
  expect(changes([p('Entirely about keys')], [p('Something else')])).toEqual(['-#Entirely about keys', '+#Something else'])
  expect(changes([list('first step', 'second step')], [list('first step', 'second long step', 'third')])).toEqual(['+long ', '+#third'])
})

it('pairs two lists without losing anything', () => {
  const [a, b] = [[...'abcdeab'], [...'bcxebba']]
  const pairs = align(a, b, (x, y) => (x === y ? 1 : 0))
  expect(pairs.flatMap(([x]) => x ?? [])).toEqual(a)
  expect(pairs.flatMap(([, y]) => y ?? [])).toEqual(b)
  expect(pairs.filter(([x, y]) => x && y)).toHaveLength(4)
})
