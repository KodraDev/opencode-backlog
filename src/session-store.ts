import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync, statSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"
import { homedir } from "node:os"
import { EMPTY_BACKLOG, parseBacklog, type Backlog, type BacklogItem, type Category } from "./backlog.js"
import { DAY_MS, parseBacklogSettings, parseLightweightNotes, type BacklogSettings, type SettingsLevel, type SettingsScope, type SettingsSnapshot, type TaskDetail } from "./settings.js"
import type { CleanupPreview, CleanupResult, StorageReport, StorageStats } from "./storage.js"

export { parseRetentionDays } from "./settings.js"

export const LIMITS = {
  tasks: 1000,
  categories: 32,
  title: 240,
  id: 160,
  notesBytes: 16 * 1024,
  page: 50,
} as const

export const MAINTENANCE_INTERVAL = DAY_MS
const ACCESS_INTERVAL = 60 * 60 * 1000
const RETENTION_BATCH = 100
export const GLOBAL_SETTINGS_ID = "global"

export interface SessionScope {
  sessionID: string
  boardID: string
  mode: ScopeMode
  defaultMode: ScopeMode
  settingsRevision?: { global: number; project: number }
  taskDetail?: TaskDetail
  projectID: string
  directory: string
  title: string
}

export interface Snapshot {
  boardID: string
  mode: ScopeMode
  revision: number
  backlog: Backlog
  /** Last content change (title, notes, or status) per task ID, in epoch milliseconds. Kept outside items so replace round-trips stay unchanged. */
  updatedAt?: Record<string, number>
}

export interface PageOptions {
  category?: string
  query?: string
  offset?: number
  limit?: number
  includeNotes?: boolean
  activeOnly?: boolean
  /** Share the limit across categories (round-robin) instead of exhausting it in the first ones. */
  balanced?: boolean
}

export interface BacklogPage {
  boardID: string
  mode: ScopeMode
  revision: number
  categories: readonly Category[]
  counts: Record<string, number>
  items: readonly BacklogItem[]
  /** Last content change per listed task ID, in epoch milliseconds. */
  updatedAt: Record<string, number>
  total: number
  offset: number
  limit: number
}

export type ScopeMode = "session" | "project"

export interface StoredSession {
  boardID: string
  mode: ScopeMode
  projectID: string
  directory: string
  title: string
  updatedAt: number
  tasks: number
}

interface CategoryRow { id: string; title: string; color: string | null; icon: string | null }
interface ItemRow { id: string; title: string; notes: string | null; status: string }
interface CleanupRow { boardID: string; id: string; updatedAt: number; revision: number }

export function defaultDatabasePath(): string {
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(data, "opencode", "kodradev-opencode-backlog", "backlog.sqlite")
}

export function pageInteger(value: unknown, fallback: number, maximum: number): number {
  if (value === undefined) return fallback
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new Error(`Pagination value must be an integer between 0 and ${maximum}`)
  }
  return value
}

function validateLimits(backlog: Backlog): void {
  if (backlog.items.length > LIMITS.tasks) throw new Error(`A backlog may contain at most ${LIMITS.tasks} tasks`)
  if (backlog.categories.length > LIMITS.categories) throw new Error(`A backlog may contain at most ${LIMITS.categories} categories`)
  for (const entry of [...backlog.categories, ...backlog.items]) {
    if (entry.id.length > LIMITS.id) throw new Error(`IDs may contain at most ${LIMITS.id} characters`)
    if (entry.title.length > LIMITS.title) throw new Error(`Titles may contain at most ${LIMITS.title} characters`)
    if ("notes" in entry && Buffer.byteLength(entry.notes ?? "", "utf8") > LIMITS.notesBytes) {
      throw new Error(`Notes may contain at most ${LIMITS.notesBytes} UTF-8 bytes`)
    }
  }
}

function itemFromRow(row: ItemRow): BacklogItem {
  return { id: row.id, title: row.title, status: row.status, ...(row.notes === null ? {} : { notes: row.notes }) }
}

export class SessionStore {
  private readonly db: Database

  constructor(readonly path = defaultDatabasePath()) {
    if (!isAbsolute(path)) throw new Error("databasePath must be an absolute path")
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new Database(path, { create: true, strict: true })
    try {
      this.db.run("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 1000;")
      this.db.transaction(() => {
        const version = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0
        if (version > 4) throw new Error(`Unsupported session backlog schema ${version}; upgrade the plugin`)
        if (version === 0) {
          this.db.run(`
            CREATE TABLE backlogs (
              id TEXT PRIMARY KEY, project_id TEXT NOT NULL, directory TEXT NOT NULL,
              title TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('session', 'project')),
              revision INTEGER NOT NULL, updated_at INTEGER NOT NULL
            );
            CREATE INDEX backlogs_project_updated ON backlogs(project_id, updated_at DESC, id);
            CREATE TABLE session_preferences (
              session_id TEXT PRIMARY KEY, mode TEXT NOT NULL CHECK(mode IN ('session', 'project'))
            );
            CREATE TABLE categories (
              board_id TEXT NOT NULL REFERENCES backlogs(id) ON DELETE CASCADE,
              id TEXT NOT NULL, title TEXT NOT NULL, color TEXT, icon TEXT, position INTEGER NOT NULL,
              PRIMARY KEY(board_id, id)
            );
            CREATE TABLE tasks (
              board_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
              notes TEXT, status TEXT NOT NULL, position INTEGER NOT NULL,
              PRIMARY KEY(board_id, id),
              FOREIGN KEY(board_id, status) REFERENCES categories(board_id, id) ON DELETE CASCADE
            );
            CREATE INDEX tasks_backlog_order ON tasks(board_id, status, position);
            PRAGMA user_version = 1;
          `)
        }
        if (version < 2) {
          this.db.run(`
            ALTER TABLE backlogs ADD COLUMN last_accessed_at INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE session_preferences ADD COLUMN project_id TEXT;
            ALTER TABLE session_preferences ADD COLUMN last_accessed_at INTEGER NOT NULL DEFAULT 0;
            CREATE INDEX backlogs_retention ON backlogs(project_id, mode, last_accessed_at, id);
            CREATE INDEX preferences_retention ON session_preferences(project_id, last_accessed_at);
            CREATE TABLE maintenance_runs (key TEXT PRIMARY KEY, ran_at INTEGER NOT NULL);
            PRAGMA user_version = 2;
          `)
          // Give existing data a full retention window instead of expiring it on upgrade.
          const now = Date.now()
          this.db.query("UPDATE backlogs SET last_accessed_at = ?").run(now)
          this.db.query(`
            UPDATE session_preferences SET last_accessed_at = ?, project_id = (
              SELECT project_id FROM backlogs WHERE id = 'session:' || session_preferences.session_id
            )
          `).run(now)
        }
        if (version < 3) {
          this.db.run(`
            CREATE TABLE project_settings (
              project_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
              default_mode TEXT CHECK(default_mode IN ('session', 'project')),
              retention_days INTEGER, task_detail TEXT CHECK(task_detail IN ('lightweight', 'detailed'))
            );
            PRAGMA user_version = 3;
          `)
        }
        if (version < 4) {
          this.db.run(`
            ALTER TABLE tasks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
            CREATE INDEX tasks_cleanup ON tasks(status, updated_at, board_id, id);
            PRAGMA user_version = 4;
          `)
          // Legacy tasks have no individual timestamp; protect them for a full day after upgrade.
          this.db.query("UPDATE tasks SET updated_at = ?").run(Date.now())
        }
      }).immediate()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  mode(sessionID: string, fallback: ScopeMode): ScopeMode {
    return this.db.query<{ mode: ScopeMode }, [string]>("SELECT mode FROM session_preferences WHERE session_id = ?").get(sessionID)?.mode ?? fallback
  }

  private readLevel(rowKey: string, parent: BacklogSettings): SettingsLevel {
    const row = this.db.query<{
      revision: number; default_mode: ScopeMode | null; retention_days: number | null; task_detail: BacklogSettings["taskDetail"] | null
    }, [string]>("SELECT revision, default_mode, retention_days, task_detail FROM project_settings WHERE project_id = ?").get(rowKey)
    const override = row && (row.default_mode !== null || row.retention_days !== null || row.task_detail !== null)
      ? {
          defaultMode: row.default_mode ?? parent.defaultMode,
          retentionDays: row.retention_days ?? parent.retentionDays,
          taskDetail: row.task_detail ?? parent.taskDetail,
        }
      : null
    return { revision: row?.revision ?? 0, override, settings: override ?? parent }
  }

  settings(projectID: string, defaults: BacklogSettings): SettingsSnapshot {
    const global = this.readLevel(GLOBAL_SETTINGS_ID, defaults)
    return {
      projectID, defaults, global,
      // Project settings inherit global values until this project stores its own override.
      project: this.readLevel(projectID, global.settings),
    }
  }

  setSettings(projectID: string, scope: SettingsScope, settings: BacklogSettings | null, defaults: BacklogSettings, expectedRevision: number): SettingsSnapshot {
    const rowKey = scope === "global" ? GLOBAL_SETTINGS_ID : projectID
    const next = settings === null ? null : parseBacklogSettings(settings)
    return this.db.transaction(() => {
      const previous = this.settings(projectID, defaults)
      const level = scope === "global" ? previous.global : previous.project
      if (level.revision !== expectedRevision) throw new Error("Backlog settings changed while this dialog was open. Reopen it and try again.")
      // Retain the revision when resetting, so stale dialogs cannot overwrite newer settings.
      this.db.query(`
        INSERT INTO project_settings(project_id, revision, default_mode, retention_days, task_detail) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision, default_mode = excluded.default_mode,
          retention_days = excluded.retention_days, task_detail = excluded.task_detail
      `).run(rowKey, level.revision + 1, next?.defaultMode ?? null, next?.retentionDays ?? null, next?.taskDetail ?? null)
      return this.settings(projectID, defaults)
    }).immediate()
  }

  setMode(sessionID: string, mode: ScopeMode | null): void {
    if (mode === null) this.db.query("DELETE FROM session_preferences WHERE session_id = ?").run(sessionID)
    else this.db.query(`
      INSERT INTO session_preferences(session_id, mode, last_accessed_at) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET mode = excluded.mode, last_accessed_at = excluded.last_accessed_at
    `).run(sessionID, mode, Date.now())
  }

  private cleanupRows(projectID: string, scope: SettingsScope, cutoff: number): CleanupRow[] {
    return this.db.query<CleanupRow, [number, string, string]>(`
      SELECT t.board_id AS boardID, t.id, t.updated_at AS updatedAt, b.revision
      FROM tasks t JOIN backlogs b ON b.id = t.board_id
      WHERE t.status IN ('done', 'cancelled') AND t.updated_at < ?
        AND (? = 'global' OR b.project_id = ?)
      ORDER BY t.board_id, t.id
    `).all(cutoff, scope, projectID)
  }

  private cleanupPreview(projectID: string, scope: SettingsScope, cutoff: number, rows: CleanupRow[]): CleanupPreview {
    const fingerprint = createHash("sha256").update(JSON.stringify({ projectID, scope, cutoff, rows })).digest("hex")
    return { projectID, scope, cutoff, fingerprint, tasks: rows.length, backlogs: new Set(rows.map(({ boardID }) => boardID)).size }
  }

  private storageStats(projectID: string): StorageStats {
    const fileBytes = (path: string): number => {
      try { return statSync(path).size }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0
        throw error
      }
    }
    const databaseBytes = fileBytes(this.path)
    const walBytes = fileBytes(`${this.path}-wal`)
    const shmBytes = fileBytes(`${this.path}-shm`)
    const free = this.db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()?.freelist_count ?? 0
    const pageSize = this.db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 4096
    const counts = this.db.query<{ totalTasks: number; projectTasks: number; totalBacklogs: number; projectBacklogs: number }, [string, string]>(`
      SELECT (SELECT COUNT(*) FROM tasks) AS totalTasks,
        (SELECT COUNT(*) FROM tasks t JOIN backlogs b ON b.id = t.board_id WHERE b.project_id = ?) AS projectTasks,
        (SELECT COUNT(*) FROM backlogs) AS totalBacklogs,
        (SELECT COUNT(*) FROM backlogs WHERE project_id = ?) AS projectBacklogs
    `).get(projectID, projectID)!
    return { path: this.path, databaseBytes, walBytes, shmBytes, totalBytes: databaseBytes + walBytes + shmBytes, reusableBytes: free * pageSize, ...counts }
  }

  storage(projectID: string, scope: SettingsScope): StorageReport {
    const cutoff = Date.now() - DAY_MS
    return this.db.transaction(() => ({
      stats: this.storageStats(projectID),
      preview: this.cleanupPreview(projectID, scope, cutoff, this.cleanupRows(projectID, scope, cutoff)),
    }))()
  }

  cleanup(projectID: string, scope: SettingsScope, cutoff: number, fingerprint: string): CleanupResult {
    if (!Number.isSafeInteger(cutoff) || cutoff < 0 || cutoff > Date.now() - DAY_MS) throw new Error("Cleanup must preserve the last 24 hours")
    const deletedTasks = this.db.transaction(() => {
      const rows = this.cleanupRows(projectID, scope, cutoff)
      if (this.cleanupPreview(projectID, scope, cutoff, rows).fingerprint !== fingerprint) {
        throw new Error("Eligible tasks changed. Refresh Storage and confirm cleanup again. Nothing was deleted.")
      }
      const remove = this.db.query("DELETE FROM tasks WHERE board_id = ? AND id = ?")
      for (const row of rows) remove.run(row.boardID, row.id)
      const update = this.db.query("UPDATE backlogs SET revision = revision + 1, updated_at = ? WHERE id = ?")
      const now = Date.now()
      for (const boardID of new Set(rows.map((row) => row.boardID))) update.run(now, boardID)
      return rows.length
    }).immediate()
    if (deletedTasks === 0) return { deletedTasks, compacted: false }
    // Reclaim disk space after committing deletion. A busy reader/writer can defer compaction.
    try {
      this.db.run("VACUUM")
      const checkpoint = this.db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get()
      if (checkpoint?.busy) return { deletedTasks, compacted: false, warning: "Tasks were deleted, but WAL truncation is busy. Disk space reclamation may be deferred." }
      return { deletedTasks, compacted: true }
    } catch (error) {
      return { deletedTasks, compacted: false, warning: `Tasks were deleted, but disk compaction was deferred: ${error instanceof Error ? error.message : String(error)}` }
    }
  }

  private touch(boardID: string, now = Date.now()): void {
    this.db.query("UPDATE backlogs SET last_accessed_at = ? WHERE id = ? AND last_accessed_at < ?")
      .run(now, boardID, now - ACCESS_INTERVAL)
  }

  access(sessionID: string, projectID: string, boardID: string): void {
    const now = Date.now()
    this.db.transaction(() => {
      this.touch(boardID, now)
      this.db.query(`
        UPDATE session_preferences SET project_id = ?, last_accessed_at = ?
        WHERE session_id = ? AND (project_id IS NOT ? OR last_accessed_at < ?)
      `).run(projectID, now, sessionID, projectID, now - ACCESS_INTERVAL)
    }).immediate()
  }

  private claimMaintenance(key: string, now: number): boolean {
    return this.db.query(`
      INSERT INTO maintenance_runs(key, ran_at) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET ran_at = excluded.ran_at
      WHERE maintenance_runs.ran_at <= ?
    `).run(key, now, now - MAINTENANCE_INTERVAL).changes > 0
  }

  maintain(projectID: string, defaults: BacklogSettings): void {
    const now = Date.now()
    this.db.transaction(() => {
      // Resolve inherited project settings under the same write lock as deletion, so a saved change cannot race cleanup.
      const retentionDays = this.settings(projectID, defaults).project.settings.retentionDays
      if (retentionDays === 0 || !this.claimMaintenance(`retention:${projectID}`, now)) return
      // Include the touch interval so throttled access writes cannot expire a recently read board.
      const cutoff = now - retentionDays * MAINTENANCE_INTERVAL - ACCESS_INTERVAL
      this.db.query(`
        DELETE FROM backlogs WHERE id IN (
          SELECT b.id FROM backlogs b
          WHERE b.project_id = ? AND b.mode = 'session' AND b.last_accessed_at < ? AND b.updated_at < ?
            AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.board_id = b.id AND t.status NOT IN ('done', 'cancelled'))
          ORDER BY b.last_accessed_at, b.id LIMIT ?
        )
      `).run(projectID, cutoff, cutoff, RETENTION_BATCH)
      // Expire unused overrides only when no isolated backlog still depends on them.
      this.db.query(`
        DELETE FROM session_preferences WHERE session_id IN (
          SELECT p.session_id FROM session_preferences p
          WHERE p.project_id = ? AND p.last_accessed_at < ?
            AND NOT EXISTS (SELECT 1 FROM backlogs b WHERE b.id = 'session:' || p.session_id)
          ORDER BY p.last_accessed_at, p.session_id LIMIT ?
        )
      `).run(projectID, cutoff, LIMITS.tasks)
    }).immediate()
    // Compaction is database-wide, independently throttled across plugin instances.
    const compact = this.db.transaction(() => this.claimMaintenance("compaction", now)).immediate()
    if (!compact) return
    const pages = this.db.query<{ page_count: number }, []>("PRAGMA page_count").get()?.page_count ?? 0
    const free = this.db.query<{ freelist_count: number }, []>("PRAGMA freelist_count").get()?.freelist_count ?? 0
    const pageSize = this.db.query<{ page_size: number }, []>("PRAGMA page_size").get()?.page_size ?? 4096
    // Reuse smaller amounts of free space; rebuild only after substantial deletions.
    try {
      if (free * pageSize >= 4 * 1024 * 1024 && free >= pages / 4) this.db.run("VACUUM")
    } finally {
      this.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get()
    }
  }

  private snapshot(boardID: string): Snapshot {
    const mode: ScopeMode = boardID.startsWith("project:") ? "project" : "session"
    const session = this.db.query<{ revision: number }, [string]>("SELECT revision FROM backlogs WHERE id = ?").get(boardID)
    if (!session) return { boardID, mode, revision: 0, backlog: structuredClone(EMPTY_BACKLOG) }
    const categories = this.db.query<CategoryRow, [string]>(
      "SELECT id, title, color, icon FROM categories WHERE board_id = ? ORDER BY position",
    ).all(boardID).map((row) => ({
      id: row.id, title: row.title,
      ...(row.color === null ? {} : { color: row.color }),
      ...(row.icon === null ? {} : { icon: row.icon }),
    }))
    const items = this.db.query<ItemRow, [string]>(`
      SELECT t.id, t.title, t.notes, t.status FROM tasks t
      JOIN categories c ON c.board_id = t.board_id AND c.id = t.status
      WHERE t.board_id = ? ORDER BY c.position, t.position
    `).all(boardID).map(itemFromRow)
    return {
      boardID, mode, revision: session.revision, backlog: parseBacklog({ version: 2, categories, items }),
      updatedAt: this.updatedAt(boardID),
    }
  }

  private updatedAt(boardID: string): Record<string, number> {
    const rows = this.db.query<{ id: string; updatedAt: number }, [string]>(
      "SELECT id, updated_at AS updatedAt FROM tasks WHERE board_id = ?",
    ).all(boardID)
    return Object.fromEntries(rows.map(({ id, updatedAt }) => [id, updatedAt]))
  }

  read(boardID: string): Snapshot {
    this.touch(boardID)
    return this.db.transaction(() => this.snapshot(boardID))()
  }

  update(scope: SessionScope, update: (backlog: Backlog) => Backlog, expectedRevision?: number): Snapshot {
    return this.db.transaction(() => {
      if (scope.settingsRevision !== undefined) {
        const global = this.db.query<{ revision: number }, [string]>("SELECT revision FROM project_settings WHERE project_id = ?").get(GLOBAL_SETTINGS_ID)?.revision ?? 0
        const project = this.db.query<{ revision: number }, [string]>("SELECT revision FROM project_settings WHERE project_id = ?").get(scope.projectID)?.revision ?? 0
        if (global !== scope.settingsRevision.global || project !== scope.settingsRevision.project) {
          throw new Error("Backlog settings changed. Refresh and try again.")
        }
      }
      if (this.mode(scope.sessionID, scope.defaultMode) !== scope.mode) {
        throw new Error("The backlog scope changed. Refresh and try again.")
      }
      const previous = this.snapshot(scope.boardID)
      if (expectedRevision !== undefined && previous.revision !== expectedRevision) {
        throw new Error("The backlog changed while this dialog was open. Refresh and try again.")
      }
      const backlog = parseBacklog(update(previous.backlog))
      validateLimits(backlog)
      if (scope.taskDetail === "lightweight") {
        const existing = new Set(previous.backlog.items.map(({ id }) => id))
        for (const item of backlog.items) {
          if (!existing.has(item.id)) parseLightweightNotes(item.notes)
        }
      }
      const revision = previous.revision + 1
      const now = Date.now()
      this.db.query(`
        INSERT INTO backlogs(id, project_id, directory, title, mode, revision, updated_at, last_accessed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET project_id = excluded.project_id, directory = excluded.directory,
          title = excluded.title, revision = excluded.revision, updated_at = excluded.updated_at, last_accessed_at = excluded.last_accessed_at
      `).run(scope.boardID, scope.projectID, scope.directory, scope.title.slice(0, LIMITS.title), scope.mode, revision, now, now)
      const categoryInsert = this.db.query(`
        INSERT INTO categories(board_id, id, title, color, icon, position) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(board_id, id) DO UPDATE SET title = excluded.title, color = excluded.color,
          icon = excluded.icon, position = excluded.position
        WHERE categories.title IS NOT excluded.title OR categories.color IS NOT excluded.color
          OR categories.icon IS NOT excluded.icon OR categories.position IS NOT excluded.position
      `)
      backlog.categories.forEach((category, position) => {
        categoryInsert.run(scope.boardID, category.id, category.title, category.color ?? null, category.icon ?? null, position)
      })
      const taskIDs = new Set(backlog.items.map(({ id }) => id))
      const taskDelete = this.db.query("DELETE FROM tasks WHERE board_id = ? AND id = ?")
      for (const item of previous.backlog.items) {
        if (!taskIDs.has(item.id)) taskDelete.run(scope.boardID, item.id)
      }
      const taskInsert = this.db.query(`
        INSERT INTO tasks(board_id, id, title, notes, status, position, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(board_id, id) DO UPDATE SET title = excluded.title, notes = excluded.notes,
          status = excluded.status, position = excluded.position,
          updated_at = CASE WHEN tasks.title IS NOT excluded.title OR tasks.notes IS NOT excluded.notes
            OR tasks.status IS NOT excluded.status THEN excluded.updated_at ELSE tasks.updated_at END
        WHERE tasks.title IS NOT excluded.title OR tasks.notes IS NOT excluded.notes
          OR tasks.status IS NOT excluded.status OR tasks.position IS NOT excluded.position
      `)
      backlog.items.forEach((item, position) => {
        taskInsert.run(scope.boardID, item.id, item.title, item.notes ?? null, item.status, position, now)
      })
      const categoryIDs = new Set(backlog.categories.map(({ id }) => id))
      const categoryDelete = this.db.query("DELETE FROM categories WHERE board_id = ? AND id = ?")
      for (const category of previous.backlog.categories) {
        if (!categoryIDs.has(category.id)) categoryDelete.run(scope.boardID, category.id)
      }
      return { boardID: scope.boardID, mode: scope.mode, revision, backlog }
    }).immediate()
  }

  list(boardID: string, options: PageOptions = {}): BacklogPage {
    const mode: ScopeMode = boardID.startsWith("project:") ? "project" : "session"
    const offset = pageInteger(options.offset, 0, Number.MAX_SAFE_INTEGER)
    const limit = pageInteger(options.limit, 20, LIMITS.page)
    if (limit === 0) throw new Error("limit must be at least 1")
    this.touch(boardID)
    return this.db.transaction(() => {
      const session = this.db.query<{ revision: number }, [string]>("SELECT revision FROM backlogs WHERE id = ?").get(boardID)
      const categories = session ? this.db.query<CategoryRow, [string]>(
        "SELECT id, title, color, icon FROM categories WHERE board_id = ? ORDER BY position",
      ).all(boardID).map((row) => ({
        id: row.id, title: row.title,
        ...(row.color === null ? {} : { color: row.color }),
        ...(row.icon === null ? {} : { icon: row.icon }),
      })) as Category[] : EMPTY_BACKLOG.categories
      if (options.category !== undefined && !categories.some(({ id }) => id === options.category)) {
        throw new Error("category must identify a category in the selected backlog")
      }
      const counts: Record<string, number> = Object.fromEntries(categories.map(({ id }) => [id, 0]))
      for (const row of this.db.query<{ status: string; count: number }, [string]>(
        "SELECT status, COUNT(*) AS count FROM tasks WHERE board_id = ? GROUP BY status",
      ).all(boardID)) counts[row.status] = row.count
      const where = ["t.board_id = ?"]
      const params: (string | number)[] = [boardID]
      if (options.category !== undefined) { where.push("t.status = ?"); params.push(options.category) }
      if (options.activeOnly) where.push("t.status NOT IN ('done', 'cancelled')")
      if (options.query?.trim()) {
        where.push("(instr(lower(t.title), lower(?)) > 0 OR instr(lower(coalesce(t.notes, '')), lower(?)) > 0 OR instr(lower(t.id), lower(?)) > 0)")
        params.push(options.query.trim(), options.query.trim(), options.query.trim())
      }
      const condition = where.join(" AND ")
      const total = this.db.query<{ count: number }, (string | number)[]>(`SELECT COUNT(*) AS count FROM tasks t WHERE ${condition}`).get(...params)?.count ?? 0
      const notes = options.includeNotes ? "substr(t.notes, 1, 512) AS notes" : "NULL AS notes"
      // Balanced pages rank tasks inside each category first, so a short limit cannot
      // starve the categories that come last.
      const items = options.balanced
        ? this.db.query<ItemRow, (string | number)[]>(`
            WITH ranked AS (
              SELECT t.id, t.title, ${notes}, t.status, c.position AS category_position,
                ROW_NUMBER() OVER (PARTITION BY t.status ORDER BY t.position) AS rank
              FROM tasks t
              JOIN categories c ON c.board_id = t.board_id AND c.id = t.status
              WHERE ${condition}
            )
            SELECT id, title, notes, status FROM ranked ORDER BY rank, category_position LIMIT ? OFFSET ?
          `).all(...params, limit, offset).map(itemFromRow)
        : this.db.query<ItemRow, (string | number)[]>(`
            SELECT t.id, t.title, ${notes}, t.status FROM tasks t
            JOIN categories c ON c.board_id = t.board_id AND c.id = t.status
            WHERE ${condition} ORDER BY c.position, t.position LIMIT ? OFFSET ?
          `).all(...params, limit, offset).map(itemFromRow)
      const listed = new Set(items.map(({ id }) => id))
      const updatedAt = Object.fromEntries(Object.entries(this.updatedAt(boardID)).filter(([id]) => listed.has(id)))
      return { boardID, mode, revision: session?.revision ?? 0, categories, counts, items, updatedAt, total, offset, limit }
    })()
  }

  sessions(projectID: string, offset = 0, limit = 20): { items: StoredSession[]; total: number } {
    pageInteger(offset, 0, Number.MAX_SAFE_INTEGER)
    pageInteger(limit, 20, LIMITS.page)
    if (limit === 0) throw new Error("limit must be at least 1")
    return this.db.transaction(() => ({
      total: this.db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM backlogs WHERE project_id = ?").get(projectID)?.count ?? 0,
      items: this.db.query<StoredSession, [string, number, number]>(`
        SELECT s.id AS boardID, s.mode, s.project_id AS projectID, s.directory, s.title,
          s.updated_at AS updatedAt, (SELECT COUNT(*) FROM tasks t WHERE t.board_id = s.id) AS tasks
        FROM backlogs s WHERE s.project_id = ? ORDER BY s.updated_at DESC, s.id LIMIT ? OFFSET ?
      `).all(projectID, limit, offset),
    }))()
  }

  belongsToProject(boardID: string, projectID: string): boolean {
    return this.db.query<{ id: string }, [string, string]>("SELECT id FROM backlogs WHERE id = ? AND project_id = ?").get(boardID, projectID) !== null
  }

  close(): void { this.db.close() }
}
