// What a plugin's page talks to Harness with. The page runs in a frame of its own that can't reach
// the app or the network; it asks the app through messages. Load it in the page with
//   <script type="module"> import { harness } from '/api/plugins/page.js' </script>
// or bundle it. Its types: page.d.ts.

let nextId = 1
const waiting = new Map()
const watched = new Map() // "scope:key" -> { version, value, listeners }
const contextListeners = new Set()
let context = null

function ask(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextId++
    waiting.set(id, { resolve, reject })
    window.parent.postMessage({ harness: 1, id, method, ...params }, '*')
  })
}

window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.data?.harness !== 1) return
  const message = event.data
  if (message.id !== undefined) {
    const call = waiting.get(message.id)
    waiting.delete(message.id)
    if (message.error !== undefined) call?.reject(new Error(message.error))
    else call?.resolve(message.result)
  } else if (message.event === 'context') {
    context = message.context
    document.documentElement.dataset.theme = context.theme
    document.documentElement.style.colorScheme = context.theme
    for (const listener of contextListeners) listener(context)
  } else if (message.event === 'changed') {
    seen(message.scope, message.key, message.document)
  }
})

/** A document as it is now: tell who watches it, unless they know it already (or something newer). */
function seen(scope, key, document) {
  const entry = watched.get(`${scope}:${key}`)
  if (!entry || document.version <= entry.version) return
  entry.version = document.version
  entry.value = document.value
  for (const listener of entry.listeners) listener(document.value)
}

function storage(scope) {
  return {
    async get(key) {
      return (await ask('get', { scope, key })).value
    },
    async update(key, change) {
      let current = await ask('get', { scope, key })
      for (;;) {
        const value = change(current.value)
        const answer = await ask('set', { scope, key, value, version: current.version })
        seen(scope, key, answer)
        if (answer.saved) return answer.value
        current = answer
      }
    },
    watch(key, listener) {
      const name = `${scope}:${key}`
      let entry = watched.get(name)
      if (entry) {
        if (entry.version >= 0) listener(entry.value)
      } else {
        entry = { version: -1, value: null, listeners: new Set() }
        watched.set(name, entry)
        ask('watch', { scope, key }).then((document) => seen(scope, key, document), console.error)
      }
      entry.listeners.add(listener)
      return () => entry.listeners.delete(listener)
    },
  }
}

export const harness = {
  storage: storage('node'),
  projectStorage: storage('project'),
  onContext(listener) {
    contextListeners.add(listener)
    if (context) listener(context)
    return () => contextListeners.delete(listener)
  },
}

window.parent.postMessage({ harness: 1, event: 'ready' }, '*')
