import 'katex/dist/katex.min.css'
import { memo, useMemo } from 'react'
import ReactMarkdown, { type Components, defaultUrlTransform } from 'react-markdown'
import { Link } from 'react-router'
import rehypeKatex from 'rehype-katex'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import { prepareMath } from '@/lib/math'
import { rehypeSections } from '@/lib/sections'
import { SelectableListItem, SelectableSection, SelectableTableRow } from './SelectableItem'

// Shorthands models use without defining them (KaTeX itself has \R, \N, \Z); unknown ones show in red.
const MACROS = { '\\F': '\\mathbb{F}', '\\Q': '\\mathbb{Q}', '\\C': '\\mathbb{C}', '\\E': '\\mathbb{E}' }
const KATEX: [typeof rehypeKatex, { throwOnError: boolean; strict: boolean; macros: Record<string, string> }] = [
  rehypeKatex,
  { throwOnError: false, strict: false, macros: MACROS },
]

const link: Components['a'] = (props) => <a {...props} target="_blank" rel="noreferrer" />

/** Keeps `node:` links (knowledge base pages use them), which react-markdown would drop as unknown. */
const keepNodeLinks = (url: string) => (url.startsWith('node:') ? url : defaultUrlTransform(url))

/**
 * Render model output (Markdown with tables, lists, code) with readable typography.
 * Math in $…$ / $$…$$ is typeset with KaTeX; a formula KaTeX can't parse is shown as its source.
 * With a `messageId` (a saved reply), list items, table rows and sections (a heading or bold lead-in
 * line and what follows it) can be clicked to pick them for a fork. `base` is where `text` starts in
 * the reply (a reply is rendered in pieces between its tool calls). `links` gives the address in the
 * app a link leads to, or null for an ordinary link; pass a stable function.
 *
 * Memoized: parsing and typesetting is slow (a long chat takes hundreds of milliseconds), so a piece
 * is only rendered again when its own text changes, not whenever the page around it does.
 */
export const Markdown = memo(function Markdown({ text, messageId, base = 0, links }: {
  text: string
  messageId?: string
  base?: number
  links?: (href: string) => string | null
}) {
  const prepared = useMemo(() => prepareMath(text), [text])
  // Stable between renders, so ticking an item doesn't remount the whole reply.
  const components = useMemo<Components>(
    () => ({
      a: links
        ? (props) => {
            const to = props.href ? links(props.href) : null
            return to ? <Link to={to} title={props.title}>{props.children}</Link> : link(props)
          }
        : link,
      ...(messageId && {
        li: (props) => <SelectableListItem {...props} messageId={messageId} markdown={prepared} base={base} />,
        tr: (props) => <SelectableTableRow {...props} messageId={messageId} markdown={prepared} base={base} />,
        section: (props) => <SelectableSection {...props} messageId={messageId} markdown={prepared} base={base} />,
      }),
    }),
    [messageId, prepared, base, links],
  )
  return (
    <div className="prose prose-sm max-w-none dark:prose-invert prose-pre:overflow-x-auto prose-table:block prose-table:overflow-x-auto [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={messageId ? [rehypeSections, KATEX] : [KATEX]}
        components={components}
        urlTransform={links ? keepNodeLinks : undefined}
      >
        {prepared}
      </ReactMarkdown>
    </div>
  )
})
