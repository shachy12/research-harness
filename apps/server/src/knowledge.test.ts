import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GraphResponse, KnowledgeBase, KnowledgePageContent } from '@harness/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from './app.ts';
import { openDatabase } from './db/database.ts';
import { Repository } from './db/repository.ts';
import { PlaceholderProvider } from './llm/placeholder.ts';
import type { ReplyContext } from './llm/index.ts';
import { type HarnessToolName, callHarnessTool } from './tools/harness.ts';
import { Workspaces } from './workspace.ts';

/** Records what each reply was sent; a message with "hold" keeps the reply running until `release()`, "fail" fails it. */
class Provider extends PlaceholderProvider {
  override readonly canEdit = false as unknown as true;
  messages: string[] = [];
  release = () => {};

  override async *streamReply(ctx: ReplyContext, signal: AbortSignal) {
    this.messages.push(ctx.message);
    if (ctx.message.includes('fail')) throw new Error('failed');
    if (ctx.message.includes('hold')) {
      await new Promise<void>((resolve) => {
        this.release = resolve;
        signal.addEventListener('abort', () => resolve());
      });
    }
    yield { type: 'text' as const, text: 'ok' };
  }
}

let app: ReturnType<typeof createApp>;
let repo: Repository;
let llm: Provider;
let node: string;
let folder: string;

const BASE = '/projects/p/knowledge';

async function call<T>(method: string, url: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await app.request(`/api${url}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: (await res.json()) as T };
}
const tool = (name: HarnessToolName, args: Record<string, unknown> = {}, from = node, query = '') =>
  callHarnessTool(`http://localhost/api/mcp/${from}${query}`, name, args, (req) => app.request(req));
const overview = async () => (await call<KnowledgeBase>('GET', BASE)).data;
const read = async (page: string) => (await call<KnowledgePageContent>('GET', `${BASE}/page?path=${encodeURIComponent(page)}`)).data.content;
const log = () => execFileSync('git', ['log', '--format=%s'], { cwd: folder, encoding: 'utf8' }).trim().split('\n');

async function say(content: string) {
  const res = await app.request(`/api/nodes/${node}/messages`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }),
  });
  await res.text();
}
/** Run `fn` while the node is writing a reply (suggestions are only taken then). */
async function whileReplying(fn: () => Promise<void>) {
  const reply = say('hold');
  await new Promise((r) => setTimeout(r, 20));
  try {
    await fn();
  } finally {
    llm.release();
    await reply;
  }
}

beforeEach(async () => {
  repo = new Repository(openDatabase(':memory:'));
  const workspaces = new Workspaces(mkdtempSync(path.join(tmpdir(), 'harness-kb-')));
  repo.createProject('p', 'P', 'Main thread');
  llm = new Provider(0);
  app = createApp({ repo, llm, workspaces });
  node = repo.listNodes('p')[0].id;
  folder = path.join(workspaces.managedOf(repo.getProject('p')!), 'knowledge');
});

const makePage = async (title: string, body: string, inFolder = '') => {
  const { data: page } = await call<KnowledgePageContent>('POST', `${BASE}/page`, { title, folder: inFolder });
  await call('PUT', `${BASE}/page`, { path: page.path, content: `${page.content}\n${body}\n`, base: page.content });
  return page.path;
};

describe('knowledge base pages', () => {
  it('creates, edits and deletes pages in folders, keeping their history', async () => {
    expect(await overview()).toMatchObject({ pages: [{ path: 'main.md', title: 'P' }], folders: [], suggestions: [] });
    const attacks = await makePage('Known attacks (2024)', 'ISD is the best one.');
    expect(attacks).toBe('known-attacks-2024.md');
    const child = await makePage('ISD', 'Details.', 'Known attacks');
    expect(child).toBe('Known-attacks/isd.md');
    expect((await overview()).pages).toEqual([{ path: child, title: 'ISD' }, { path: attacks, title: 'Known attacks (2024)' }, { path: 'main.md', title: 'P' }]);
    expect(await read(attacks)).toBe('# Known attacks (2024)\n\nISD is the best one.\n');

    expect((await call('DELETE', `${BASE}/page?path=main.md`)).status).toBe(409);
    expect((await call('DELETE', `${BASE}/folder?path=Known-attacks`)).status).toBe(409); // not empty
    expect((await call('DELETE', `${BASE}/page?path=${child}`)).status).toBe(200);
    expect((await call('DELETE', `${BASE}/folder?path=Known-attacks`)).status).toBe(200);
    expect(existsSync(path.join(folder, 'Known-attacks'))).toBe(false);
    expect(log()).toEqual([`Delete ${child}`, `Edit ${child}`, `Add ${child}`, `Edit ${attacks}`, `Add ${attacks}`, 'Start the knowledge base']);
  });

  it('puts edits saved shortly after each other in one commit', async () => {
    const page = (await call<KnowledgePageContent>('POST', `${BASE}/page`, { title: 'Notes' })).data;
    let base = page.content;
    for (const content of ['# Notes\n\na\n', '# Notes\n\nab\n', page.content, '# Notes\n\nabc\n']) {
      expect((await call('PUT', `${BASE}/page`, { path: page.path, content, base })).status).toBe(200);
      base = content;
    }
    expect(await read(page.path)).toBe('# Notes\n\nabc\n');
    expect(log().slice(0, 3)).toEqual(['Edit notes.md', 'Add notes.md', 'Start the knowledge base']);
  });

  it('refuses to overwrite a page changed meanwhile, and commits outside edits on their own', async () => {
    const page = await makePage('Notes', 'One.');
    const base = await read(page);
    writeFileSync(path.join(folder, page), '# Notes\r\n\r\nOne, edited in VS Code.\r\n');
    expect((await call('PUT', `${BASE}/page`, { path: page, content: 'mine', base })).status).toBe(409);
    const current = await read(page);
    expect(current).toBe('# Notes\n\nOne, edited in VS Code.\n');
    expect((await call('PUT', `${BASE}/page`, { path: page, content: `${current}Two.\n`, base: current })).status).toBe(200);
    expect(readFileSync(path.join(folder, page), 'utf8')).toBe('# Notes\r\n\r\nOne, edited in VS Code.\r\nTwo.\r\n'); // line endings kept
    expect(log().slice(0, 2)).toEqual([`Edit ${page}`, 'Edits made outside Harness']);
  });

  it('moves and renames pages and folders, keeping links, suggestions and what was read', async () => {
    const attacks = await makePage('Attacks', 'See [ISD](isd/isd.md#cost), [keys](keys.md) and `[code](keys.md)`.');
    const isd = await makePage('ISD', 'Back to [attacks](../attacks.md), [web](https://x.org/keys.md), [chat](node:abc/keys.md).', 'isd');
    const keys = await makePage('Keys', '128 bits, see [attacks](attacks.md).');
    await whileReplying(async () => {
      await tool('read_page', { page: attacks });
      await tool('suggest_edit', { page: keys, old_string: '128 bits, see [attacks](attacks.md)', new_string: '256 bits', reason: 'r' });
      await tool('suggest_page', { title: 'New', content: 'See [keys](../keys.md).', folder: 'isd', reason: 'r' });
    });
    const move = (from: string, to: { folder?: string; name?: string }) => call<{ path: string; error?: string }>('POST', `${BASE}/move`, { from, ...to });

    // A page into a folder that doesn't exist yet, then the folder, then a new title.
    expect((await move(keys, { folder: 'crypto/key material' })).data.path).toBe('crypto/key-material/keys.md');
    expect((await move('isd/', { folder: 'crypto' })).data.path).toBe('crypto/isd');
    expect((await move(attacks, { name: 'Known attacks' })).data.path).toBe('known-attacks.md');
    expect(await read('known-attacks.md')).toBe('# Known attacks\n\nSee [ISD](crypto/isd/isd.md#cost), [keys](crypto/key-material/keys.md) and `[code](keys.md)`.\n');
    expect(await read('crypto/isd/isd.md')).toContain('[attacks](../../known-attacks.md), [web](https://x.org/keys.md), [chat](node:abc/keys.md)');
    expect(await read('crypto/key-material/keys.md')).toContain('[attacks](../../known-attacks.md)');
    expect((await overview()).folders).toEqual(['crypto', 'crypto/isd', 'crypto/key-material']);
    expect(existsSync(path.join(folder, isd))).toBe(false);

    // The suggestions still fit, and the model isn't told a page it read has changed.
    expect((await overview()).suggestions).toMatchObject([
      { kind: 'edit', page: 'crypto/key-material/keys.md', outdated: false },
      { kind: 'page', page: 'crypto/isd', newText: 'See [keys](../key-material/keys.md).' },
    ]);
    await say('Go on');
    expect(llm.messages.at(-1)).toBe('Go on');

    // Refused: the main page, a place that is taken, a folder into itself.
    expect((await move('main.md', { folder: 'crypto' })).status).toBe(409);
    expect((await move('main.md', { name: 'Overview' })).data.path).toBe('main.md');
    expect(await read('main.md')).toBe('# Overview\n');
    await makePage('Keys', 'Other.');
    expect((await move('keys.md', { folder: 'crypto/key-material' })).status).toBe(409);
    expect((await move('crypto/', { folder: 'crypto/isd' })).status).toBe(409);
    expect((await move('../../x', { folder: '' })).status).toBe(404);
    expect((await move('keys.md', { folder: '../..' })).data.path).toBe('keys.md'); // no way out of the folder
    // Only the case of a name changes.
    expect((await move('crypto/', { name: 'Crypto' })).data.path).toBe('Crypto');
    expect((await overview()).folders[0]).toBe('Crypto');
    expect((await call('POST', `${BASE}/folder`, { name: 'Empty one', folder: 'crypto' })).data).toEqual({ path: 'Crypto/Empty-one' });
    expect((await call('POST', `${BASE}/folder`, { name: 'empty one', folder: 'Crypto' })).status).toBe(409);
  });

  it('only reads pages inside its folder', async () => {
    await makePage('Notes', 'One.');
    writeFileSync(path.join(folder, '..', 'secret.md'), 'secret');
    mkdirSync(path.join(folder, '.obsidian'));
    writeFileSync(path.join(folder, '.obsidian', 'x.md'), 'hidden');
    for (const p of ['../secret.md', '..\\secret.md', path.join(folder, '..', 'secret.md'), '.obsidian/x.md', '.git/config']) {
      expect((await call('GET', `${BASE}/page?path=${encodeURIComponent(p)}`)).status).toBe(404);
    }
  });
});

describe('suggestions', () => {
  it('changes a page only when the user accepts, and tells the model what was decided', async () => {
    const page = await makePage('Notes', 'The key is 128 bits.\n\nOpen question.');
    await whileReplying(async () => {
      expect((await tool('list_pages')).text).toContain('- notes.md: Notes');
      expect(await tool('suggest_edit', { page, old_string: '128 bits', new_string: '256 bits, see [code](node:this/src/k.py)', reason: 'Measured.' })).toMatchObject({ isError: false });
      expect(await tool('suggest_edit', { page: 'Notes', old_string: 'Open question.', new_string: 'Closed.', reason: 'Settled.' })).toMatchObject({ isError: false });
      const text = (await tool('read_page', { page })).text;
      expect(text).toContain('The key is 128 bits.');
      expect(text).toContain('your edits of it that wait for the user');
    });

    const { suggestions } = await overview();
    expect(suggestions).toMatchObject([
      { kind: 'edit', page, nodeTitle: 'Main thread', outdated: false, untrusted: false, newText: `256 bits, see [code](node:${node}/src/k.py)` },
      { newText: 'Closed.' },
    ]);
    expect((await call<GraphResponse>('GET', '/projects/p/graph')).data.pendingSuggestions).toBe(2);
    expect(await read(page)).toContain('128 bits');

    expect((await call('POST', `${BASE}/suggestions/${suggestions[0].id}/accept`, {})).status).toBe(200);
    expect(await read(page)).toContain(`The key is 256 bits, see [code](node:${node}/src/k.py).`);
    expect((await call('POST', `${BASE}/suggestions/${suggestions[1].id}/reject`)).status).toBe(200);
    expect(await read(page)).toContain('Open question.');
    expect((await call('POST', `${BASE}/suggestions/${suggestions[0].id}/accept`, {})).status).toBe(409); // already decided
    expect((await overview()).suggestions).toEqual([]);

    await say('fail'); // no reply was saved, so the next message says it again
    await say('Go on');
    for (const message of llm.messages.slice(-2)) {
      expect(message).toContain('- accepted: edit of notes.md ("256 bits');
      expect(message).toContain('- rejected: edit of notes.md ("Closed.")');
    }
    await say('And now');
    expect(llm.messages.at(-1)).toBe('And now');
  });

  it('tells the model once when a page it read has changed, also in branches', async () => {
    const page = await makePage('Notes', 'One.');
    const unread = await makePage('Other', 'One.');
    const edit = (p: string, text: string) => writeFileSync(path.join(folder, p), text); // as another program would
    await whileReplying(async () => {
      expect((await tool('read_page', { page })).text).toContain('One.');
      const asker = repo.createNode({ projectId: 'p', title: 'Asker', parentIds: [] });
      await tool('read_page', { page: unread }, node, `?for=${asker.id}`); // read while being asked: not remembered
    });
    await say('Nothing changed');
    expect(llm.messages.at(-1)).toBe('Nothing changed');

    const branch = repo.createNode({ projectId: 'p', title: 'Branch', parentIds: [node] });
    edit(page, '# Notes\n\nTwo.\n');
    edit(unread, '# Other\n\nTwo.\n');
    await say('fail'); // no reply was saved, so the next message says it again
    await say('Go on');
    for (const message of llm.messages.slice(-2)) {
      expect(message).toContain(`has read and that changed since:\n- ${page}\n`);
      expect(message).not.toContain(unread);
    }
    await say('Told already');
    expect(llm.messages.at(-1)).toBe('Told already');
    await whileReplying(async () => {
      expect((await tool('list_pages')).text).toContain('- notes.md: Notes (changed since you read it)');
      await tool('read_page', { page });
      expect((await tool('list_pages')).text).not.toContain('changed since');
    });
    edit(page, '# Notes\n\nThree.\n');
    await say('Changed again');
    expect(llm.messages.at(-1)).toContain('changed since');

    // The branch inherited what its parent had read, not what the parent heard later.
    const main = node;
    node = branch.id;
    await call('DELETE', `${BASE}/page?path=${page}`);
    await say('In the branch');
    expect(llm.messages.at(-1)).toContain(`- ${page} (deleted)`);
    node = main;
  });

  it('does not report the model\'s own accepted change, unless the user reworded it', async () => {
    const page = await makePage('Notes', 'One. Two.');
    await whileReplying(async () => {
      await tool('read_page', { page });
      await tool('suggest_edit', { page, old_string: 'One.', new_string: '1.', reason: 'r' });
      await tool('suggest_edit', { page, old_string: 'Two.', new_string: '2.', reason: 'r' });
    });
    const [one, two] = (await overview()).suggestions;
    await call('POST', `${BASE}/suggestions/${one.id}/accept`, {});
    await say('First');
    expect(llm.messages.at(-1)).toContain('- accepted');
    expect(llm.messages.at(-1)).not.toContain('changed since');
    await call('POST', `${BASE}/suggestions/${two.id}/accept`, { newText: 'Two!' });
    await say('Second');
    expect(llm.messages.at(-1)).toContain('changed since');
  });

  it('handles requests that arrive at the same moment one at a time', async () => {
    const lines = Array.from({ length: 8 }, (_, i) => `Line ${i}.`);
    const page = await makePage('Notes', lines.join('\n\n'));
    const other = repo.createNode({ projectId: 'p', title: 'Other', parentIds: [] });
    await whileReplying(async () => {
      const results = await Promise.all(lines.map((l, i) => tool('suggest_edit', { page, old_string: l, new_string: `Done ${i}.`, reason: 'r' })));
      expect(results.every((r) => !r.isError)).toBe(true);
    });
    const { suggestions } = await overview();
    expect(suggestions).toHaveLength(8);

    // Every accept lands, each on top of the others; reads in between see whole versions only.
    const [accepts, reads] = await Promise.all([
      Promise.all(suggestions.map((s) => call('POST', `${BASE}/suggestions/${s.id}/accept`, {}))),
      Promise.all(Array.from({ length: 20 }, () => tool('read_page', { page }, other.id))),
    ]);
    expect(accepts.map((a) => a.status)).toEqual(Array(8).fill(200));
    for (const r of reads) expect(r.text.match(/(Line|Done) \d\./g)).toHaveLength(8);
    const now = await read(page);
    expect(now.match(/Done \d\./g)).toHaveLength(8);

    // Edits from the same version: one is saved, the others are refused, not written over it.
    const saves = await Promise.all(['A', 'B', 'C'].map((t) => call('PUT', `${BASE}/page`, { path: page, base: now, content: `# Notes\n\n${t}\n` })));
    expect(saves.map((s) => s.status).sort()).toEqual([200, 409, 409]);
    const saved = 'ABC'[saves.findIndex((s) => s.status === 200)];
    expect(await read(page)).toBe(`# Notes\n\n${saved}\n`);

    // One suggestion decided three times at once: only one decision counts, and the page matches it.
    await whileReplying(async () => { await tool('suggest_edit', { page, old_string: `\n${saved}\n`, new_string: '\nZ\n', reason: 'r' }); });
    const url = `${BASE}/suggestions/${(await overview()).suggestions[0].id}`;
    const decided = await Promise.all([call('POST', `${url}/accept`, {}), call('POST', `${url}/reject`), call('POST', `${url}/accept`, {})]);
    expect(decided.map((d) => d.status).sort()).toEqual([200, 409, 409]);
    expect(await read(page)).toBe(`# Notes\n\n${decided[1].status === 200 ? saved : 'Z'}\n`);

    // Pages with the same title get files of their own.
    const made = await Promise.all([1, 2, 3].map(() => call<KnowledgePageContent>('POST', `${BASE}/page`, { title: 'Same' })));
    expect(new Set(made.map((m) => m.data.path)).size).toBe(3);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: folder, encoding: 'utf8' })).toBe('');
  });

  it('takes the user\'s wording, and creates suggested pages', async () => {
    await whileReplying(async () => {
      await tool('suggest_page', { title: 'ISD', content: 'Old.', folder: 'attacks', reason: 'New topic.' });
      const again = await tool('suggest_page', { title: 'ISD', content: 'It is slow.', folder: 'attacks/', reason: 'New topic.' });
      expect(again.text).toContain('in place of your earlier suggestion');
      expect(again.text).toContain('attacks/isd.md');
      expect(await tool('read_page', { page: 'ISD' })).toMatchObject({ isError: true }); // not a page yet
    });
    const [s] = (await overview()).suggestions;
    const { data } = await call<KnowledgePageContent>('POST', `${BASE}/suggestions/${s.id}/accept`, { newText: 'It is *very* slow.' });
    expect(data).toEqual({ path: 'attacks/isd.md', title: 'ISD', content: '# ISD\n\nIt is *very* slow.\n' });
    await say('Go on');
    expect(llm.messages.at(-1)).toContain('- accepted with changes by the user: new page "ISD", now the page attacks/isd.md');
  });

  it('lets the model revise its own undecided suggestions, also with other text or another title', async () => {
    const page = await makePage('Notes', 'The key is 128 bits. RSA is slow.');
    const edit = (old_string: string, new_string: string, replaces?: string[]) => tool('suggest_edit', { page, old_string, new_string, reason: 'r', replaces });
    const idIn = (text: string) => /id (\w{8})/.exec(text)![1];
    let first = '';
    let topic = '';
    await whileReplying(async () => {
      first = idIn((await edit('128 bits', '256 bits')).text);
      topic = idIn((await tool('suggest_page', { title: 'RSA', content: 'Slow.', reason: 'r' })).text);
    });
    await whileReplying(async () => {
      expect((await tool('read_page', { page })).text).toContain(`Suggestion ${first}`);
      expect((await tool('list_pages')).text).toContain(`${topic}: new page "RSA"`);
      // Overlapping text without saying it is a revision: the model is told how.
      const refused = await edit('The key is 128 bits.', 'We use 256-bit keys.');
      expect(refused).toMatchObject({ isError: true });
      expect(refused.text).toContain(`replaces: ["${first}"]`);
      expect(await edit('The key is 128 bits.', 'We use 256-bit keys.', [first])).toMatchObject({ isError: false });
      expect(await tool('suggest_page', { title: 'Ruled out', content: 'RSA: slow.', reason: 'r', replaces: [topic] })).toMatchObject({ isError: false });
      expect((await edit('RSA is slow.', 'x', [first])).text).toContain('is not a suggestion of yours'); // gone already
      const other = repo.createNode({ projectId: 'p', title: 'Other', parentIds: [] });
      repo.addSuggestion({ projectId: 'p', nodeId: other.id, kind: 'edit', page, title: null, oldText: 'RSA is slow.', newText: 'y', reason: 'r', untrusted: false });
      const theirs = repo.pendingSuggestions('p').find((s) => s.nodeId === other.id)!;
      expect(await edit('RSA is slow.', 'x', [theirs.id])).toMatchObject({ isError: true }); // another node's
    });
    expect((await overview()).suggestions).toMatchObject([
      { kind: 'edit', oldText: 'The key is 128 bits.', newText: 'We use 256-bit keys.' },
      { kind: 'page', title: 'Ruled out' },
      { newText: 'y' },
    ]);
  });

  it('lets the model suggest moving, renaming and making folders', async () => {
    const attacks = await makePage('Attacks', 'x');
    await makePage('Keys', 'See [attacks](attacks.md).');
    await whileReplying(async () => {
      expect((await tool('list_pages')).text).toContain('- main.md: P (the main page)\n- attacks.md: Attacks\n');
      const move = (from: string, to: string, title?: string) => tool('suggest_move', { from, to, title, reason: 'r' });
      expect((await move('nope.md', 'x/')).text).toContain('There is no page or folder');
      expect((await move('main.md', 'x/')).isError).toBe(true);
      expect((await move('attacks.md', 'keys')).text).toContain('There is a "keys.md" already');
      expect((await move('attacks.md', 'attacks.md')).text).toContain('there already');
      await move('attacks.md', 'old/');
      expect((await move('attacks.md', 'known.md')).text).toContain('keeps its title "Attacks"');
      expect((await move('attacks.md', 'crypto/Known attacks.md', 'Known attacks')).text).toContain('in place of');
      await move('keys.md', 'crypto/');
      expect(await tool('suggest_folder', { path: 'open questions', reason: 'r' })).toMatchObject({ isError: false });
    });
    const { suggestions } = await overview();
    expect(suggestions).toMatchObject([
      { kind: 'move', page: attacks, newText: 'crypto/Known-attacks.md', title: 'Known attacks', outdated: false },
      { kind: 'move', page: 'keys.md', newText: 'crypto/keys.md', title: null },
      { kind: 'folder', page: 'open-questions' },
    ]);
    for (const s of suggestions) expect((await call('POST', `${BASE}/suggestions/${s.id}/accept`, {})).status).toBe(200);
    const after = await overview();
    expect(after.folders).toEqual(['crypto', 'open-questions']);
    expect(await read('crypto/Known-attacks.md')).toBe('# Known attacks\n\nx\n');
    expect(await read('crypto/keys.md')).toContain('[attacks](Known-attacks.md)');
    await say('Go on');
    expect(llm.messages.at(-1)).toContain('- accepted: move of attacks.md to crypto/Known-attacks.md, titled "Known attacks"');
    expect(llm.messages.at(-1)).toContain('- accepted: new folder open-questions/');

    // A move whose place was taken meanwhile can only be dismissed.
    await makePage('Later', 'x');
    await whileReplying(async () => { await tool('suggest_move', { from: 'later.md', to: 'crypto/', reason: 'r' }); });
    await makePage('Later', 'y', 'crypto');
    const [s] = (await overview()).suggestions;
    expect(s.outdated).toBe(true);
    expect((await call('POST', `${BASE}/suggestions/${s.id}/accept`, {})).status).toBe(409);
    expect((await overview()).suggestions).toHaveLength(1);
  });

  it('takes a rewording of the whole blocks an edit is in', async () => {
    const page = await makePage('Notes', 'The key is 128 bits long.\n\nMore.');
    await whileReplying(async () => { await tool('suggest_edit', { page, old_string: '128', new_string: '256', reason: 'r' }); });
    const accept = `${BASE}/suggestions/${(await overview()).suggestions[0].id}/accept`;
    expect((await call('POST', accept, { oldText: 'More.', newText: 'x' })).status).toBe(409); // not where the edit is
    expect((await call('POST', accept, { oldText: 'The key is 128 bits long.', newText: 'Keys have 192 bits.' })).status).toBe(200);
    expect(await read(page)).toBe('# Notes\n\nKeys have 192 bits.\n\nMore.\n');
    await say('Go on');
    expect(llm.messages.at(-1)).toContain('accepted with changes by the user');
  });

  it('marks an edit outdated once its text is gone', async () => {
    const page = await makePage('Notes', 'One.');
    await whileReplying(async () => {
      await tool('suggest_edit', { page, old_string: 'One.', new_string: 'Two.', reason: 'r' });
    });
    writeFileSync(path.join(folder, page), '# Notes\n\nChanged.\n');
    const [s] = (await overview()).suggestions;
    expect(s.outdated).toBe(true);
    expect((await call('POST', `${BASE}/suggestions/${s.id}/accept`, {})).status).toBe(409);
    expect(await read(page)).toBe('# Notes\n\nChanged.\n');
  });

  it('refuses edits that don\'t match, and suggestions outside a reply or from an asked node', async () => {
    const page = await makePage('Notes', 'One. One.');
    const edit = (old_string: string) => ({ page, old_string, new_string: 'x', reason: 'r' });
    expect((await tool('suggest_edit', edit('# Notes'))).text).toContain('while writing a reply');
    await whileReplying(async () => {
      expect((await tool('suggest_edit', edit('Three'))).text).toContain('is not in notes.md');
      expect((await tool('suggest_edit', edit('One.'))).text).toContain('more than once');
      expect((await tool('suggest_edit', { ...edit('One.'), page: 'nope.md' })).text).toContain('There is no page');
      const other = repo.createNode({ projectId: 'p', title: 'Other', parentIds: [] });
      expect((await tool('suggest_edit', edit('# Notes'), node, `?for=${other.id}`)).isError).toBe(true);
    });
    expect((await overview()).suggestions).toEqual([]);
  });

  it('flags suggestions from a conversation with sandboxed replies', async () => {
    const page = await makePage('Notes', 'One.');
    repo.addMessage(node, 'user', 'x');
    repo.addMessage(node, 'assistant', 'y', { sandboxed: true });
    await whileReplying(async () => {
      await tool('suggest_edit', { page, old_string: 'One.', new_string: 'Two.', reason: 'r' });
    });
    expect((await overview()).suggestions[0].untrusted).toBe(true);
  });

  it('keeps pages and suggestions when the project starts over', async () => {
    const page = await makePage('Notes', 'One.');
    await whileReplying(async () => {
      await tool('suggest_edit', { page, old_string: 'One.', new_string: 'Two.', reason: 'r' });
    });
    await call('POST', '/projects/p/reset');
    const after = await overview();
    expect(after.pages.map((p) => p.path)).toEqual(['main.md', page]);
    expect(after.suggestions).toMatchObject([{ nodeId: null, nodeTitle: null }]);
    expect((await call('POST', `${BASE}/suggestions/${after.suggestions[0].id}/accept`, {})).status).toBe(200);
  });
});
