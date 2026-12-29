import { type ToolCall, pluginToolLabel } from '@harness/shared'
import { BookOpenIcon, BookPlusIcon, CircleAlertIcon, FilePenIcon, FilePlusIcon, FileSearchIcon, FileTextIcon, FolderInputIcon, FolderPlusIcon, FolderSearchIcon, GitForkIcon, GlobeIcon, LoaderIcon, MessageCircleQuestionMarkIcon, PuzzleIcon, SearchIcon, TerminalIcon } from 'lucide-react'
import { Markdown } from './Markdown'

const LABEL: Record<string, { icon: typeof SearchIcon; running: string; done: string }> = {
  web_search: { icon: SearchIcon, running: 'Searching', done: 'Searched' },
  web_fetch: { icon: GlobeIcon, running: 'Fetching', done: 'Fetched' },
  read_file: { icon: FileTextIcon, running: 'Reading', done: 'Read' },
  find_files: { icon: FolderSearchIcon, running: 'Finding files', done: 'Found files' },
  search_files: { icon: FileSearchIcon, running: 'Searching files', done: 'Searched files' },
  edit_file: { icon: FilePenIcon, running: 'Editing', done: 'Edited' },
  write_file: { icon: FilePlusIcon, running: 'Writing', done: 'Wrote' },
  shell: { icon: TerminalIcon, running: 'Running', done: 'Ran' },
  fork_branches: { icon: GitForkIcon, running: 'Proposing branches', done: 'Proposed branches' },
  ask_node: { icon: MessageCircleQuestionMarkIcon, running: 'Asking', done: 'Asked' },
  list_pages: { icon: BookOpenIcon, running: 'Looking at the knowledge base', done: 'Looked at the knowledge base' },
  read_page: { icon: BookOpenIcon, running: 'Reading page', done: 'Read page' },
  suggest_edit: { icon: BookPlusIcon, running: 'Suggesting an edit to', done: 'Suggested an edit to' },
  suggest_page: { icon: BookPlusIcon, running: 'Suggesting page', done: 'Suggested page' },
  suggest_move: { icon: FolderInputIcon, running: 'Suggesting to move', done: 'Suggested to move' },
  suggest_folder: { icon: FolderPlusIcon, running: 'Suggesting folder', done: 'Suggested folder' },
  check_plugin: { icon: PuzzleIcon, running: 'Checking the plugin', done: 'Checked the plugin' },
}

/** Tools that act on one local file. */
const FILE_TOOLS = new Set(['read_file', 'edit_file', 'write_file'])

/** Show local files by name, not by full path; a question with the node it was asked of. */
const displayInput = (call: ToolCall) =>
  FILE_TOOLS.has(call.name) ? (call.input.split(/[\\/]/).pop() ?? call.input)
  : call.name === 'ask_node' ? `"${call.node?.title || 'an earlier node'}": ${call.input}`
  : call.input

/** The searches and page fetches behind a reply, one collapsible row each. */
export function ToolCalls({ calls }: { calls: ToolCall[] }) {
  if (calls.length === 0) return null
  return (
    <div className="flex flex-col gap-1">
      {calls.map((call) => (
        <ToolCallRow key={call.id} call={call} />
      ))}
    </div>
  )
}

function ToolCallRow({ call }: { call: ToolCall }) {
  const plugin = pluginToolLabel(call.name)
  const label = LABEL[call.name] ?? { icon: PuzzleIcon, running: plugin ?? 'Running', done: plugin ?? 'Ran' }
  const Icon = call.status === 'running' ? LoaderIcon : call.status === 'error' ? CircleAlertIcon : label.icon
  const verb = call.status === 'running' ? label.running : call.status === 'error' ? `${label.done} (failed)` : label.done

  return (
    <details className="group rounded-md border bg-muted/40 text-xs">
      <summary className="flex cursor-pointer items-center gap-2 px-2.5 py-1.5 text-muted-foreground">
        <Icon className={`size-3.5 shrink-0 ${call.status === 'running' ? 'animate-spin' : ''} ${call.status === 'error' ? 'text-destructive' : ''}`} />
        <span className="shrink-0 font-medium">{verb}</span>
        <span className="min-w-0 truncate font-mono text-foreground/80" title={call.input}>{displayInput(call)}</span>
        {call.status === 'done' && call.name === 'web_search' && (
          <span className="ml-auto shrink-0">
            {call.results.length} {call.results.length === 1 ? 'result' : 'results'}
          </span>
        )}
      </summary>
      <div className="flex flex-col gap-1 border-t px-2.5 py-2">
        {/* The whole call (the line above is cut to fit), also while it runs. */}
        {call.input && (
          <p className="font-mono whitespace-pre-wrap break-all text-foreground/80">{call.name === 'shell' ? `$ ${call.input}` : call.input}</p>
        )}
        {call.error && <p className="text-destructive">Error: {call.error.replaceAll('_', ' ')}</p>}
        {call.status === 'running' && <p className="text-muted-foreground">Waiting for results…</p>}
        {call.output && call.name === 'ask_node' ? (
          // The asked node's answer.
          <div className="max-h-96 overflow-auto rounded bg-background/60 p-2 text-sm">
            <Markdown text={call.output} />
          </div>
        ) : call.output && (
          <pre className="max-h-64 overflow-auto rounded bg-background/60 p-2 font-mono whitespace-pre-wrap break-all text-foreground/80">
            {call.output}
          </pre>
        )}
        {call.results.map((r) => (
          <a
            key={r.url}
            href={r.url}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 truncate text-primary hover:underline"
            title={r.url}
          >
            {r.title || r.url}
          </a>
        ))}
      </div>
    </details>
  )
}
