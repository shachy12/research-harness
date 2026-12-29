import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useCreatePlugin, useModels } from '@/api/queries'
import { placesOf } from '@/app/places'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ModelFields } from '@/features/model/ModelFields'
import type { ModelSettings } from '@/features/model/modelSettings'

export const Experimental = () => (
  <span className="rounded-full bg-merge-soft px-1.5 py-0.5 text-[11px] font-medium text-merge">Experimental</span>
)

/** Say what a plugin should do: Claude makes it in a chat of its own, which opens. */
export function CreatePlugin({ projectId, onCancel, onStarted }: { projectId: string; onCancel: () => void; onStarted: () => void }) {
  const create = useCreatePlugin(projectId)
  const models = useModels()
  const navigate = useNavigate()
  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [settings, setSettings] = useState<ModelSettings>({ model: null, effort: null })
  const ready = name.trim() !== '' && prompt.trim() !== '' && !create.isPending
  return (
    <form
      className="grid gap-3 rounded-lg border p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (!ready) return
        create.mutateAsync({ name: name.trim(), prompt: prompt.trim(), ...settings }).then((chat) => {
          onStarted()
          void navigate(placesOf(chat.projectId, '').node(chat.nodeId))
        }, () => {}) // the error is shown below
      }}
    >
      <p className="flex items-center gap-2 text-sm font-medium">Create a plugin with Claude <Experimental /></p>
      <div className="grid gap-1.5">
        <Label htmlFor="new-plugin-name">Name</Label>
        <Input id="new-plugin-name" autoFocus maxLength={40} placeholder="e.g. Timeline" value={name} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="new-plugin-prompt">What should it do?</Label>
        <Textarea
          id="new-plugin-prompt"
          rows={4}
          placeholder="What you want to see and do in its tab, and what Claude should be able to do with it in your chats. A rough idea is enough: Claude asks about the rest."
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
      </div>
      {models.data && <ModelFields value={settings} catalog={models.data} onChange={setSettings} idPrefix="new-plugin" />}
      <p className="text-xs text-muted-foreground">
        This opens a chat where Claude writes and tests the plugin. Both Claude's commands there and the plugin run on this computer with your
        permissions. Nothing changes in your project until you turn the plugin on.
      </p>
      {create.isError && <p className="text-sm text-destructive">{create.error.message}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" disabled={!ready}>{create.isPending ? 'Starting…' : 'Start'}</Button>
      </div>
    </form>
  )
}
