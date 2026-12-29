import { type KnowledgePage, type KnowledgePageContent, type SuggestionView, relativeLink } from '@harness/shared'
import { Crepe } from '@milkdown/crepe'
import { commandsCtx, editorViewCtx, sourceParserCtx } from '@milkdown/kit/core'
import { clearTextInCurrentBlockCommand } from '@milkdown/kit/preset/commonmark'
import { Plugin, PluginKey } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view'
import { $prose } from '@milkdown/kit/utils'
import { type ReactNode, useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useSavePage } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { createEditor, newEditor } from './crepe'
import { PagePicker } from './PagePicker'
import { PageSaver, type SaveState, registerEditor } from './pageSaver'
import { type PlacedEdit, placeEdits } from './pieces'
import { suggestedChanges } from './suggestedChanges'
import { drawChanges } from './suggestedText'
import { SuggestionCard } from './Suggestion'

type Links = (href: string) => string | null

/** The suggestions in the text: their changes and cards; a transaction's meta replaces them, edits move them along. */
const cards = new PluginKey<DecorationSet>('harness-suggestions')

/**
 * A page as it reads, edited in place (Milkdown: ProseMirror over Markdown) and saved while typing.
 * Blocks that aren't touched keep their Markdown exactly (`preserveSource`), so an edit changes only
 * its own lines and the suggestions, which quote the page, keep matching. Suggested edits show in the
 * text itself (what goes struck through, what comes next to it), with a card below to decide them. Mount it with a `key` per page.
 */
export function PageEditor({ projectId, page, pages, suggestions, links, actions }: {
  projectId: string
  page: KnowledgePageContent
  /** Every page, to link to. */
  pages: KnowledgePage[]
  suggestions: SuggestionView[]
  links: Links
  actions?: ReactNode
}) {
  const { mutateAsync: savePage } = useSavePage(projectId)
  const navigate = useNavigate()
  const box = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<SaveState>({ kind: 'saved' })
  const [saver] = useState(() => new PageSaver(
    `${projectId}/${page.path}`,
    page.content,
    (content, base) => savePage({ path: page.path, content, base }),
    setState,
  ))
  const [crepe, setCrepe] = useState<Crepe | null>(null)
  /** The editor's text, as last reported: the suggestions are placed again when it changes. */
  const [text, setText] = useState(saver.text)
  /** Counts the versions from disk put into the editor: it doesn't report those, and they can wipe suggestions out of the text. */
  const [shown, setShown] = useState(0)
  const [placed, setPlaced] = useState<(PlacedEdit & { invisible: boolean })[]>([])
  /** The element each card is drawn into: made once per suggestion, so what is typed in a card stays. */
  const [holders] = useState(() => new Map<string, HTMLElement>())
  /** Choosing the page to link to (typed `[[`, or from the / menu). */
  const [linking, setLinking] = useState(false)
  const beforeAccept = useCallback(() => saver.flush(), [saver])

  const follow = (href: string) => {
    const to = links(href)
    if (to) void navigate(to)
    else if (/^(https?|mailto):/i.test(href)) window.open(href, '_blank', 'noopener,noreferrer')
    else if (!href.startsWith('#')) toast.info(`"${href}" is not a page.`)
  }
  const followFromText = useEffectEvent(follow)

  useEffect(() => {
    // An element of its own per editor: React mounts twice in development, and creating is asynchronous.
    const root = document.createElement('div')
    box.current!.append(root)
    const editor = newEditor(root, saver.text, {
      ariaLabel: 'Page text',
      featureConfigs: {
        [Crepe.Feature.Placeholder]: { text: 'Write. Type / for headings, lists, tables…, [[ to link a page', mode: 'doc' },
        [Crepe.Feature.BlockEdit]: {
          buildMenu: (menu) => {
            menu.addGroup('pages', 'Pages').addItem('link-page', {
              label: 'Link to a page',
              icon: PAGE_ICON,
              onRun: (ctx) => {
                ctx.get(commandsCtx).call(clearTextInCurrentBlockCommand.key)
                setLinking(true)
              },
            })
          },
        },
      },
    })
    editor.editor.use($prose(() => new Plugin<DecorationSet>({
      key: cards,
      state: {
        init: () => DecorationSet.empty,
        apply: (tr, set) => (tr.getMeta(cards) as DecorationSet | undefined) ?? set.map(tr.mapping, tr.doc),
      },
      props: {
        decorations: (s) => cards.getState(s),
        // `[[` asks which page to link to.
        handleTextInput: (view, from, to, typed) => {
          const at = view.state.doc.resolve(from)
          if (!typed.endsWith('[') || at.parent.type.spec.code) return false
          const before = at.parent.textBetween(Math.max(0, at.parentOffset - 1), at.parentOffset)
          if (!(before + typed).endsWith('[[')) return false
          view.dispatch(typed.length > 1 ? view.state.tr.insertText(typed.slice(0, -2), from, to) : view.state.tr.delete(from - 1, to))
          setLinking(true)
          return true
        },
        handleClick: (view, pos, event) => {
          if (event.button !== 0 || event.shiftKey || event.altKey || !(event.target as Element).closest?.('a')) return false
          const href = linkAt(view, pos)
          if (href) followFromText(href)
          return href !== null
        },
      },
    })))
    editor.on((listener) => listener.markdownUpdated((_ctx, markdown) => {
      saver.edited(markdown)
      setText(markdown)
    }))
    let open = true
    let ready = false
    const created = createEditor(editor).then(() => {
      ready = true
      if (!open) return
      setCrepe(editor)
      void saver.flush() // text kept from a save that failed earlier
    })
    const saveNow = async () => {
      // The listener reports changes a moment later, so ask the editor itself.
      if (!ready) return
      const now = editor.getMarkdown()
      if (now !== saver.text) saver.edited(now)
      await saver.flush()
    }
    const unregister = registerEditor(saveNow)
    const onHide = () => document.hidden && void saveNow()
    window.addEventListener('pagehide', saveNow)
    document.addEventListener('visibilitychange', onHide)
    return () => {
      open = false
      unregister()
      window.removeEventListener('pagehide', saveNow)
      document.removeEventListener('visibilitychange', onHide)
      void saveNow()
      setCrepe(null)
      void created.then(() => editor.destroy()).finally(() => root.remove())
    }
  }, [saver])

  /** Show the saver's text (the version on disk); undo keeps only the user's own edits. */
  const showSaved = useCallback(() => {
    crepe?.setMarkdown(saver.text, { addToHistory: false })
    setShown((n) => n + 1)
  }, [crepe, saver])

  // The page changed on disk: an accepted suggestion, or another program.
  useEffect(() => {
    if (!crepe) return
    const now = crepe.getMarkdown()
    if (now !== saver.text) saver.edited(now) // typed a moment ago, not reported yet
    // eslint-disable-next-line react/set-state-in-effect -- the editor (not React) changed: the suggestions are placed again
    if (saver.incoming(page.content)) showSaved()
  }, [crepe, page.content, saver, showSaved])

  // Put the suggestions where they belong in the text.
  useEffect(() => {
    if (!crepe) return
    const { view, edits } = locate(crepe, suggestions)
    const decorations = edits.flatMap(({ edit, to, blocks, changes }) => {
      const id = edit.suggestion.id
      if (!holders.has(id)) {
        const holder = document.createElement('div')
        holder.className = 'suggestion-holder'
        holder.contentEditable = 'false'
        holders.set(id, holder)
      }
      return [
        ...blocks.map(([a, b]) => Decoration.node(a, b, { class: 'suggested-block' })),
        ...drawChanges(id, changes, view.state.schema),
        // `stopEvent`: clicks and typing in the card are its own, not the editor's.
        Decoration.widget(to, holders.get(id)!, { key: id, side: 1, stopEvent: () => true, ignoreSelection: true }),
      ]
    })
    view.dispatch(view.state.tr.setMeta(cards, DecorationSet.create(view.state.doc, decorations)))
    // eslint-disable-next-line react/set-state-in-effect -- what the editor (not React) worked out: where each card goes
    setPlaced(edits.map((e) => ({ ...e.edit, invisible: e.changes.length === 0 })))
  }, [crepe, suggestions, text, shown, holders])

  const insertLink = (to: KnowledgePage) => {
    setLinking(false)
    if (!crepe) return
    const view = crepe.editor.ctx.get(editorViewCtx)
    const { schema, tr } = view.state
    const link = schema.marks.link.create({ href: relativeLink(page.path, to.path) })
    view.dispatch(tr.replaceSelectionWith(schema.text(to.title, [link]), false).removeStoredMark(schema.marks.link))
    view.focus()
  }

  const elsewhere = suggestions.filter((s) => !placed.some((p) => p.suggestion.id === s.id))
  const card = (s: SuggestionView, at?: (typeof placed)[number]) => (
    <SuggestionCard
      projectId={projectId}
      suggestion={s}
      reword={at ? { text: at.after, oldText: at.before } : null}
      invisible={at?.invisible ?? false}
      links={links}
      beforeAccept={beforeAccept}
    />
  )
  return (
    <>
      <div className="flex min-h-8 items-center gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 truncate font-mono">{page.path}</span>
        <span className="ml-auto shrink-0" role="status">
          {state.kind === 'saved' ? 'Saved' : state.kind === 'saving' ? 'Saving…' : <span className="text-destructive">Not saved</span>}
        </span>
        {actions}
      </div>
      {state.kind === 'error' && (
        <p className="flex items-center gap-3 rounded-lg border border-destructive/40 px-3 py-2 text-sm text-destructive" role="alert">
          <span className="min-w-0 flex-1">Your changes are not saved: {state.message}</span>
          <Button size="sm" variant="outline" onClick={() => void saver.flush()}>Try again</Button>
        </p>
      )}
      {state.kind === 'conflict' && (
        <div className="flex flex-col gap-2 rounded-lg border border-merge/50 bg-merge-soft px-3 py-2 text-sm" role="alert">
          <p>This page was changed somewhere else while you were editing it. Which version should stay?</p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void saver.keepMine()}>Keep mine</Button>
            <Button size="sm" variant="outline" onClick={() => { saver.takeTheirs(); showSaved() }}>Use the other version</Button>
          </div>
        </div>
      )}
      {crepe && elsewhere.map((s) => <div key={s.id}>{card(s)}</div>)}
      <div
        ref={box}
        className="page-editor"
        // Esc leaves the text, not the page. Caught on the way down: the editor uses Esc itself (to
        // select the block around the cursor). An open block menu still closes with it.
        onKeyDownCapture={(e) => {
          if (e.key !== 'Escape' || box.current?.querySelector('.milkdown-slash-menu[data-show="true"]')) return
          e.preventDefault()
          e.stopPropagation()
          ;(document.activeElement as HTMLElement | null)?.blur()
        }}
        onClickCapture={(e) => {
          // A link in suggested text isn't the editor's: without this the browser would leave the app.
          const suggested = (e.target as Element).closest('.suggested-added a')
          if (suggested) {
            e.preventDefault()
            return follow(suggested.getAttribute('href') ?? '')
          }
          // The box shown over a link: its own address is empty for links inside the app.
          const shown = (e.target as Element).closest('.link-display')
          if (!shown) return
          e.preventDefault()
          follow(shown.textContent ?? '')
        }}
      />
      {linking && (
        <PagePicker
          pages={pages.filter((p) => p.path !== page.path)}
          onPick={insertLink}
          onClose={() => {
            setLinking(false)
            crepe?.editor.ctx.get(editorViewCtx).focus()
          }}
        />
      )}
      {placed.map((p) => createPortal(card(p.suggestion, p), holders.get(p.suggestion.id)!, p.suggestion.id))}
    </>
  )
}

/** Lucide's file-text, as the menu wants it. */
const PAGE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v5h6M16 13H8M16 17H8"/></svg>'

function linkAt(view: EditorView, pos: number): string | null {
  const at = view.state.doc.resolve(pos)
  const marks = [...(at.nodeAfter?.marks ?? []), ...(at.nodeBefore?.marks ?? [])]
  const href: unknown = marks.find((m) => m.type.name === 'link')?.attrs.href
  return typeof href === 'string' ? href : null
}

/** The suggested edits that have a place in the editor's text now, with the positions of their blocks. */
function locate(crepe: Crepe, suggestions: SuggestionView[]) {
  const { ctx } = crepe.editor
  const view = ctx.get(editorViewCtx)
  const markdown = crepe.getMarkdown()
  const parsed = ctx.get(sourceParserCtx)(markdown)
  // The Markdown's blocks, in the editor's document: the same ones in the same order, except that
  // the editor can hold empty paragraphs (a line just added), which Markdown has no text for.
  const ranges: [number, number][] = []
  let next = 0
  view.state.doc.forEach((node, offset) => {
    if (next >= parsed.doc.childCount) return
    const same = parsed.doc.child(next)
    if (node.type !== same.type || (node.content.size === 0 && same.content.size > 0)) return
    ranges[next++] = [offset, offset + node.nodeSize]
  })
  const blocks = (parsed.source?.blocks ?? []).map((b, i) => (ranges[i] ? b : null))
  const edits = placeEdits(markdown, blocks, suggestions).map((edit) => {
    const inside = ranges.slice(edit.first, edit.last + 1).filter(Boolean)
    const after = ctx.get(sourceParserCtx)(edit.after).doc
    return {
      edit,
      to: ranges[edit.last][1],
      blocks: inside,
      changes: suggestedChanges(inside.map(([from]) => ({ node: view.state.doc.nodeAt(from)!, from })), Array.from({ length: after.childCount }, (_, i) => after.child(i))),
    }
  })
  return { view, edits }
}
