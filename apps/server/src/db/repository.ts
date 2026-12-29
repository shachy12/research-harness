import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { type Attachment, type BranchResult, type DagNode, type DeletedNode, type Effort, type ForkProposal, type MergedResult, type Message, type NodeStatus, type PluginDocument, type Project, type Role, type SandboxSettings, type SavedPluginDocument, type Suggestion, type TitleSource, type ToolCall, DEFAULT_SANDBOX_SETTINGS, sandboxSettingsSchema } from '@harness/shared';
import { GraphSnapshot } from '../dag/graph.ts';
import { transaction } from './database.ts';

interface ProjectRow { id: string; name: string; folder: string | null; archived: number; sandbox: string | null; plugin_for: string | null; created_at: string }
interface NodeRow {
  id: string; project_id: string; title: string; parent_ids: string;
  status: NodeStatus; result: string | null; session_id: string | null; created_at: string;
  title_source: TitleSource; prompt_title: string | null; read_upto: string | null;
  model: string | null; effort: Effort | null; git_branch: string | null; files_changed: number | null;
  fork_point: number | null; fork_session: string | null;
  result_upto: number | null; merge_results: string | null; merge_prompt: string | null; files_from_project: number;
  deleted_at: string | null; deleted_links: string | null;
  target_branch: string | null; compact: number; compact_text: string | null; sandboxed: number; direct: number;
}

/** How a child of a deleted node was attached before it became a root (restoring puts it back). */
interface DeletedLink {
  id: string; parentIds: string[]; forkPoint: number | null; forkSession: string | null; mergePrompt: string | null;
}
interface MessageRow {
  id: string; node_id: string; role: Role; content: string; tool_calls: string; attachments: string;
  model: string | null; fork_proposal: string | null; sandboxed: number; created_at: string;
}

interface SuggestionRow {
  id: string; project_id: string; node_id: string | null; kind: Suggestion['kind']; page: string | null; title: string | null;
  old_text: string | null; new_text: string; reason: string; status: Suggestion['status']; outcome: string | null;
  untrusted: number; created_at: string;
}

const toSuggestion = (r: SuggestionRow): Suggestion => ({
  id: r.id, projectId: r.project_id, nodeId: r.node_id, kind: r.kind, page: r.page, title: r.title, oldText: r.old_text,
  newText: r.new_text, reason: r.reason, status: r.status, untrusted: r.untrusted === 1, createdAt: r.created_at,
});

// projects.editing (migration 8) was a per-project switch for file editing, dropped the same day: editing is always on.
const toProject = (r: ProjectRow): Project => ({
  id: r.id, name: r.name, folder: r.folder, archived: r.archived === 1, sandbox: parseSandbox(r.sandbox), pluginFor: r.plugin_for, createdAt: r.created_at,
});

/** Stored sandbox settings, with defaults for anything missing (or for unreadable JSON). */
function parseSandbox(json: string | null): SandboxSettings {
  if (!json) return DEFAULT_SANDBOX_SETTINGS;
  try {
    const parsed = sandboxSettingsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : DEFAULT_SANDBOX_SETTINGS;
  } catch {
    return DEFAULT_SANDBOX_SETTINGS;
  }
}
const toNode = (r: NodeRow): DagNode => ({
  id: r.id,
  projectId: r.project_id,
  title: r.title,
  titleSource: r.title_source,
  promptTitle: r.prompt_title ?? r.title,
  parentIds: JSON.parse(r.parent_ids) as string[],
  forkPoint: r.fork_point,
  forkSession: r.fork_session,
  status: r.status,
  result: r.result ? (JSON.parse(r.result) as BranchResult) : null,
  resultUpto: r.result_upto,
  mergeResults: r.merge_results ? (JSON.parse(r.merge_results) as MergedResult[]) : null,
  mergePrompt: r.merge_prompt,
  filesFromProject: r.files_from_project === 1,
  targetBranch: r.target_branch,
  compact: r.compact === 1,
  compactText: r.compact_text,
  sessionId: r.session_id,
  readUpto: r.read_upto,
  model: r.model,
  effort: r.effort,
  gitBranch: r.git_branch,
  filesChanged: r.files_changed,
  sandboxed: r.sandboxed === 1,
  direct: r.direct === 1,
  createdAt: r.created_at,
});
const toMessage = (r: MessageRow): Message => ({
  id: r.id,
  nodeId: r.node_id,
  role: r.role,
  content: r.content,
  toolCalls: JSON.parse(r.tool_calls) as ToolCall[],
  attachments: JSON.parse(r.attachments) as Attachment[],
  model: r.model,
  forkProposal: r.fork_proposal ? (JSON.parse(r.fork_proposal) as ForkProposal) : null,
  sandboxed: r.sandboxed === 1,
  createdAt: r.created_at,
});

const now = () => new Date().toISOString();

/** All SQL lives here. Routes and the context logic only see domain types. */
export class Repository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  transaction<T>(fn: () => T): T {
    return transaction(this.db, fn);
  }

  // ---- projects ----

  getProject(id: string): Project | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    return row ? toProject(row) : null;
  }

  /** All projects with their node count and last activity, most recently used first. */
  listProjects(): (Project & { nodeCount: number; updatedAt: string })[] {
    const rows = this.db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM nodes n WHERE n.project_id = p.id AND n.deleted_at IS NULL) AS node_count,
                COALESCE((SELECT MAX(m.created_at) FROM messages m JOIN nodes n ON n.id = m.node_id
                          WHERE n.project_id = p.id AND n.deleted_at IS NULL), p.created_at) AS updated_at
         FROM projects p
         ORDER BY updated_at DESC, p.rowid`,
      )
      .all() as unknown as (ProjectRow & { node_count: number; updated_at: string })[];
    return rows.map((r) => ({ ...toProject(r), nodeCount: r.node_count, updatedAt: r.updated_at }));
  }

  /**
   * Create a project with an empty root node. `folder` null means the default location. A project
   * that makes a plugin (`pluginFor`) works in its folder itself: that is where Harness loads it from.
   */
  createProject(id: string, name: string, rootTitle: string, folder: string | null = null, pluginFor: string | null = null): Project {
    return this.transaction(() => {
      this.db.prepare('INSERT INTO projects (id, name, folder, plugin_for, created_at) VALUES (?, ?, ?, ?, ?)').run(id, name, folder, pluginFor, now());
      this.createNode({ projectId: id, title: rootTitle, parentIds: [], direct: pluginFor !== null });
      return this.getProject(id)!;
    });
  }

  setProjectName(id: string, name: string): void {
    this.db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, id);
  }

  setProjectArchived(id: string, archived: boolean): void {
    this.db.prepare('UPDATE projects SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
  }

  setProjectSandbox(id: string, settings: SandboxSettings): void {
    this.db.prepare('UPDATE projects SET sandbox = ? WHERE id = ?').run(JSON.stringify(settings), id);
  }

  /** Delete a project with all its nodes and messages (they cascade). Its folder on disk is left alone. */
  deleteProject(id: string): void {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }

  /** Delete every node and message in the project and start again from an empty root. */
  resetProject(projectId: string, rootTitle: string): DagNode {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM nodes WHERE project_id = ?').run(projectId); // messages cascade
      return this.createNode({ projectId, title: rootTitle, parentIds: [], direct: this.getProject(projectId)?.pluginFor != null });
    });
  }

  // ---- nodes ----

  /** A node, unless it doesn't exist or was deleted (`includeDeleted` finds those too). */
  getNode(id: string, { includeDeleted = false } = {}): DagNode | null {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as NodeRow | undefined;
    return row && (includeDeleted || row.deleted_at === null) ? toNode(row) : null;
  }

  /** The project's nodes, without deleted ones. */
  listNodes(projectId: string): DagNode[] {
    const rows = this.db
      .prepare('SELECT * FROM nodes WHERE project_id = ? AND deleted_at IS NULL ORDER BY created_at, rowid')
      .all(projectId) as unknown as NodeRow[];
    return rows.map(toNode);
  }

  /** Deleted nodes of the project, most recently deleted first (they can be restored). */
  listDeleted(projectId: string): DeletedNode[] {
    const rows = this.db
      .prepare(`SELECT n.*, (SELECT COUNT(*) FROM messages m WHERE m.node_id = n.id) AS message_count
                FROM nodes n WHERE n.project_id = ? AND n.deleted_at IS NOT NULL ORDER BY n.deleted_at DESC, n.rowid DESC`)
      .all(projectId) as unknown as (NodeRow & { message_count: number })[];
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      deletedAt: r.deleted_at!,
      messageCount: r.message_count,
      childCount: r.deleted_links ? (JSON.parse(r.deleted_links) as DeletedLink[]).length : 0,
    }));
  }

  createNode(input: {
    projectId: string;
    title: string;
    parentIds: string[];
    titleSource?: TitleSource;
    model?: string | null;
    effort?: Effort | null;
    /** A branch's fork point (see `DagNode.forkPoint` / `forkSession`). */
    forkPoint?: number | null;
    forkSession?: string | null;
    /** A merge node's first message, sent once its results are drafted. */
    mergePrompt?: string | null;
    filesFromProject?: boolean;
    /** The git branch it works against (null: the checked-out one). */
    targetBranch?: string | null;
    /** A branch starting from a compact of its parent (written later, `setCompactText`). */
    compact?: boolean;
    /** Its replies run in the sandbox. */
    sandboxed?: boolean;
    /** It works in the project folder itself (never sandboxed). */
    direct?: boolean;
  }): DagNode {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO nodes (id, project_id, title, title_source, prompt_title, parent_ids, status, result, model, effort,
                  fork_point, fork_session, merge_prompt, files_from_project, target_branch, compact, sandboxed, direct, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.projectId, input.title, input.titleSource ?? 'prompt', input.title, JSON.stringify(input.parentIds),
        input.model ?? null, input.effort ?? null, input.forkPoint ?? null, input.forkSession ?? null,
        input.mergePrompt ?? null, input.filesFromProject ? 1 : 0, input.targetBranch ?? null, input.compact ? 1 : 0,
        input.sandboxed && !input.direct ? 1 : 0, input.direct ? 1 : 0, now());
    // What the parents read is part of what this node builds on. For a merge the oldest read counts,
    // and what a branch was told about changes isn't in the merged context, so it is told again.
    const inherit = this.db.prepare(
      `INSERT OR IGNORE INTO page_reads (node_id, page, version, told_version, read_at)
       SELECT ?, page, version, ${input.parentIds.length > 1 ? 'NULL' : 'told_version'}, read_at FROM page_reads
       WHERE node_id IN (SELECT value FROM json_each(?)) ORDER BY read_at`);
    inherit.run(id, JSON.stringify(input.parentIds));
    // A branch gets its own copy of the plugins' data as it is now (a merge node starts with none).
    if (input.parentIds.length === 1) {
      this.db
        .prepare(`INSERT INTO plugin_data (plugin, project_id, node_id, key, value, version, updated_at)
                  SELECT plugin, project_id, ?, key, value, version, updated_at FROM plugin_data WHERE node_id = ?`)
        .run(id, input.parentIds[0]);
    }
    return this.getNode(id)!;
  }

  /**
   * Delete a node: it is only marked deleted (hidden, with its messages kept), so it can be
   * restored. Its children become roots (no parents, no fork point): they keep their own messages
   * and sessions. A child merge that never started loses its pending first message (it becomes an
   * empty root). How each child was attached is kept for `restoreNode`. Returns the children's ids.
   */
  deleteNode(id: string): string[] {
    return this.transaction(() => {
      const node = this.getNode(id);
      if (!node) return [];
      const children = this.listNodes(node.projectId).filter((n) => n.parentIds.includes(id));
      const links: DeletedLink[] = children.map((c) => ({
        id: c.id, parentIds: c.parentIds, forkPoint: c.forkPoint, forkSession: c.forkSession, mergePrompt: c.mergePrompt,
      }));
      for (const child of children) {
        this.db
          .prepare(`UPDATE nodes SET parent_ids = '[]', fork_point = NULL, fork_session = NULL,
                      merge_prompt = CASE WHEN EXISTS (SELECT 1 FROM messages WHERE node_id = nodes.id) THEN merge_prompt END
                    WHERE id = ?`)
          .run(child.id);
      }
      this.db.prepare('UPDATE nodes SET deleted_at = ?, deleted_links = ? WHERE id = ?').run(now(), JSON.stringify(links), id);
      return children.map((c) => c.id);
    });
  }

  /**
   * Undo a delete: the node is back where it was, and its children that are still roots are
   * attached to it again as before (a child deleted meanwhile too, so restoring it later puts it
   * back here). If one of its own parents was deleted meanwhile, it comes back as a root. Returns
   * the node, or null if it isn't a deleted node.
   */
  restoreNode(id: string): DagNode | null {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM nodes WHERE id = ? AND deleted_at IS NOT NULL').get(id) as NodeRow | undefined;
      if (!row) return null;
      const node = toNode(row);
      if (node.parentIds.some((p) => !this.getNode(p))) {
        this.db.prepare(`UPDATE nodes SET parent_ids = '[]', fork_point = NULL, fork_session = NULL WHERE id = ?`).run(id);
      }
      for (const link of JSON.parse(row.deleted_links ?? '[]') as DeletedLink[]) {
        const child = this.getNode(link.id, { includeDeleted: true });
        if (!child || child.parentIds.length > 0 || link.parentIds.some((p) => p !== id && !this.getNode(p))) continue;
        this.db
          .prepare('UPDATE nodes SET parent_ids = ?, fork_point = ?, fork_session = ?, merge_prompt = COALESCE(merge_prompt, ?) WHERE id = ?')
          .run(JSON.stringify(link.parentIds), link.forkPoint, link.forkSession,
            this.listMessages(link.id).length === 0 ? link.mergePrompt : null, link.id);
      }
      this.db.prepare('UPDATE nodes SET deleted_at = NULL, deleted_links = NULL WHERE id = ?').run(id);
      return this.getNode(id);
    });
  }

  /** The model and effort the node's next replies use (null: the provider's default). */
  setModelSettings(id: string, model: string | null, effort: Effort | null): void {
    this.db.prepare('UPDATE nodes SET model = ?, effort = ? WHERE id = ?').run(model, effort, id);
  }

  /** Whether the node's next replies run in the sandbox. */
  setSandboxed(id: string, sandboxed: boolean): void {
    this.db.prepare('UPDATE nodes SET sandboxed = ? WHERE id = ?').run(sandboxed ? 1 : 0, id);
  }

  /** Rename a node. `prompt_title` stays as it was, so the model's context doesn't change. */
  setTitle(id: string, title: string, source: TitleSource): void {
    this.db.prepare('UPDATE nodes SET title = ?, title_source = ? WHERE id = ?').run(title, source, id);
  }

  setStatus(id: string, status: NodeStatus): void {
    this.db.prepare('UPDATE nodes SET status = ? WHERE id = ?').run(status, id);
  }

  setSessionId(id: string, sessionId: string): void {
    this.db.prepare('UPDATE nodes SET session_id = ? WHERE id = ?').run(sessionId, id);
  }

  /** The node's git branch (set once its worktree exists) and how many files it changes. */
  setGitInfo(id: string, branch: string, filesChanged: number | null): void {
    this.db.prepare('UPDATE nodes SET git_branch = ?, files_changed = ? WHERE id = ?').run(branch, filesChanged, id);
  }

  /**
   * Record that the user has read up to `messageId`. Only moves forward, and only to a message of
   * this node. Returns whether it moved.
   */
  markRead(nodeId: string, messageId: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE nodes SET read_upto = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM messages WHERE id = ? AND node_id = ?)
           AND COALESCE((SELECT seq FROM messages WHERE id = nodes.read_upto), 0)
               < (SELECT seq FROM messages WHERE id = ?)`,
      )
      .run(messageId, nodeId, messageId, nodeId, messageId);
    return Number(result.changes) > 0;
  }

  /** The result drafted for a merge, covering the node's first `upto` messages (its status stays). */
  setResult(id: string, result: BranchResult, upto: number): void {
    this.db.prepare('UPDATE nodes SET result = ?, result_upto = ? WHERE id = ?').run(JSON.stringify(result), upto, id);
  }

  /** The results a merge node received (set once, when its drafts are done). */
  setMergeResults(id: string, results: MergedResult[]): void {
    this.db.prepare('UPDATE nodes SET merge_results = ? WHERE id = ?').run(JSON.stringify(results), id);
  }

  /** The compact a compact branch starts from (set once, when it is written). */
  setCompactText(id: string, text: string): void {
    this.db.prepare('UPDATE nodes SET compact_text = ? WHERE id = ?').run(text, id);
  }

  /** A compact of the node's first `upto` messages written earlier, if any. */
  getCompact(nodeId: string, upto: number): string | null {
    const row = this.db.prepare('SELECT text FROM compacts WHERE node_id = ? AND upto = ?').get(nodeId, upto) as { text: string } | undefined;
    return row?.text ?? null;
  }

  saveCompact(nodeId: string, upto: number, text: string): void {
    this.db
      .prepare('INSERT INTO compacts (node_id, upto, text, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (node_id, upto) DO UPDATE SET text = excluded.text')
      .run(nodeId, upto, text, now());
  }

  // ---- messages ----

  addMessage(
    nodeId: string,
    role: Role,
    content: string,
    {
      toolCalls = [],
      attachments = [],
      model = null,
      forkProposal = null,
      sandboxed = false,
    }: { toolCalls?: ToolCall[]; attachments?: Attachment[]; model?: string | null; forkProposal?: ForkProposal | null; sandboxed?: boolean } = {},
  ): Message {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO messages (id, node_id, role, content, tool_calls, attachments, model, fork_proposal, sandboxed, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, nodeId, role, content, JSON.stringify(toolCalls), JSON.stringify(attachments), model,
        forkProposal ? JSON.stringify(forkProposal) : null, sandboxed ? 1 : 0, now());
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as MessageRow;
    return toMessage(row);
  }

  listMessages(nodeId: string): Message[] {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE node_id = ? ORDER BY seq')
      .all(nodeId) as unknown as MessageRow[];
    return rows.map(toMessage);
  }

  // ---- knowledge base suggestions ----

  /**
   * Save a suggestion. It takes the place of the node's pending one for the same text (or page
   * title), and of the pending ones in `replaces` (ids).
   */
  addSuggestion(s: Omit<Suggestion, 'id' | 'status' | 'createdAt'>, replaces: string[] = []): { suggestion: Suggestion; replaced: boolean } {
    return this.transaction(() => {
      const same = this.db
        .prepare(`DELETE FROM suggestions WHERE status = 'pending' AND node_id = ? AND kind = ? AND page IS ? AND title IS ? AND old_text IS ?`)
        .run(s.nodeId, s.kind, s.page, s.title, s.oldText);
      let changes = Number(same.changes);
      const drop = this.db.prepare(`DELETE FROM suggestions WHERE status = 'pending' AND node_id = ? AND id = ?`);
      for (const old of replaces) changes += Number(drop.run(s.nodeId, old).changes);
      const id = randomUUID();
      this.db
        .prepare(`INSERT INTO suggestions (id, project_id, node_id, kind, page, title, old_text, new_text, reason, untrusted, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, s.projectId, s.nodeId, s.kind, s.page, s.title, s.oldText, s.newText, s.reason, s.untrusted ? 1 : 0, now());
      return { suggestion: this.getSuggestion(id)!, replaced: changes > 0 };
    });
  }

  getSuggestion(id: string): Suggestion | null {
    const row = this.db.prepare('SELECT * FROM suggestions WHERE id = ?').get(id) as SuggestionRow | undefined;
    return row ? toSuggestion(row) : null;
  }

  /** Suggestions waiting for the user, oldest first. */
  pendingSuggestions(projectId: string): Suggestion[] {
    const rows = this.db
      .prepare(`SELECT * FROM suggestions WHERE project_id = ? AND status = 'pending' ORDER BY seq`)
      .all(projectId) as unknown as SuggestionRow[];
    return rows.map(toSuggestion);
  }

  /** `outcome`: what the suggesting model is told, one line. */
  decideSuggestion(id: string, status: 'accepted' | 'rejected', outcome: string): void {
    this.db.prepare('UPDATE suggestions SET status = ?, outcome = ?, decided_at = ? WHERE id = ?').run(status, outcome, now(), id);
  }

  /** The decision could not be carried out: it waits for the user again. */
  undecideSuggestion(id: string): void {
    this.db.prepare("UPDATE suggestions SET status = 'pending', outcome = NULL, decided_at = NULL WHERE id = ?").run(id);
  }

  /** Decisions the node's model hasn't heard about yet. */
  untoldOutcomes(nodeId: string): { id: string; outcome: string }[] {
    return this.db
      .prepare(`SELECT id, outcome FROM suggestions WHERE node_id = ? AND status <> 'pending' AND told = 0 ORDER BY seq`)
      .all(nodeId) as unknown as { id: string; outcome: string }[];
  }

  markTold(ids: string[]): void {
    const update = this.db.prepare('UPDATE suggestions SET told = 1 WHERE id = ?');
    for (const id of ids) update.run(id);
  }

  // ---- which version of each knowledge base page a node has seen (see Knowledge.changedSinceRead) ----

  setPageRead(nodeId: string, page: string, version: string): void {
    this.db
      .prepare(`INSERT INTO page_reads (node_id, page, version, read_at) VALUES (?, ?, ?, ?)
                ON CONFLICT (node_id, page) DO UPDATE SET version = excluded.version, told_version = NULL, read_at = excluded.read_at`)
      .run(nodeId, page, version, now());
  }

  /** `toldVersion`: the version of the page the model was last told is new. */
  pageReads(nodeId: string): { page: string; version: string; toldVersion: string | null }[] {
    return this.db
      .prepare('SELECT page, version, told_version AS toldVersion FROM page_reads WHERE node_id = ? ORDER BY page')
      .all(nodeId) as unknown as { page: string; version: string; toldVersion: string | null }[];
  }

  /**
   * Pages moved (see Knowledge.move): keep what is known about them under their new paths. `update`
   * gives a pending suggestion its new paths and links; `pages` are the pages' old and new paths and
   * versions. Moving isn't a change of what a page says, so who had read it still has.
   */
  pagesMoved(projectId: string, update: (s: Suggestion) => Pick<Suggestion, 'page' | 'oldText' | 'newText'>, pages: { from: string; to: string; before: string; after: string }[]): void {
    this.transaction(() => {
      const change = this.db.prepare('UPDATE suggestions SET page = ?, old_text = ?, new_text = ? WHERE id = ?');
      for (const s of this.pendingSuggestions(projectId)) {
        const next = update(s);
        change.run(next.page, next.oldText, next.newText, s.id);
      }
      const nodes = 'node_id IN (SELECT id FROM nodes WHERE project_id = ?)';
      // A page that was at the new path before (deleted since) is forgotten.
      const clear = this.db.prepare(`DELETE FROM page_reads WHERE page = ? AND ${nodes}`);
      const move = this.db.prepare(
        `UPDATE page_reads SET page = ?, version = CASE version WHEN ? THEN ? ELSE version END,
           told_version = CASE told_version WHEN ? THEN ? ELSE told_version END
         WHERE page = ? AND ${nodes}`);
      for (const p of pages) if (p.to !== p.from) clear.run(p.to, projectId);
      for (const p of pages) move.run(p.to, p.before, p.after, p.before, p.after, p.from, projectId);
    });
  }

  markPagesTold(nodeId: string, pages: { page: string; version: string }[]): void {
    const update = this.db.prepare('UPDATE page_reads SET told_version = ? WHERE node_id = ? AND page = ?');
    for (const p of pages) update.run(p.version, nodeId, p.page);
  }

  // ---- plugins (see plugins/plugins.ts) ----

  enabledPlugins(projectId: string): string[] {
    const rows = this.db.prepare('SELECT plugin FROM project_plugins WHERE project_id = ? ORDER BY plugin').all(projectId);
    return (rows as unknown as { plugin: string }[]).map((r) => r.plugin);
  }

  setPluginEnabled(projectId: string, plugin: string, enabled: boolean): void {
    this.db
      .prepare(enabled ? 'INSERT OR IGNORE INTO project_plugins (project_id, plugin) VALUES (?, ?)' : 'DELETE FROM project_plugins WHERE project_id = ? AND plugin = ?')
      .run(projectId, plugin);
  }

  /** Whether any project uses the plugin. */
  pluginInUse(plugin: string): boolean {
    return this.db.prepare('SELECT 1 FROM project_plugins WHERE plugin = ?').get(plugin) !== undefined;
  }

  /** `nodeId` null: a document of the project's. */
  getPluginDocument(plugin: string, at: { projectId: string; nodeId: string | null; key: string }): PluginDocument {
    const row = this.db
      .prepare('SELECT value, version FROM plugin_data WHERE plugin = ? AND project_id = ? AND node_id IS ? AND key = ?')
      .get(plugin, at.projectId, at.nodeId, at.key) as { value: string; version: number } | undefined;
    return row ? { value: JSON.parse(row.value), version: row.version } : { value: null, version: 0 };
  }

  /** Save a document if it is still at `version` (0: there was none); otherwise the answer is what is there. */
  setPluginDocument(plugin: string, at: { projectId: string; nodeId: string | null; key: string }, value: unknown, version: number): SavedPluginDocument {
    return this.transaction(() => {
      const current = this.getPluginDocument(plugin, at);
      if (current.version !== version) return { ...current, saved: false };
      const json = JSON.stringify(value);
      if (version === 0) {
        this.db
          .prepare('INSERT INTO plugin_data (plugin, project_id, node_id, key, value, version, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?)')
          .run(plugin, at.projectId, at.nodeId, at.key, json, now());
      } else {
        this.db
          .prepare('UPDATE plugin_data SET value = ?, version = version + 1, updated_at = ? WHERE plugin = ? AND project_id = ? AND node_id IS ? AND key = ?')
          .run(json, now(), plugin, at.projectId, at.nodeId, at.key);
      }
      return { value, version: version + 1, saved: true };
    });
  }

  /** The version of each document a plugin has there, by key. */
  pluginVersions(plugin: string, at: { projectId: string; nodeId: string | null }): Record<string, number> {
    const rows = this.db
      .prepare('SELECT key, version FROM plugin_data WHERE plugin = ? AND project_id = ? AND node_id IS ?')
      .all(plugin, at.projectId, at.nodeId) as unknown as { key: string; version: number }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.version]));
  }

  /** Remove the node's documents named `key`, of every plugin. */
  clearPluginDocuments(nodeId: string, key: string): void {
    this.db.prepare('DELETE FROM plugin_data WHERE node_id = ? AND key = ?').run(nodeId, key);
  }

  /** Load a whole project into memory for the context logic. Projects are small enough for this. */
  snapshot(projectId: string): GraphSnapshot {
    const rows = this.db
      .prepare('SELECT m.* FROM messages m JOIN nodes n ON n.id = m.node_id WHERE n.project_id = ? AND n.deleted_at IS NULL ORDER BY m.seq')
      .all(projectId) as unknown as MessageRow[];
    return new GraphSnapshot(this.listNodes(projectId), rows.map(toMessage));
  }
}
