import type { SuggestionView } from '@harness/shared'
import { describe, expect, it } from 'vitest'
import { pageLink, followMove, treeRows, placeEdits } from './pieces'

const edit = (id: string, oldText: string, newText: string, outdated = false): SuggestionView => ({
  id, projectId: 'p', nodeId: 'n', nodeTitle: 'N', kind: 'edit', page: 'a.md', title: null, oldText, newText, reason: 'r',
  status: 'pending', untrusted: false, outdated, createdAt: '',
})

describe('placeEdits', () => {
  const page = '# T\n\nFirst point here.\n\nSecond point.\n\nThird.\n'
  const blocks = ['# T', 'First point here.', 'Second point.', 'Third.'].map((text) => {
    const from = page.indexOf(text)
    return { from, to: from + text.length }
  })

  it('finds the whole blocks an edit changes', () => {
    expect(placeEdits(page, blocks, [edit('1', 'point here', 'claim'), edit('2', 'here.\n\nSecond', 'x.\n\nOther')])).toMatchObject([
      { first: 1, last: 1, before: 'First point here.', after: 'First claim.' },
      { first: 1, last: 2, before: 'First point here.\n\nSecond point.', after: 'First point x.\n\nOther point.' },
    ])
  })

  it('leaves out edits whose text is gone or there twice', () => {
    expect(placeEdits(page, blocks, [edit('1', 'gone', 'x'), edit('2', 'point', 'x')])).toEqual([])
    expect(placeEdits(page, [null, null, null, null], [edit('1', 'Third', 'x')])).toEqual([])
  })
})

describe('treeRows', () => {
  const pages = [
    { path: 'main.md', title: 'Project' }, { path: 'zeta.md', title: 'Alpha' },
    { path: 'attacks/isd.md', title: 'ISD' }, { path: 'attacks/old/x.md', title: 'X' }, { path: 'keys.md', title: 'Keys' },
  ]
  const folders = ['attacks', 'attacks/old', 'empty']
  it('shows the main page first, then folders before pages, also empty folders', () => {
    expect(treeRows(pages, folders).map((r) => `${' '.repeat(r.depth)}${r.title}${r.folder ? '/' : ''}`)).toEqual([
      'Project', 'attacks/', ' old/', '  X', ' ISD', 'empty/', 'Alpha', 'Keys',
    ])
    expect(treeRows(pages, folders, new Set(['attacks'])).map((r) => r.path)).toEqual(['main.md', 'attacks', 'empty', 'zeta.md', 'keys.md'])
  })
  it('follows a page when it or its folder moves', () => {
    expect(followMove('attacks/isd.md', 'attacks/', 'crypto/attacks')).toBe('crypto/attacks/isd.md')
    expect(followMove('attacks/isd.md', 'attacks/isd.md', 'isd.md')).toBe('isd.md')
    expect(followMove('attacks2/isd.md', 'attacks/', 'x')).toBe('attacks2/isd.md')
  })
})

describe('pageLink', () => {
  it('finds pages, nodes and files of a node', () => {
    expect(pageLink('isd.md', 'attacks/a.md')).toEqual({ page: 'attacks/isd.md' })
    expect(pageLink('../background.md#x', 'attacks/a.md')).toEqual({ page: 'background.md' })
    expect(pageLink('node:12ab-3', 'a.md')).toEqual({ node: '12ab-3', file: null })
    expect(pageLink('node:12ab-3/src/my%20file.py', 'a.md')).toEqual({ node: '12ab-3', file: 'src/my file.py' })
    expect(pageLink('https://example.org/a.md', 'a.md')).toBeNull()
    expect(pageLink('#top', 'a.md')).toBeNull()
  })
})
