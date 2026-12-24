import { Crepe } from '@milkdown/crepe'
import { editorViewCtx } from '@milkdown/kit/core'
import { type RefObject, useEffect, useRef } from 'react'
import { createEditor, newEditor } from './crepe'

/** A small editor for a piece of a page (a suggestion being reworded). `read` gets its Markdown. */
export function TextEditor({ text, label, read }: { text: string; label: string; read: RefObject<(() => string) | null> }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const root = document.createElement('div')
    box.current!.append(root)
    const editor = newEditor(root, text, { ariaLabel: label, features: { [Crepe.Feature.BlockEdit]: false, [Crepe.Feature.Placeholder]: false } })
    let open = true
    const created = createEditor(editor).then(() => {
      if (!open) return
      read.current = () => editor.getMarkdown()
      editor.editor.ctx.get(editorViewCtx).focus()
    })
    return () => {
      open = false
      read.current = null
      void created.then(() => editor.destroy()).finally(() => root.remove())
    }
  }, [text, label, read])
  return <div ref={box} className="page-editor text-editor rounded-md border bg-background" />
}
