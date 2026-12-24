export type SaveState =
  | { kind: 'saved' }
  | { kind: 'saving' }
  | { kind: 'error'; message: string }
  /** The page changed elsewhere (`theirs`) while there were unsaved edits here. The user chooses. */
  | { kind: 'conflict'; theirs: string }

/** Edits that could not be saved, kept while the app is open, so leaving the page doesn't lose them. */
const unsaved = new Map<string, { base: string; text: string }>()

const SAVE_DELAY_MS = 800

/** The editors on screen, each by a function that saves what is typed in it. */
const open = new Set<() => Promise<void>>()

export function registerEditor(save: () => Promise<void>): () => void {
  open.add(save)
  return () => open.delete(save)
}

/** Save what is being typed, before something changes the pages. */
export async function saveOpenPages(): Promise<void> {
  await Promise.all([...open].map((save) => save()))
}

/**
 * Saves one page while the user types, one save at a time, and tells their edits apart from changes
 * made elsewhere (an accepted suggestion, another program). `text` is what the editor holds, `base`
 * the text on disk it started from.
 */
export class PageSaver {
  text: string
  private base: string
  private state: SaveState = { kind: 'saved' }
  private timer: ReturnType<typeof setTimeout> | undefined
  private running: Promise<void> | null = null
  private readonly key: string
  private readonly save: (text: string, base: string) => Promise<unknown>
  private readonly onState: (state: SaveState) => void

  constructor(key: string, content: string, save: (text: string, base: string) => Promise<unknown>, onState: (state: SaveState) => void) {
    const kept = unsaved.get(key)
    this.key = key
    this.base = kept?.base ?? content
    this.text = kept?.text ?? content
    this.save = save
    this.onState = onState
  }

  /** The editor's text changed. */
  edited(text: string): void {
    this.text = text
    if (this.state.kind === 'conflict') {
      unsaved.set(this.key, { base: this.base, text })
      return
    }
    clearTimeout(this.timer)
    if (text === this.base && !this.running) {
      unsaved.delete(this.key)
      return this.set({ kind: 'saved' })
    }
    unsaved.set(this.key, { base: this.base, text })
    this.set({ kind: 'saving' })
    this.timer = setTimeout(() => void this.flush(), SAVE_DELAY_MS)
  }

  /** Save now what isn't saved yet; resolves when that is done (or failed: see the state). */
  async flush(): Promise<void> {
    clearTimeout(this.timer)
    if (this.running) await this.running
    if (this.running || this.text === this.base || this.state.kind === 'conflict') return
    this.running = this.run()
    await this.running
  }

  private async run(): Promise<void> {
    const text = this.text
    this.set({ kind: 'saving' })
    try {
      await this.save(text, this.base)
      this.base = text
      if (this.text === text) {
        unsaved.delete(this.key)
        this.set({ kind: 'saved' })
      } else {
        unsaved.set(this.key, { base: text, text: this.text }) // typed on meanwhile: `edited` set the timer
      }
    } catch (err) {
      this.set({ kind: 'error', message: err instanceof Error ? err.message : 'Could not save.' })
    } finally {
      this.running = null
    }
  }

  /** The page as it is on disk now. True: it changed there and nothing is unsaved here, so show `text` (updated). */
  incoming(content: string): boolean {
    if (this.running || content === this.base) return false
    if (content === this.text) {
      this.settle(content)
      return false
    }
    if (this.text === this.base) {
      this.settle(content)
      return true
    }
    clearTimeout(this.timer)
    this.set({ kind: 'conflict', theirs: content })
    return false
  }

  /** Settle a conflict: replace the other version with this one (it stays in the folder's git history). */
  keepMine(): Promise<void> {
    if (this.state.kind === 'conflict') {
      this.base = this.state.theirs
      this.set({ kind: 'saving' })
    }
    return this.flush()
  }

  /** Settle a conflict: drop the edits made here. Show `text` afterwards. */
  takeTheirs(): void {
    if (this.state.kind === 'conflict') this.settle(this.state.theirs)
  }

  private settle(content: string): void {
    clearTimeout(this.timer)
    this.base = content
    this.text = content
    unsaved.delete(this.key)
    this.set({ kind: 'saved' })
  }

  private set(state: SaveState): void {
    this.state = state
    this.onState(state)
  }
}
