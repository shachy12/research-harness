import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PageSaver, type SaveState } from './pageSaver'

let disk: string
let state: SaveState
let fail = false
const save = vi.fn(async (text: string, base: string) => {
  await new Promise((r) => setTimeout(r, 100))
  if (fail) throw new Error('offline')
  if (base !== disk) throw new Error('changed')
  disk = text
})
let n = 0
const open = (key = `page-${n++}`) => new PageSaver(key, disk, save, (s) => { state = s })

beforeEach(() => {
  vi.useFakeTimers()
  disk = 'a'
  state = { kind: 'saved' }
  fail = false
  save.mockClear()
})
afterEach(() => vi.useRealTimers())

it('saves a burst of typing once, and what is typed during a save after it', async () => {
  const page = open()
  page.edited('ab')
  page.edited('abc')
  expect(state.kind).toBe('saving')
  await vi.advanceTimersByTimeAsync(850)
  page.edited('abcd') // the first save is still running
  await vi.advanceTimersByTimeAsync(2000)
  expect(save.mock.calls).toEqual([['abc', 'a'], ['abcd', 'abc']])
  expect(disk).toBe('abcd')
  expect(state.kind).toBe('saved')
})

it('takes changes from elsewhere when nothing is unsaved', () => {
  const page = open()
  expect(page.incoming('a')).toBe(false)
  expect(page.incoming('b')).toBe(true)
  expect(page.text).toBe('b')
})

it('asks when both changed, and never overwrites by itself', async () => {
  for (const choice of ['mine', 'theirs']) {
    disk = 'a'
    const page = open()
    page.edited('mine')
    disk = 'theirs'
    expect(page.incoming('theirs')).toBe(false)
    expect(state).toEqual({ kind: 'conflict', theirs: 'theirs' })
    await vi.advanceTimersByTimeAsync(5000)
    expect(disk).toBe('theirs')
    if (choice === 'mine') void page.keepMine()
    else page.takeTheirs()
    await vi.advanceTimersByTimeAsync(5000)
    expect([disk, page.text, state.kind]).toEqual([choice, choice, 'saved'])
  }
})

it('keeps text that could not be saved for the next time the page is opened', async () => {
  fail = true
  const page = open('kept')
  page.edited('ab')
  await vi.advanceTimersByTimeAsync(2000)
  expect(state).toEqual({ kind: 'error', message: 'offline' })

  fail = false
  const again = open('kept')
  expect(again.text).toBe('ab')
  void again.flush()
  await vi.advanceTimersByTimeAsync(2000)
  expect(disk).toBe('ab')
  expect(open('kept').text).toBe('ab')
})
