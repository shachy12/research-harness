# Plugins

A plugin adds a **tab** to a project and **tools** the model can use with it. This folder holds the ones that come with Harness:

- `mindmap/`: the user's map of the project's ideas.
- `api/`: not a plugin, but what plugins are written against (`plugin.ts` for tools, `page.d.ts` for the tab) and the program that runs them.

Your own plugins live anywhere outside this repository. Turn plugins on per project with the **Plugins** button; add yours there with **Add plugin…**, or put its folder into `plugins/` in Harness's data folder.

> A plugin's server module is a program that runs on your computer with your permissions. Only add ones you trust.

## The rule

A plugin owns its data, its tab and its tools. It can't fork, send messages, merge, or use another plugin: **the model is what connects them**. To turn ideas of a mindmap into branches, ask in the chat; the model proposes the fork and you approve it.

## Making one with Claude (experimental)

**Plugins → Create with Claude…**: say what you need, and Claude writes the plugin with you in a chat of its own (a project in the sidebar, marked with a puzzle piece). Turn it on with the button under that chat, and go back there to change it. Claude can't see the tab, so tell it what looks or works wrong.

## Writing one

Three files, no build step and no Harness code needed. This is a complete plugin, a list of open questions per node:

`plugin.json`
```json
{
  "id": "questions",
  "name": "Questions",
  "description": "Open questions of each node.",
  "version": "1.0.0",
  "icon": "❓",
  "scope": "node",
  "server": "server.mjs",
  "page": "page/index.html"
}
```

`server.mjs`
```js
export default {
  tools: {
    add: {
      description: "Add an open question to this conversation's list, which the user sees in a tab.",
      input: { type: 'object', required: ['question'], properties: { question: { type: 'string' } } },
      async run({ question }, harness) {
        const list = await harness.storage.update('list', (list) => [...(list ?? []), question]);
        return `Added. There are ${list.length} questions now.`;
      },
    },
    read: {
      description: 'Read the open questions of this conversation.',
      input: { type: 'object', properties: {} },
      readOnly: true,
      run: async (_, harness) => JSON.stringify((await harness.storage.get('list')) ?? []),
    },
  },
};
```

`page/index.html`
```html
<!doctype html>
<meta charset="utf-8" />
<style>body { font: 14px system-ui; } [data-theme='dark'] { background: #0a0a0a; color: #fafafa; }</style>
<ul id="list"></ul>
<input id="new" placeholder="A question, then Enter" />
<script type="module">
  import { harness } from '/api/plugins/page.js';
  harness.storage.watch('list', (list) => {
    document.querySelector('#list').replaceChildren(...(list ?? []).map((q) => Object.assign(document.createElement('li'), { textContent: q })));
  });
  document.querySelector('#new').onchange = (e) => {
    const question = e.target.value;
    e.target.value = '';
    harness.storage.update('list', (list) => [...(list ?? []), question]);
  };
</script>
```

After changing it, press **Reload** in the Plugins dialog. If it can't start, the dialog shows why.

### plugin.json

| Field | |
|---|---|
| `id` | Lowercase letters, digits and `-`. Tools are named `<id>_<tool>`, data is kept under it: don't change it later. |
| `scope` | `node`: the tab belongs to the open node. `project`: the same for the whole project. |
| `server` | The module with the tools, as one JavaScript file (Node 24). Optional. |
| `page` | The tab's HTML file; the files next to it are served too. Optional. |
| `icon` | An emoji. |

### Data

JSON documents by key, up to 1 MB each, kept in Harness's database (so backups include them).

- `harness.storage` is the node's. A branch starts with a copy of its parent's, as it is when the branch is made; a merged node starts empty.
- `harness.projectStorage` is the whole project's.
- `update(key, change)` runs `change` again if someone else saved meanwhile, so `change` must only compute the new value.

### Tools

- Write descriptions for the model: what the tool is for and when to use it.
- Throw an `Error` with a helpful message when the arguments make no sense; the model reads it and tries again.
- Tools that change something only work while the node writes a reply to you, not when another node asks it something. Mark the others `readOnly`.
- `note(harness)`, next to `tools`, may return text to put in front of your next message, e.g. what you changed in the tab since the model last looked.
- Tools are part of the prompt. Turning a plugin on or off, or changing its tools, makes each node read its conversation again once (not from the cache).

### The tab

The page runs in a sandboxed frame: no network, no access to Harness or its storage except through `harness` from `/api/plugins/page.js`. Its files have to be with it. `harness.onContext` gives the node, the project and the theme; `<html data-theme>` is set to `light` or `dark`.

### With packages or TypeScript

Harness never installs anything for a plugin, so bundle them: `npm install` the packages and `esbuild` in the plugin's folder, keep the sources in `src/`, and let `plugin.json` name the built files (`dist/server.mjs`, `dist/page/index.html`). A `build.mjs` for that:

```js
import fs from 'node:fs';
import { build } from 'esbuild';

fs.mkdirSync('dist/page', { recursive: true });
fs.copyFileSync('src/page.html', 'dist/page/index.html'); // loads ./page.js as a module, and ./page.css if page.tsx imports CSS
await build({ entryPoints: ['src/server.ts'], outfile: 'dist/server.mjs', bundle: true, platform: 'node', format: 'esm', target: 'node24' });
await build({
  entryPoints: ['src/page.tsx'], outfile: 'dist/page/page.js', bundle: true, minify: true, format: 'esm', target: 'es2023', jsx: 'automatic',
  external: ['/api/plugins/page.js'], // Harness serves it
  define: { 'process.env.NODE_ENV': '"production"' },
});
```

`mindmap/` is a full example with React. It is part of this repository and gets its types and `page.js` from `@harness/plugin-api`, which isn't on npm: outside of it, import `/api/plugins/page.js` as above, and copy `api/plugin.ts` and `api/page.d.ts` if you want the types.

## Limits

- Nodes in the sandbox don't get plugin tools.
- Server modules are JavaScript only (`api/runner.ts` speaks MCP to Harness, so other languages could be added).
