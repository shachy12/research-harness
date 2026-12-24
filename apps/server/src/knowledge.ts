import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { type KnowledgeBase, type KnowledgePage, type KnowledgePageContent, type Project, type Suggestion, KNOWLEDGE_DIR, MAIN_PAGE, MAX_PAGE_CHARS, folderOfPath, joinPath, nameOfPath, rewriteLinks } from '@harness/shared';
import type { Repository } from './db/repository.ts';
import { KeyedQueue, commitArgs, git, runGit } from './git.ts';
import { HttpError, conflict, notFound } from './routes/errors.ts';
import { type Workspaces, safeFileName } from './workspace.ts';

/**
 * A project's knowledge base: Markdown pages in `<project folder>/.harness/knowledge/`, which every
 * node can read, in folders as the user likes. The main page (`main.md`) is always there.
 * The model only suggests changes; the pages change when the user accepts one, edits a page here,
 * or edits the files in another program.
 *
 * The folder is a git repository of its own, so every change can be looked up and undone. It is
 * outside the nodes' copies of the project: there is one knowledge base, not one per branch.
 */
export class Knowledge {
  private readonly repo: Repository;
  private readonly workspaces: Workspaces;
  /** Changes to one knowledge base run one at a time. */
  private readonly queue = new KeyedQueue();

  constructor(repo: Repository, workspaces: Workspaces) {
    this.repo = repo;
    this.workspaces = workspaces;
  }

  folderOf(project: Project): string {
    return path.join(this.workspaces.managedOf(project), KNOWLEDGE_DIR);
  }

  /** The folder, created if needed (so it can be opened in an editor), with its main page. */
  prepareFolder(project: Project): string {
    this.workspaces.prepare(project);
    const folder = this.folderOf(project);
    mkdirSync(folder, { recursive: true });
    if (!existsSync(path.join(folder, MAIN_PAGE))) writeText(folder, MAIN_PAGE, withTitle(project.name, ''));
    return folder;
  }

  /** Every page. A knowledge base without its main page gets one here, so there always is one. */
  pages(project: Project): KnowledgePage[] {
    const folder = this.folderOf(project);
    if (!existsSync(path.join(folder, MAIN_PAGE))) this.prepareFolder(project);
    return pagePaths(folder).map((p) => ({ path: p, title: titleOf(p, readText(folder, p)) }));
  }

  /** Every folder, also empty ones. */
  folders(project: Project): string[] {
    return folderPaths(this.folderOf(project));
  }

  /**
   * The page `ref` names: its path (with or without `.md`), or its title if only one page has it.
   * Only pages found in the folder count, so no path can lead out of it.
   */
  find(project: Project, ref: string): KnowledgePage | null {
    const pages = this.pages(project);
    const wanted = ref.trim().replaceAll('\\', '/').replace(/^\.?\//, '');
    const byPath = pages.find((p) => p.path === wanted) ?? pages.find((p) => p.path === `${wanted}.md`);
    if (byPath) return byPath;
    const byTitle = pages.filter((p) => p.title.toLowerCase() === ref.trim().toLowerCase());
    return byTitle.length === 1 ? byTitle[0] : null;
  }

  read(project: Project, page: KnowledgePage): KnowledgePageContent {
    return { ...page, content: readText(this.folderOf(project), page.path) };
  }

  /** `read` for a node's model, remembering which version it saw. */
  readFor(project: Project, nodeId: string, page: KnowledgePage): KnowledgePageContent {
    const content = this.read(project, page);
    this.repo.setPageRead(nodeId, page.path, versionOf(content.content));
    return content;
  }

  /** The pages the node's model saw (itself, or what it was forked or merged from) that are different now. */
  changedSinceRead(project: Project, nodeId: string): ChangedPage[] {
    const reads = this.repo.pageReads(nodeId);
    if (reads.length === 0) return [];
    const folder = this.folderOf(project);
    const existing = new Set(pagePaths(folder));
    return reads
      .map(({ page, version, toldVersion }) => {
        const current = existing.has(page) ? versionOf(readText(folder, page)) : DELETED;
        return { page, version: current, deleted: current === DELETED, told: current === toldVersion, changed: current !== version };
      })
      .filter((p) => p.changed)
      .map(({ page, version, deleted, told }) => ({ page, version, deleted, told }));
  }

  overview(project: Project): KnowledgeBase {
    const folder = this.folderOf(project);
    const pages = this.pages(project);
    const texts = new Map<string, string>();
    const textOf = (p: string) => {
      if (!texts.has(p)) texts.set(p, pages.some((x) => x.path === p) ? readText(folder, p) : '');
      return texts.get(p)!;
    };
    const suggestions = this.repo.pendingSuggestions(project.id).map((s) => ({
      ...s,
      nodeTitle: s.nodeId ? (this.repo.getNode(s.nodeId, { includeDeleted: true })?.title ?? null) : null,
      outdated: s.kind === 'edit' ? occurrences(textOf(s.page!), s.oldText!) !== 1 : s.kind !== 'page' && this.problem(project, s) !== null,
    }));
    return { folder, pages, folders: this.folders(project), suggestions };
  }

  /**
   * Save the user's edit of a page, unless the page changed since they started (`base`). The editor
   * saves while they type, so edits of one page shortly after each other share a commit.
   */
  save(project: Project, ref: string, content: string, base: string): Promise<KnowledgePageContent> {
    return this.change(project, () => {
      const page = this.require(project, ref);
      const folder = this.folderOf(project);
      if (readText(folder, page.path) !== toLf(base)) {
        throw conflict('This page was changed somewhere else meanwhile.');
      }
      writeText(folder, page.path, content);
      return { message: `Edit ${page.path}`, value: this.read(project, this.require(project, page.path)), extend: true };
    });
  }

  create(project: Project, title: string, folder: string): Promise<KnowledgePageContent> {
    return this.change(project, () => {
      const page = this.addPage(project, title, folder, '');
      return { message: `Add ${page.path}`, value: page };
    });
  }

  /** Make a folder (and those it is in). Returns its path. */
  createFolder(project: Project, folder: string, name: string): Promise<string> {
    return this.change(project, () => {
      const made = this.folderPath(project, joinPath(folder, pathPart(name)));
      if (existsSync(path.join(this.folderOf(project), made))) throw conflict(`There is a folder "${made}" already.`);
      mkdirSync(path.join(this.folderOf(project), made), { recursive: true });
      return { message: `Add ${made}/`, value: made }; // git doesn't keep empty folders: nothing to commit yet
    });
  }

  /** Delete an empty folder (empty folders in it go along). */
  removeFolder(project: Project, ref: string): Promise<void> {
    return this.change(project, () => {
      const item = this.item(project, `${ref}/`);
      if (!item) throw notFound('Folder');
      const full = path.join(this.folderOf(project), item.path);
      if (readdirSync(full, { recursive: true, withFileTypes: true }).some((e) => !e.isDirectory())) {
        throw conflict('This folder is not empty. Move or delete what is in it first.');
      }
      rmSync(full, { recursive: true });
      return { message: `Delete ${item.path}/`, value: undefined };
    });
  }

  /**
   * Move and/or rename a page or folder, as the user asks for it: `folder` is where it goes, `name` a
   * page's title or a folder's name. Returns its new path.
   */
  place(project: Project, from: string, { folder, name }: { folder?: string; name?: string }): Promise<string> {
    return this.change(project, () => {
      const item = this.item(project, from);
      if (!item) throw notFound('Page');
      const newTitle = item.page && name !== undefined && name !== item.page.title ? name : null;
      const file = item.page ? (newTitle ? `${pageFileName(newTitle)}.md` : nameOfPath(item.path)) : name === undefined ? nameOfPath(item.path) : pathPart(name);
      // The main page's file keeps its name; only its title changes.
      const to = item.path === MAIN_PAGE && !folder ? MAIN_PAGE : joinPath(folder === undefined ? folderOfPath(item.path) : this.folderPath(project, folder), file);
      this.move(project, item, to, newTitle);
      return { message: to === item.path ? `Rename ${to}` : `Move ${item.path} to ${to}`, value: to };
    });
  }

  /**
   * The page or folder a path names: `attacks.md` and `attacks/` say which, `attacks` is the page if
   * there is one, else the folder.
   */
  item(project: Project, ref: string): Item | null {
    const page = /[\\/]\s*$/.test(ref) ? null : this.find(project, ref);
    if (page) return { path: page.path, page };
    const wanted = this.folderPath(project, ref);
    return wanted && this.folders(project).includes(wanted) ? { path: wanted, page: null } : null;
  }

  /**
   * Where `to` puts an item, as an agent writes it: a new path (a page's may leave out `.md`), or for
   * a page a folder, as `attacks/`.
   */
  destination(project: Project, item: Item, to: string): string {
    if (!item.page) return this.folderPath(project, to);
    const target = to.trim().replaceAll('\\', '/');
    const isFolder = target.endsWith('/') || (!/\.md$/i.test(target) && this.folders(project).includes(this.folderPath(project, target)));
    if (isFolder) return joinPath(this.folderPath(project, target), nameOfPath(item.path));
    const file = pathPart(nameOfPath(target).replace(/\.md$/i, ''));
    return file ? joinPath(this.folderPath(project, folderOfPath(target)), `${file}.md`) : '';
  }

  /** Why `item` can't move to `to` (a path from `destination`), or null. */
  moveProblem(project: Project, item: Item, to: string): string | null {
    if (!to) return 'That is not a name for a page or folder.';
    if (to === item.path) return null;
    if (item.path === MAIN_PAGE) return 'The main page stays where it is.';
    if (!item.page && to.startsWith(`${item.path}/`)) return 'A folder cannot go into itself.';
    // On Windows and macOS a name in other case is the same file: that is a rename, not a conflict.
    const taken = existsSync(path.join(this.folderOf(project), to)) && to.toLowerCase() !== item.path.toLowerCase();
    return taken ? `There is a "${to}" already.` : null;
  }

  /** Why a suggested move or folder no longer fits, or null. */
  private problem(project: Project, s: Suggestion): string | null {
    if (s.kind === 'folder') return this.folders(project).includes(s.page!) ? 'This folder exists already.' : null;
    const item = this.item(project, s.page!);
    if (!item) return `There is no "${s.page}" any more.`;
    return this.moveProblem(project, item, s.newText);
  }

  /** Move the files, and keep every link, suggestion and note of who read what pointing at the right place. */
  private move(project: Project, item: Item, to: string, title: string | null): void {
    const problem = this.moveProblem(project, item, to);
    if (problem) throw conflict(problem);
    const folder = this.folderOf(project);
    const from = item.path;
    const moved = (p: string) => (p === from ? to : !item.page && p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
    const paths = pagePaths(folder);
    if (to !== from) {
      mkdirSync(path.dirname(path.join(folder, to)), { recursive: true });
      try {
        renameSync(path.join(folder, from), path.join(folder, to));
      } catch (err) {
        throw conflict(`Could not move "${from}": ${err instanceof Error ? err.message : String(err)}. Is it open in another program?`);
      }
    }
    const pages = paths.map((p) => {
      const now = moved(p);
      const text = readText(folder, now);
      let next = rewriteLinks(text, p, now, moved);
      if (p === from && title !== null) next = replaceTitle(next, title);
      if (next !== text) writeText(folder, now, next, false);
      return { from: p, to: now, before: versionOf(text), after: versionOf(next) };
    });
    this.repo.pagesMoved(project.id, (s) => {
      const page = s.page && moved(s.page);
      if (s.kind === 'move') return { page, oldText: null, newText: moved(s.newText) };
      if (s.kind === 'folder') return { page, oldText: null, newText: '' };
      // A new page's links are relative to where it will be.
      const at = (p: string | null) => (s.kind === 'page' ? joinPath(p ?? '', 'new.md') : p!);
      const fix = (text: string) => rewriteLinks(text, at(s.page), at(page), moved);
      return { page, oldText: s.oldText && fix(s.oldText), newText: fix(s.newText) };
    }, pages);
  }

  /** A folder's path as it is written on disk, made safe where it doesn't exist ('' = top level). */
  folderPath(project: Project, ref: string): string {
    let folder = '';
    for (const part of ref.replaceAll('\\', '/').split('/').map(pathPart).filter(Boolean)) {
      const full = path.join(this.folderOf(project), folder);
      const existing = existsSync(full) ? readdirSync(full).find((n) => n.toLowerCase() === part.toLowerCase()) : undefined;
      folder = joinPath(folder, existing ?? part);
    }
    return folder;
  }

  /** The path a new page with this title gets. */
  newPagePath(project: Project, title: string, folder: string): string {
    const stem = joinPath(this.folderPath(project, folder), pageFileName(title));
    let file = `${stem}.md`;
    for (let i = 2; existsSync(path.join(this.folderOf(project), file)); i++) file = `${stem}-${i}.md`;
    return file;
  }

  /** Delete a page (its text stays in the folder's git history). */
  remove(project: Project, ref: string): Promise<void> {
    return this.change(project, () => {
      const page = this.require(project, ref);
      if (page.path === MAIN_PAGE) throw conflict('The main page stays.');
      rmSync(path.join(this.folderOf(project), page.path));
      return { message: `Delete ${page.path}`, value: undefined };
    });
  }

  /**
   * Put a suggestion into the pages, with the user's own wording if they changed it (`newText`).
   * Returns the page it is in now (null: it was about a folder).
   */
  accept(project: Project, id: string, { newText, oldText }: { newText?: string; oldText?: string } = {}): Promise<KnowledgePageContent | null> {
    return this.change(project, () => {
      const s = this.requirePending(project, id);
      if (s.kind === 'move' || s.kind === 'folder') return this.acceptPlace(project, s);
      const text = toLf(newText ?? s.newText);
      const reworded = newText !== undefined && text !== s.newText;
      let page: KnowledgePageContent;
      if (s.kind === 'page') {
        page = this.addPage(project, s.title!, s.page ?? '', text);
        // Its author knows the page, except what the user reworded (then no version matches).
        if (s.nodeId) this.repo.setPageRead(s.nodeId, page.path, reworded ? '' : versionOf(page.content));
      } else {
        const target = this.find(project, s.page!);
        const folder = this.folderOf(project);
        const current = target ? readText(folder, target.path) : '';
        const old = newText !== undefined && oldText ? toLf(oldText) : s.oldText!;
        if (!target || !old.includes(s.oldText!) || occurrences(current, s.oldText!) !== 1 || !current.includes(old)) {
          throw conflict('The page changed since this was suggested, so it no longer fits. Dismiss it, or edit the page yourself.');
        }
        const at = current.indexOf(old);
        writeText(folder, target.path, current.slice(0, at) + text + current.slice(at + old.length));
        page = this.read(project, this.require(project, target.path));
        // The model that suggested exactly this knows the page now, if it knew it before.
        const seen = s.nodeId ? this.repo.pageReads(s.nodeId).find((r) => r.page === target.path) : undefined;
        if (!reworded && seen?.version === versionOf(current)) this.repo.setPageRead(s.nodeId!, target.path, versionOf(page.content));
      }
      this.repo.decideSuggestion(id, 'accepted', `accepted${reworded ? ' with changes by the user' : ''}: ${describe(s)}${s.kind === 'page' ? `, now the page ${page.path}` : ''}`);
      return { message: `${s.kind === 'page' ? 'Add' : 'Edit'} ${page.path}\n\n${this.origin(s)}`, value: page };
    });
  }

  private acceptPlace(project: Project, s: Suggestion): { message: string; value: KnowledgePageContent | null } {
    const problem = this.problem(project, s);
    if (problem) throw conflict(problem);
    this.repo.decideSuggestion(s.id, 'accepted', `accepted: ${describe(s)}`); // first, so the move doesn't rename it too
    if (s.kind === 'folder') {
      mkdirSync(path.join(this.folderOf(project), s.page!), { recursive: true });
      return { message: `Add ${s.page}/`, value: null };
    }
    const item = this.item(project, s.page!)!;
    try {
      this.move(project, item, s.newText, s.title);
    } catch (err) {
      this.repo.undecideSuggestion(s.id);
      throw err;
    }
    return {
      message: `Move ${item.path} to ${s.newText}\n\n${this.origin(s)}`,
      value: item.page && this.read(project, this.require(project, s.newText)),
    };
  }

  /** Why, and from which conversation, for the commit message. */
  private origin(s: Suggestion): string {
    const node = s.nodeId ? this.repo.getNode(s.nodeId, { includeDeleted: true }) : null;
    return `${s.reason}${node ? `\n\nSuggested by "${node.title}" (node ${node.id})` : ''}`;
  }

  reject(project: Project, id: string): Promise<void> {
    return this.queue.run(this.folderOf(project), async () => {
      const s = this.requirePending(project, id);
      this.repo.decideSuggestion(id, 'rejected', `rejected: ${describe(s)}`);
    });
  }

  private require(project: Project, ref: string): KnowledgePage {
    const page = this.find(project, ref);
    if (!page) throw notFound('Page');
    return page;
  }

  private requirePending(project: Project, id: string): Suggestion {
    const s = this.repo.getSuggestion(id);
    if (!s || s.projectId !== project.id) throw notFound('Suggestion');
    if (s.status !== 'pending') throw conflict('This suggestion was already decided.');
    return s;
  }

  private addPage(project: Project, title: string, inFolder: string, body: string): KnowledgePageContent {
    const folder = this.folderOf(project);
    const file = this.newPagePath(project, title, inFolder);
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeText(folder, file, withTitle(title, body));
    return this.read(project, this.require(project, file));
  }

  /**
   * Run one change and commit it. Edits made outside the app since the last commit are committed
   * on their own first, so the history tells them apart. The files are what counts: a commit that
   * fails (e.g. no git) is only logged.
   */
  private change<T>(project: Project, apply: () => { message: string; value: T; extend?: boolean }): Promise<T> {
    const folder = this.folderOf(project);
    return this.queue.run(folder, async () => {
      this.prepareFolder(project);
      await commitAll(folder, existsSync(path.join(folder, '.git')) ? 'Edits made outside Harness' : 'Start the knowledge base');
      const { message, value, extend } = apply();
      await commitAll(folder, message, extend);
      return value;
    });
  }
}

/** A page, or (`page` null) a folder. */
export interface Item {
  path: string;
  page: KnowledgePage | null;
}

/** A page a node's model saw that is different now. `told`: it was told about this version already. */
export interface ChangedPage {
  page: string;
  version: string;
  deleted: boolean;
  told: boolean;
}

/** The "version" of a page that is gone. */
const DELETED = 'deleted';

const versionOf = (text: string) => createHash('sha256').update(text).digest('hex');

/** How long after its first save an edit still goes into the same commit. */
const SAME_EDIT_S = 10 * 60;

/** Is the last commit this same edit, started a short while ago? (Its author date stays when it is amended.) */
async function continuesLastCommit(folder: string, message: string): Promise<boolean> {
  const last = await runGit(folder, ['log', '-1', '--format=%at%n%B']);
  if (last.code !== 0) return false; // no commit yet
  const [date, ...body] = last.stdout.split('\n');
  return body.join('\n').trim() === message && Date.now() / 1000 - Number(date) < SAME_EDIT_S;
}

/**
 * Commit everything in the folder, if anything changed (making it a repository first if needed).
 * `extend`: add it to the last commit if that is the same edit going on.
 */
async function commitAll(folder: string, message: string, extend = false): Promise<void> {
  try {
    if (!existsSync(path.join(folder, '.git'))) {
      await git(folder, ['init', '-q']);
      await git(folder, ['config', 'core.autocrlf', 'false']);
    }
    await git(folder, ['add', '-A']);
    if (!(await git(folder, ['status', '--porcelain'])).trim()) return;
    // An edit typed and taken back again leaves an empty commit, which git refuses unless told.
    const amend = extend && (await continuesLastCommit(folder, message)) ? ['--amend', '--allow-empty'] : [];
    await git(folder, [...(await commitArgs(folder)), 'commit', '-q', '--no-verify', ...amend, '-F', '-'], message);
  } catch (err) {
    console.error(`[knowledge] committing in ${folder} failed:`, err);
  }
}

/** Every page in the folder, in name order. Links and hidden folders (`.git`, `.obsidian`) are left out. */
function pagePaths(folder: string, dir = ''): string[] {
  const full = path.join(folder, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => {
      if (e.isDirectory()) return pagePaths(folder, `${dir}${e.name}/`);
      return e.isFile() && e.name.endsWith('.md') ? [`${dir}${e.name}`] : [];
    });
}

/** Every folder, each followed by those in it. Hidden ones are left out. */
function folderPaths(root: string, dir = ''): string[] {
  const full = path.join(root, dir);
  if (!existsSync(full)) return [];
  return readdirSync(full, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => [joinPath(dir, e.name), ...folderPaths(root, joinPath(dir, e.name))]);
}

/** One folder or file name (without `.md`), made safe and free of what a link would need escaping for. */
function pathPart(name: string): string {
  const safe = name.trim().normalize('NFKC').replace(/[^\p{L}\p{N}_.]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60).replace(/[-.]+$/, '');
  return safe && notReserved(safeFileName(safe));
}

/** Windows reserves some names. */
const notReserved = (name: string) => (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name) ? `${name}-page` : name);

/** A page's text with another title (its first heading). */
function replaceTitle(text: string, title: string): string {
  const heading = /^#[ \t]+.+$/m;
  return heading.test(text) ? text.replace(heading, () => `# ${title}`) : `# ${title}\n\n${text}`;
}

const toLf = (text: string) => text.replaceAll('\r\n', '\n');

/** A page's text with plain line endings: editors on Windows may save others, and suggestions must match. */
const readText = (folder: string, page: string) => toLf(readFileSync(path.join(folder, page), 'utf8'));

/** Write a page, keeping the line endings the file had. */
function writeText(folder: string, page: string, text: string, limited = true): void {
  if (limited && text.length > MAX_PAGE_CHARS) throw new HttpError(400, 'This page would be too long. Split it into sub-pages.');
  const file = path.join(folder, page);
  const crlf = existsSync(file) && readFileSync(file, 'utf8').includes('\r\n');
  const lf = toLf(text);
  writeFileSync(file, crlf ? lf.replaceAll('\n', '\r\n') : lf);
}

function titleOf(page: string, text: string): string {
  const heading = /^#[ \t]+(.+?)[ \t#]*$/m.exec(text)?.[1].trim();
  return heading || page.split('/').at(-1)!.slice(0, -'.md'.length);
}

/** The page's text under its title; a title the body already starts with isn't repeated. */
function withTitle(title: string, body: string): string {
  const text = toLf(body).trim();
  if (/^#[ \t]/.test(text)) return `${text}\n`;
  return `# ${title}\n${text ? `\n${text}\n` : ''}`;
}

/** A page's file name from its title: `Known attacks (2024)` → `known-attacks-2024`. */
function pageFileName(title: string): string {
  const slug = title.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return notReserved(safeFileName(slug || 'page'));
}

/** How often `part` is in `text` (counting stops at 2: only "exactly once" matters). */
export function occurrences(text: string, part: string): number {
  if (!part) return 0;
  const first = text.indexOf(part);
  if (first === -1) return 0;
  return text.indexOf(part, first + 1) === -1 ? 1 : 2;
}

/** A suggestion in a few words, for the note telling the model what the user decided. */
export function describe(s: Suggestion): string {
  if (s.kind === 'page') return `new page "${s.title}"`;
  if (s.kind === 'folder') return `new folder ${s.page}/`;
  if (s.kind === 'move') return `move of ${s.page} to ${s.newText}${s.title ? `, titled "${s.title}"` : ''}`;
  const start = s.newText.trim().replace(/\s+/g, ' ');
  return `edit of ${s.page} (${start ? `"${start.length > 80 ? `${start.slice(0, 80)}…` : start}"` : 'removing text'})`;
}
