import { DOMSerializer, Fragment, type Node, type Schema } from '@milkdown/kit/prose/model'
import { Decoration } from '@milkdown/kit/prose/view'
import katex from 'katex'
import type { Change } from './suggestedChanges'

/**
 * Suggested changes as they show in the page, like in a word processor: what goes is struck through
 * where it stands, what comes is rendered next to it. The page's text itself isn't touched.
 */
export function drawChanges(id: string, changes: Change[], schema: Schema): Decoration[] {
  return changes.flatMap((change, i) => {
    if (change.kind === 'removed') {
      const attrs = { class: 'suggested-removed' }
      return change.block ? Decoration.node(change.from, change.to, attrs) : Decoration.inline(change.from, change.to, { ...attrs, nodeName: 'del' })
    }
    const { nodes, block } = change
    // A row can only stand in its table by itself.
    const groups = block && nodes[0].type.spec.tableRole === 'row' ? nodes.map((n) => [n]) : [nodes]
    return groups.map((group, k) =>
      Decoration.widget(change.at, () => draw(group, block, schema), {
        // The same key: the same content, so it isn't drawn again while the page is edited.
        key: `${id}:${i}:${k}:${group.map((n) => n.toString() + JSON.stringify(n.toJSON())).join()}`,
        // Before the suggestion's card, which has the same place when the change is at the end.
        side: 0.5 + k / 1000,
        marks: [],
        ignoreSelection: true,
        stopEvent: () => true,
      }))
  })
}

function draw(nodes: Node[], block: boolean, schema: Schema): HTMLElement {
  const content = serializer(schema).serializeFragment(Fragment.from(nodes))
  const row = content.firstChild
  const box = row instanceof HTMLTableRowElement ? row : document.createElement(block ? 'div' : 'ins')
  if (box !== row) box.append(content)
  box.classList.add('suggested-added')
  box.contentEditable = 'false'
  return box
}

/** The editor's class for a list item. In two pieces: as one word, Tailwind would take it for its own class and break the editor's lists. */
const ITEM = ['list', 'item'].join('-')

const serializers = new WeakMap<Schema, DOMSerializer>()

/** Draws nodes the way the editor does where it uses views of its own (list items, code, formulas, tables). */
function serializer(schema: Schema): DOMSerializer {
  let made = serializers.get(schema)
  if (!made) {
    made = new DOMSerializer({
      ...DOMSerializer.nodesFromSchema(schema),
      list_item: (node) => [
        'div', { class: 'milkdown-list-item-block' },
        ['li', { class: ITEM },
          ['div', { class: 'label-wrapper' }, ['span', { class: 'label' }, typeof node.attrs.checked === 'boolean' ? (node.attrs.checked ? '☑' : '☐') : String(node.attrs.label)]],
          ['div', { class: 'children' }, 0]],
      ],
      table: () => ['div', { class: 'milkdown-table-block' }, ['table', ['tbody', 0]]],
      code_block: (node) => {
        if (String(node.attrs.language).toLowerCase() !== 'latex') return ['pre', { class: 'suggested-code' }, ['code', 0]]
        const dom = document.createElement('div')
        katex.render(node.textContent, dom, { throwOnError: false, displayMode: true })
        return dom
      },
    }, DOMSerializer.marksFromSchema(schema))
    serializers.set(schema, made)
  }
  return made
}
