import { Crepe, type CrepeConfig } from '@milkdown/crepe'
import { remarkPreserveEmptyLinePlugin } from '@milkdown/kit/preset/commonmark'
import { editorCodeTheme } from '@/features/files/codeTheme'
import './editor.css'

/** The Markdown editor as we use it: blocks that aren't touched keep their Markdown exactly. Start it with `createEditor`. */
export function newEditor(root: HTMLElement, text: string, { features, featureConfigs, ...rest }: CrepeConfig): Crepe {
  return new Crepe({
    root,
    defaultValue: text,
    preserveSource: true,
    ...rest,
    // Pasted images would be saved as addresses that only work until the app closes.
    features: { [Crepe.Feature.ImageBlock]: false, ...features },
    featureConfigs: { [Crepe.Feature.CodeMirror]: { theme: editorCodeTheme }, ...featureConfigs },
  })
}

export async function createEditor(editor: Crepe): Promise<void> {
  // Without this plugin an empty line isn't saved; with it, it is written into the page as `<br />`.
  await editor.editor.remove(remarkPreserveEmptyLinePlugin)
  await editor.create()
}
