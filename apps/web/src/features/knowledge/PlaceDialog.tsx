import { MAIN_PAGE } from '@harness/shared'
import { useState } from 'react'
import { useCreateFolder, useCreatePage, useDeleteFolder, useDeletePage, useMovePage } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { TreeRow } from './pieces'

/** What the dialog is for, and the folder it starts with. */
export type Placing =
  | { kind: 'new-page' | 'new-folder'; folder: string }
  | { kind: 'move'; folder: string; item: TreeRow }

const TOP = '/'

/** A name and a folder: for a new page or folder, or to rename or move one. */
export function PlaceDialog({ projectId, placing, folders, onDone, onClose }: {
  projectId: string
  placing: Placing
  folders: string[]
  onDone: (from: string | null, to: string) => void
  onClose: () => void
}) {
  const item = placing.kind === 'move' ? placing.item : null
  const [name, setName] = useState(item?.title ?? '')
  const [folder, setFolder] = useState(placing.folder || TOP)
  const createPage = useCreatePage(projectId)
  const createFolder = useCreateFolder(projectId)
  const move = useMovePage(projectId)
  const busy = createPage.isPending || createFolder.isPending || move.isPending
  const error = createPage.error ?? createFolder.error ?? move.error
  const isMain = item?.path === MAIN_PAGE
  const forFolder = placing.kind === 'new-folder' || item?.folder
  // A folder can't go into itself.
  const choices = [TOP, ...folders.filter((f) => !item?.folder || !`${f}/`.startsWith(`${item.path}/`))]

  const submit = async () => {
    const to = { folder: folder === TOP ? '' : folder, name: name.trim() }
    try {
      if (item) {
        const from = item.folder ? `${item.path}/` : item.path
        const { path } = await move.mutateAsync({ from, name: to.name, ...(isMain ? {} : { folder: to.folder }) })
        onDone(from, path)
      } else if (placing.kind === 'new-page') {
        onDone(null, (await createPage.mutateAsync({ title: to.name, folder: to.folder })).path)
      } else {
        await createFolder.mutateAsync(to)
      }
      onClose()
    } catch {
      // shown below
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{item ? `Rename${isMain ? '' : ' or move'} "${item.title}"` : forFolder ? 'New folder' : 'New page'}</DialogTitle>
          <DialogDescription>
            {item
              ? 'Links to it are updated.'
              : forFolder ? 'A place for pages that belong together.' : 'A topic of your research. Every conversation in this project can read it.'}
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <div className="grid gap-1.5">
            <Label htmlFor="place-name">{forFolder ? 'Name' : 'Title'}</Label>
            <Input id="place-name" autoFocus maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          {!isMain && choices.length > 1 && (
            <div className="grid gap-1.5">
              <Label htmlFor="place-folder">Folder</Label>
              <Select value={folder} onValueChange={(v) => v && setFolder(v)}>
                <SelectTrigger id="place-folder" className="w-full">
                  <SelectValue>{(v: string) => folderLabel(v)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {choices.map((f) => <SelectItem key={f} value={f}>{folderLabel(f)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          )}
          {error && <p className="text-sm text-destructive">{error.message}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!name.trim() || busy}>{item ? 'Save' : 'Create'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

const folderLabel = (folder: string) => (folder === TOP ? 'Top level' : folder)

export function DeleteDialog({ projectId, item, onDeleted, onClose }: {
  projectId: string
  item: Pick<TreeRow, 'path' | 'title' | 'folder'>
  onDeleted: () => void
  onClose: () => void
}) {
  const page = useDeletePage(projectId)
  const folder = useDeleteFolder(projectId)
  const remove = item.folder ? folder : page
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Delete "{item.title}"?</DialogTitle>
          <DialogDescription>
            {item.folder
              ? 'Only an empty folder can be deleted.'
              : "The page disappears for you and every conversation. Its text stays in the git history of the knowledge base's folder."}
          </DialogDescription>
        </DialogHeader>
        {remove.isError && <p className="text-sm text-destructive">{remove.error.message}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button
            variant="destructive"
            disabled={remove.isPending}
            onClick={() => void remove.mutateAsync(item.path).then(() => { onClose(); onDeleted() }, () => {})}
          >
            Delete
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
