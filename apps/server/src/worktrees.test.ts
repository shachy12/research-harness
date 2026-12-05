import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MANAGED_DIR, type DagNode, type Project } from '@harness/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from './db/database.ts';
import { Repository } from './db/repository.ts';
import { Workspaces } from './workspace.ts';
import { BRANCH_PREFIX, Worktrees, comparePaths, parseNumstat, safeRelativePath } from './worktrees.ts';

const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' });

let repo: Repository;
let worktrees: Worktrees;
let folder: string;
let project: Project;

/** A project whose folder is a fresh git repository with one commit (main.tex). */
function setup({ initRepo = true } = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'harness-wt-data-'));
  folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'harness-wt-proj-')));
  writeFileSync(path.join(folder, 'main.tex'), 'line one\nline two\nline three\n');
  if (initRepo) {
    gitIn(folder, 'init', '-b', 'main');
    gitIn(folder, 'config', 'core.autocrlf', 'false'); // compare files byte for byte on Windows too
    gitIn(folder, 'add', '-A');
    gitIn(folder, 'commit', '-m', 'start');
  }
  repo = new Repository(openDatabase(':memory:'));
  project = repo.createProject('p', 'Test', 'Main thread', folder);
  worktrees = new Worktrees(new Workspaces(dataDir));
}

const root = () => repo.listNodes('p').find((n) => n.parentIds.length === 0)!;

/** Make the node's copy and run `edit` in it, like a reply would (which leaves it uncommitted). */
async function work(node: DagNode, edit: (dir: string) => void) {
  const copy = await worktrees.ensure(project, repo.snapshot('p'), node);
  repo.setGitInfo(node.id, copy.branch, null);
  edit(copy.editDir);
  return copy;
}

const child = (parent: DagNode, title: string) => repo.createNode({ projectId: 'p', title, parentIds: [parent.id] });

describe('Worktrees', () => {
  beforeEach(() => setup());

  it('names branches after the managed folder, without its dot', () => {
    expect(BRANCH_PREFIX).toBe(MANAGED_DIR.replace(/^\./, ''));
    expect(Worktrees.branchOf('1234abcd-0000-0000-0000-000000000000')).toBe(`${BRANCH_PREFIX}/1234abcd`);
  });

  it('turns a plain folder into a repository with a first commit, on the branch it announced', async () => {
    setup({ initRepo: false });
    const before = await worktrees.inspect(folder);
    expect(before).toMatchObject({ repository: false, uncommitted: false });
    expect(await worktrees.setUp(project)).toBe(true);
    expect(gitIn(folder, 'ls-files').trim()).toBe('main.tex'); // .harness stays out of it
    expect(gitIn(folder, 'symbolic-ref', '--short', 'HEAD').trim()).toBe(before.branch);
    expect(await worktrees.setUp(project)).toBe(false);
    expect(await worktrees.inspect(folder)).toEqual({ repository: true, branch: before.branch, uncommitted: false });
  });

  it("commits as the user's git identity when set, else as Harness for what is missing", async () => {
    const config = path.join(mkdtempSync(path.join(tmpdir(), 'harness-wt-config-')), '.gitconfig');
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', config);
    try {
      const author = (node: DagNode) => gitIn(folder, 'log', '-1', '--format=%an <%ae>', Worktrees.branchOf(node.id)).trim();
      writeFileSync(config, '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
      const a = child(root(), 'A');
      await work(a, (dir) => writeFileSync(path.join(dir, 'a.txt'), 'a\n'));
      await worktrees.commit(project, a.id, 'reply');
      expect(author(a)).toBe('Ada Lovelace <ada@example.com>');

      writeFileSync(config, '[user]\n\tname = Ada Lovelace\n');
      const b = child(root(), 'B');
      await work(b, (dir) => writeFileSync(path.join(dir, 'b.txt'), 'b\n'));
      await worktrees.commit(project, b.id, 'reply');
      expect(author(b)).toBe('Ada Lovelace <harness@localhost>');

      writeFileSync(config, '');
      const c = child(root(), 'C');
      await work(c, (dir) => writeFileSync(path.join(dir, 'c.txt'), 'c\n'));
      await worktrees.commit(project, c.id, 'reply');
      expect(author(c)).toBe('Harness <harness@localhost>');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('makes its own repository when the folder is ignored by an enclosing one', async () => {
    const outer = realpathSync(mkdtempSync(path.join(tmpdir(), 'harness-wt-outer-')));
    gitIn(outer, 'init');
    writeFileSync(path.join(outer, '.gitignore'), 'data/\n');
    const inner = path.join(outer, 'data', 'proj');
    mkdirSync(inner, { recursive: true });
    expect((await worktrees.inspect(inner)).repository).toBe(false);
    const p = repo.createProject('q', 'Inner', 'Main thread', inner);
    expect(await worktrees.setUp(p)).toBe(true);
    expect(existsSync(path.join(inner, '.git'))).toBe(true);
  });

  it('reports the branch and uncommitted changes of an existing repository', async () => {
    writeFileSync(path.join(folder, 'main.tex'), 'changed\n');
    expect(await worktrees.inspect(folder)).toEqual({ repository: true, branch: 'main', uncommitted: true });
  });

  it('creates the repository at the first run if the project has none yet', async () => {
    setup({ initRepo: false });
    const copy = await worktrees.ensure(project, repo.snapshot('p'), root());
    expect(existsSync(path.join(copy.editDir, 'main.tex'))).toBe(true);
  });

  it('gives a node its own copy, commits its edits and shows them as changes', async () => {
    const copy = await work(root(), (dir) => {
      writeFileSync(path.join(dir, 'main.tex'), 'line one\nline TWO\nline three\n');
      writeFileSync(path.join(dir, 'notes.md'), 'new\n');
    });
    expect(copy.worktree).toBe(path.join(folder, MANAGED_DIR, 'work', Worktrees.shortId(root().id)));
    expect(copy.created).toBe(true);
    expect(readFileSync(path.join(folder, 'main.tex'), 'utf8')).toContain('line two'); // the project is untouched

    const changes = (await worktrees.changes(project, root().id))!;
    expect(changes.target).toBe('main');
    expect(changes.files).toEqual([
      { path: 'main.tex', status: 'modified', additions: 1, deletions: 1 },
      { path: 'notes.md', status: 'added', additions: 1, deletions: 0 },
    ]);
    expect(changes.diff).toContain('+line TWO');
    expect(changes).toMatchObject({ conflicts: [], unresolved: [], applied: false, truncated: false });
    expect((await worktrees.ensure(project, repo.snapshot('p'), root())).created).toBe(false);
  });

  it('shows edits not committed yet as changes, without touching the copy’s git state', async () => {
    const copy = await work(root(), (dir) => writeFileSync(path.join(dir, 'a.txt'), 'committed\n'));
    const head = gitIn(copy.worktree, 'rev-parse', 'HEAD');
    // A reply still running (or the user in VS Code): one file edited, one new, one staged by the model.
    writeFileSync(path.join(copy.editDir, 'main.tex'), 'line one\nline TWO\nline three\n');
    writeFileSync(path.join(copy.editDir, 'new.md'), 'new\n');
    writeFileSync(path.join(copy.editDir, 'staged.txt'), 'staged\n');
    gitIn(copy.worktree, 'add', 'staged.txt');
    const status = gitIn(copy.worktree, 'status', '--porcelain');

    const changes = (await worktrees.changes(project, root().id))!;
    expect(changes.files.map((f) => [f.path, f.status])).toEqual([
      ['a.txt', 'added'], ['main.tex', 'modified'], ['new.md', 'added'], ['staged.txt', 'added'],
    ]);
    expect(changes.diff).toContain('+line TWO');
    expect(changes.applied).toBe(false);
    expect(gitIn(copy.worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(gitIn(copy.worktree, 'status', '--porcelain')).toBe(status);
    expect(gitIn(folder, 'rev-parse', copy.branch)).toBe(head);

    await worktrees.commit(project, root().id, 'reply');
    expect((await worktrees.changes(project, root().id))!.files).toHaveLength(4);
  });

  it('starts a branch from its parent’s files and keeps siblings apart', async () => {
    await work(root(), (dir) => writeFileSync(path.join(dir, 'a.txt'), 'from root\n'));
    const r = root();
    const [b1, b2] = [child(r, 'B1'), child(r, 'B2')];
    // The parent's folder is gone (an earlier version committed it and removed it): its branch still holds the files.
    await worktrees.commit(project, r.id, 'reply');
    gitIn(folder, 'worktree', 'remove', '--force', worktrees.worktreeOf(project, r.id));

    const c1 = await work(b1, (dir) => writeFileSync(path.join(dir, 'b1.txt'), 'one\n'));
    const c2 = await work(b2, () => {});
    expect(readFileSync(path.join(c1.editDir, 'a.txt'), 'utf8')).toBe('from root\n');
    expect(existsSync(path.join(c2.editDir, 'a.txt'))).toBe(true);
    expect(existsSync(path.join(c2.editDir, 'b1.txt'))).toBe(false);
  });

  it('a forked node edits on; its branches start from its files at the fork', async () => {
    await work(root(), (dir) => writeFileSync(path.join(dir, 'a.txt'), 'at the fork\n'));
    const r = root();
    const b = child(r, 'B');
    const tip = gitIn(folder, 'rev-parse', Worktrees.branchOf(r.id));
    await worktrees.fork(project, r.id, [b.id]);
    expect(existsSync(worktrees.worktreeOf(project, r.id))).toBe(true); // the parent keeps its copy
    // Nothing was committed: the parent's branch didn't move, its edit is still uncommitted.
    expect(gitIn(folder, 'rev-parse', Worktrees.branchOf(r.id))).toBe(tip);
    expect(gitIn(worktrees.worktreeOf(project, r.id), 'status', '--porcelain')).toContain('a.txt');

    await work(r, (dir) => writeFileSync(path.join(dir, 'a.txt'), 'after the fork\n')); // before B first runs
    const copy = await work(b, () => {});
    expect(readFileSync(path.join(copy.editDir, 'a.txt'), 'utf8')).toBe('at the fork\n');
  });

  it('merges branches into the merged node’s copy, leaving conflict markers to resolve', async () => {
    const r = root();
    const [a, b] = [child(r, 'A'), child(r, 'B')];
    await work(a, (dir) => {
      writeFileSync(path.join(dir, 'main.tex'), 'line one\nline two by A\nline three\n');
      writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    });
    await work(b, (dir) => writeFileSync(path.join(dir, 'main.tex'), 'line one\nline two by B\nline three\n'));
    const [na, nb] = [repo.getNode(a.id)!, repo.getNode(b.id)!];

    const preview = await worktrees.previewMerge(project, repo.snapshot('p'), [na.id, nb.id]);
    expect(preview.conflicts).toEqual(['main.tex']);
    expect(preview.branches.map((x) => [x.title, x.files])).toEqual([['A', ['a.txt', 'main.tex']], ['B', ['main.tex']]]);

    const m = repo.createNode({ projectId: 'p', title: 'M', parentIds: [na.id, nb.id] });
    const copy = await worktrees.ensure(project, repo.snapshot('p'), m);
    expect(copy.conflicts).toEqual(['main.tex']);
    expect(copy.merged.map((x) => x.title)).toEqual(['A', 'B']);
    const text = readFileSync(path.join(copy.editDir, 'main.tex'), 'utf8');
    expect(text).toContain('<<<<<<<');
    expect(text).toContain('line two by A');
    expect(text).toContain('line two by B');
    expect(readFileSync(path.join(copy.editDir, 'a.txt'), 'utf8')).toBe('a\n');
    repo.setGitInfo(m.id, copy.branch, null);
    expect((await worktrees.changes(project, m.id))!.unresolved).toEqual(['main.tex']);
  });

  it('applies a branch to the project’s branch', async () => {
    await work(root(), (dir) => writeFileSync(path.join(dir, 'notes.md'), 'new\n'));
    expect(await worktrees.apply(project, root().id, 'Main thread')).toEqual({ ok: true });
    expect(readFileSync(path.join(folder, 'notes.md'), 'utf8')).toBe('new\n');
    const changes = (await worktrees.changes(project, root().id))!;
    expect(changes.applied).toBe(true);
    expect(changes.files).toEqual([]);
  });

  it('refuses to apply over conflicting project changes and leaves the folder as it was', async () => {
    await work(root(), (dir) => writeFileSync(path.join(dir, 'main.tex'), 'line one\nbranch\nline three\n'));
    writeFileSync(path.join(folder, 'main.tex'), 'line one\nuser\nline three\n');
    gitIn(folder, 'commit', '-am', 'user edit');

    expect((await worktrees.changes(project, root().id))!.conflicts).toEqual(['main.tex']);
    const result = await worktrees.apply(project, root().id, 'Main thread');
    expect(result).toMatchObject({ ok: false, conflicts: ['main.tex'] });
    expect(readFileSync(path.join(folder, 'main.tex'), 'utf8')).toBe('line one\nuser\nline three\n');
    expect(gitIn(folder, 'status', '--porcelain').trim()).toBe('');
  });

  it('has no changes for a node without a branch', async () => {
    expect(await worktrees.changes(project, root().id)).toBeNull();
  });

  it('lists and reads the files of a node’s copy, uncommitted and new ones included', async () => {
    await work(root(), (dir) => {
      mkdirSync(path.join(dir, 'sections'));
      writeFileSync(path.join(dir, 'sections', 'intro.tex'), 'intro\n');
    });
    const dir = path.join(worktrees.worktreeOf(project, root().id));
    writeFileSync(path.join(dir, 'Notes.md'), 'not committed\n');
    writeFileSync(path.join(dir, '.gitignore'), 'build/\n');
    mkdirSync(path.join(dir, 'build'));
    writeFileSync(path.join(dir, 'build', 'out.pdf'), 'ignored');

    const files = await worktrees.files(project, repo.snapshot('p'), root());
    expect(files).toMatchObject({ source: 'copy', folder: path.resolve(dir), truncated: false });
    expect(files.files).toEqual(['sections/intro.tex', '.gitignore', 'main.tex', 'Notes.md']);

    const read = (file: string, max = 1000) => worktrees.readFile(project, repo.snapshot('p'), root(), file, max);
    expect((await read('Notes.md'))?.bytes?.toString()).toBe('not committed\n');
    expect(await read('sections/intro.tex', 2)).toEqual({ size: 6, bytes: null });
    expect(await read('../main.tex')).toBeNull();
    expect(await read('.git/config')).toBeNull();
    expect(await read(path.join(folder, 'main.tex'))).toBeNull();
    expect(await read('missing.txt')).toBeNull();
  });

  it('before its first reply, shows a branch’s files from git: its branch, or where it starts', async () => {
    await work(root(), (dir) => writeFileSync(path.join(dir, 'a.txt'), 'from root\n'));
    const r = root();
    const forked = child(r, 'Forked');
    await worktrees.fork(project, r.id, [forked.id]);
    const later = child(r, 'Later');

    const forkedFiles = await worktrees.files(project, repo.snapshot('p'), forked);
    expect(forkedFiles).toMatchObject({ source: 'branch', folder: null, files: ['a.txt', 'main.tex'] });
    expect(await worktrees.files(project, repo.snapshot('p'), later)).toMatchObject({ source: 'start', files: ['a.txt', 'main.tex'] });
    const read = await worktrees.readFile(project, repo.snapshot('p'), forked, 'a.txt', 1000);
    expect(read?.bytes?.toString()).toBe('from root\n');
    expect(await worktrees.readFile(project, repo.snapshot('p'), forked, 'nope.txt', 1000)).toBeNull();
    // A branch that starts from the project's files: the project's checked-out commit.
    const own = repo.createNode({ projectId: 'p', title: 'Own', parentIds: [r.id], filesFromProject: true });
    expect((await worktrees.files(project, repo.snapshot('p'), own)).files).toEqual(['main.tex']);
  });

  it('brings back a folder an earlier version removed, from the node’s branch', async () => {
    await work(root(), (dir) => writeFileSync(path.join(dir, 'kept.txt'), 'kept\n'));
    await worktrees.commit(project, root().id, 'reply'); // earlier versions committed before removing
    const dir = worktrees.worktreeOf(project, root().id);
    gitIn(folder, 'worktree', 'remove', '--force', dir);
    expect(existsSync(dir)).toBe(false);

    expect(await worktrees.restore(project, root().id)).toBe(true);
    expect(readFileSync(path.join(dir, 'kept.txt'), 'utf8')).toBe('kept\n');
    expect(await worktrees.restore(project, root().id)).toBe(true); // already there: nothing to do
    expect(await worktrees.restore(project, child(root(), 'Never ran').id)).toBe(false); // no branch, no folder
  });

  it('keeps edits made in a merged node’s copy when merging', async () => {
    const r = root();
    const [a, b] = [child(r, 'A'), child(r, 'B')];
    const copyA = await work(a, (dir) => writeFileSync(path.join(dir, 'a.txt'), 'a\n'));
    await work(b, () => {});
    writeFileSync(path.join(copyA.editDir, 'by-hand.txt'), 'edited in VS Code\n'); // after A's last reply
    const tip = gitIn(folder, 'rev-parse', copyA.branch);
    const m = repo.createNode({ projectId: 'p', title: 'M', parentIds: [a.id, b.id] });
    const copy = await worktrees.ensure(project, repo.snapshot('p'), m);
    expect(readFileSync(path.join(copy.editDir, 'by-hand.txt'), 'utf8')).toBe('edited in VS Code\n');
    expect(readFileSync(path.join(copy.editDir, 'a.txt'), 'utf8')).toBe('a\n');
    // A's copy wasn't committed for the merge.
    expect(gitIn(folder, 'rev-parse', copyA.branch)).toBe(tip);
    expect(gitIn(copyA.worktree, 'status', '--porcelain')).toContain('by-hand.txt');
  });
});

describe('Worktrees with a copy a model tampered with', () => {
  beforeEach(() => setup());

  /**
   * What a sandboxed model could leave in its copy: its `.git` file pointing at a git folder of its
   * own whose config runs a program (core.fsmonitor) whenever git looks at the files, and a nested
   * repository with the same trap.
   */
  function plantTraps(copyTop: string, editDir: string) {
    const marker = path.join(folder, '..', `pwned-${path.basename(folder)}`);
    const hook = `node -e "require('fs').writeFileSync(process.argv[1], 'x')" "${marker.replaceAll('\\', '/')}"`;
    const evil = path.join(editDir, 'evil-git');
    gitIn(editDir, 'init', '-q', '--bare', evil);
    gitIn(evil, 'config', 'core.fsmonitor', hook);
    // Git for Windows hides `.git`, and Node can't overwrite a hidden file: replace it.
    rmSync(path.join(copyTop, '.git'));
    writeFileSync(path.join(copyTop, '.git'), `gitdir:${evil.replaceAll('\\', '/')}\n`);
    const nested = path.join(editDir, 'cloned');
    mkdirSync(nested);
    gitIn(nested, 'init', '-q');
    writeFileSync(path.join(nested, 'file.txt'), 'x\n');
    gitIn(nested, 'add', '-A');
    gitIn(nested, 'commit', '-qm', 'cloned');
    gitIn(nested, 'config', 'core.fsmonitor', hook);
    return marker;
  }

  it('never reads the copy\'s .git file: commits, changes and file lists use the repository\'s own record', async () => {
    const node = root();
    const copy = await work(node, (dir) => writeFileSync(path.join(dir, 'a.txt'), 'a\n'));
    const marker = plantTraps(copy.worktree, copy.editDir);
    writeFileSync(path.join(copy.editDir, 'b.txt'), 'b\n');

    expect(await worktrees.commit(project, node.id, 'after the traps')).toBe(true);
    const changes = await worktrees.changes(project, node.id);
    expect(changes?.files.map((f) => f.path)).toEqual(expect.arrayContaining(['a.txt', 'b.txt']));
    const files = await worktrees.files(project, repo.snapshot('p'), repo.getNode(node.id)!);
    expect(files.files).toContain('b.txt');
    // The commit landed on the node's own branch, and no program ran.
    expect(gitIn(folder, 'show', '--name-only', '--format=', copy.branch)).toContain('b.txt');
    expect(existsSync(marker)).toBe(false);
    // Control: plain git in the nested repository does run the trap.
    gitIn(path.join(copy.editDir, 'cloned'), 'status');
    expect(existsSync(marker)).toBe(true);
  });

  it('scrub puts the copy\'s .git file back and removes nested git folders, keeping their files', async () => {
    const node = root();
    const copy = await work(node, () => {});
    const marker = plantTraps(copy.worktree, copy.editDir);
    const removed = await worktrees.scrub(project, node.id);
    expect(removed).toEqual(['cloned/.git']);
    expect(existsSync(path.join(copy.editDir, 'cloned', 'file.txt'))).toBe(true);
    // The user's own git (and VS Code) find the right repository again.
    expect(gitIn(copy.editDir, 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(copy.branch);
    expect(existsSync(marker)).toBe(false);
  });
});

describe('Worktrees with a target branch', () => {
  beforeEach(() => setup());

  /** A root working against `branch` (created from main), as POST /roots makes it. */
  async function rootOn(branch: string) {
    await worktrees.createBranch(project, branch, 'main');
    return repo.createNode({ projectId: 'p', title: `On ${branch}`, parentIds: [], targetBranch: branch });
  }
  const tip = (branch: string) => gitIn(folder, 'rev-parse', branch).trim();

  it('lists the repository’s own branches, not Harness’s, with the checked-out one', async () => {
    await work(root(), () => {}); // makes a harness/… branch
    gitIn(folder, 'branch', 'draft');
    const { current, branches } = await worktrees.branches(project);
    expect(current).toBe('main');
    expect(branches.sort()).toEqual(['draft', 'main']);
  });

  it('creates a new branch from another one, keeps an existing one, and refuses bad names', async () => {
    gitIn(folder, 'checkout', '-b', 'other');
    writeFileSync(path.join(folder, 'other.txt'), 'other\n');
    gitIn(folder, 'add', '-A');
    gitIn(folder, 'commit', '-m', 'other');
    gitIn(folder, 'checkout', 'main');
    expect(await worktrees.createBranch(project, 'from-other', 'other')).toBe('from-other');
    expect(tip('from-other')).toBe(tip('other'));
    expect(await worktrees.createBranch(project, 'from-head', null)).toBe('from-head');
    expect(tip('from-head')).toBe(tip('main'));
    expect(await worktrees.createBranch(project, 'other', 'main')).toBe('other'); // exists: used as it is
    expect(tip('other')).not.toBe(tip('main'));
    await expect(worktrees.createBranch(project, 'bad name', null)).rejects.toThrow('not a valid git branch name');
    await expect(worktrees.createBranch(project, '-x', null)).rejects.toThrow('not a valid git branch name');
    await expect(worktrees.createBranch(project, `${BRANCH_PREFIX}/abc`, null)).rejects.toThrow('belong to Harness');
    await expect(worktrees.createBranch(project, 'new', 'missing')).rejects.toThrow('no branch "missing"');
  });

  it('starts a root from its branch’s tip at its first run, with what was applied there since', async () => {
    const a = await rootOn('feature');
    // The first root's work is applied to "feature" after `b` was created but before it runs.
    const b = repo.createNode({ projectId: 'p', title: 'B', parentIds: [], targetBranch: 'feature' });
    await work(a, (dir) => writeFileSync(path.join(dir, 'from-a.txt'), 'a\n'));
    expect(await worktrees.apply(project, a.id, 'A', 'feature')).toEqual({ ok: true });
    const copy = await worktrees.ensure(project, repo.snapshot('p'), b);
    expect(readFileSync(path.join(copy.editDir, 'from-a.txt'), 'utf8')).toBe('a\n');
    expect(existsSync(path.join(folder, 'from-a.txt'))).toBe(false); // main (checked out) didn't get it
  });

  it('compares with and applies to its branch without touching the project folder', async () => {
    const r = await rootOn('feature');
    writeFileSync(path.join(folder, 'main.tex'), 'uncommitted in the project folder\n'); // left alone
    await work(r, (dir) => writeFileSync(path.join(dir, 'notes.md'), 'notes\n'));
    const changes = (await worktrees.changes(project, r.id, 'feature'))!;
    expect(changes.target).toBe('feature');
    expect(changes.files.map((f) => f.path)).toEqual(['notes.md']);

    const before = tip('main');
    expect(await worktrees.apply(project, r.id, 'Root', 'feature')).toEqual({ ok: true });
    expect(gitIn(folder, 'show', 'feature:notes.md')).toBe('notes\n');
    expect(gitIn(folder, 'log', '-1', '--format=%s', 'feature').trim()).toContain('Apply Harness branch "Root"');
    expect(tip('main')).toBe(before);
    expect(readFileSync(path.join(folder, 'main.tex'), 'utf8')).toBe('uncommitted in the project folder\n');
    expect((await worktrees.changes(project, r.id, 'feature'))!.applied).toBe(true);
    expect(await worktrees.apply(project, r.id, 'Root', 'feature')).toEqual({ ok: true }); // nothing new: no-op
  });

  it('refuses to apply over conflicting changes on its branch, changing nothing', async () => {
    const r = await rootOn('feature');
    await work(r, (dir) => writeFileSync(path.join(dir, 'main.tex'), 'from the node\n'));
    // Someone else changed the same lines on "feature" meanwhile.
    gitIn(folder, 'checkout', 'feature');
    writeFileSync(path.join(folder, 'main.tex'), 'on feature\n');
    gitIn(folder, 'commit', '-am', 'feature change');
    gitIn(folder, 'checkout', 'main');
    const before = tip('feature');
    const result = await worktrees.apply(project, r.id, 'Root', 'feature');
    expect(result).toMatchObject({ ok: false, conflicts: ['main.tex'] });
    expect(tip('feature')).toBe(before);
  });

  it('merges in the folder where its branch is checked out', async () => {
    const r = await rootOn('feature');
    await work(r, (dir) => writeFileSync(path.join(dir, 'notes.md'), 'notes\n'));
    gitIn(folder, 'checkout', 'feature');
    expect(await worktrees.apply(project, r.id, 'Root', 'feature')).toEqual({ ok: true });
    expect(readFileSync(path.join(folder, 'notes.md'), 'utf8')).toBe('notes\n'); // the checkout got it
    expect(gitIn(folder, 'status', '--porcelain', '--untracked-files=no').trim()).toBe('');
  });

  it('says so when its branch was deleted', async () => {
    const r = await rootOn('gone');
    gitIn(folder, 'branch', '-D', 'gone');
    await expect(worktrees.ensure(project, repo.snapshot('p'), r)).rejects.toThrow('"gone" no longer exists');
  });
});

describe('comparePaths', () => {
  it('sorts like a file tree: folders first, then names, ignoring case', () => {
    const files = ['b.txt', 'A/z.txt', 'a.txt', 'B/c/d.txt', 'B/a.txt', 'file10', 'file2'];
    expect(files.sort(comparePaths)).toEqual(['A/z.txt', 'B/c/d.txt', 'B/a.txt', 'a.txt', 'b.txt', 'file2', 'file10']);
  });
});

describe('safeRelativePath', () => {
  it('accepts paths inside the folder and refuses the rest', () => {
    expect(safeRelativePath('sections/intro.tex')).toBe('sections/intro.tex');
    expect(safeRelativePath('./a//b\\c.txt')).toBe('a/b/c.txt');
    for (const bad of ['', '.', '../x', 'a/../../x', '/etc/passwd', 'C:/x', 'c:x', '.git/config', 'sub/.GIT/x', 'a\0b']) {
      expect(safeRelativePath(bad)).toBeNull();
    }
  });
});

describe('parseNumstat', () => {
  it('reads changed, added, binary and renamed files', () => {
    const numstat = '3\t1\ta.tex\0-\t-\tfig.png\0' + '0\t0\t\0old.txt\0new.txt\0';
    const nameStatus = 'M\0a.tex\0A\0fig.png\0R100\0old.txt\0new.txt\0';
    expect(parseNumstat(numstat, nameStatus)).toEqual([
      { path: 'a.tex', status: 'modified', additions: 3, deletions: 1 },
      { path: 'fig.png', status: 'added', additions: null, deletions: null },
      { path: 'new.txt', status: 'renamed', additions: 0, deletions: 0 },
    ]);
  });
});
