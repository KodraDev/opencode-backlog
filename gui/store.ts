import { parseBacklog } from "./backlog"
import type { Backlog } from "./backlog"

const RPC_ID = "kodradev.backlog"
const RETRY_MIN_SECONDS = 2
const RETRY_LIMIT = 5
const CACHED_BOARDS = 20
const HISTORY_PAGE = 50
const HISTORY_LIMIT = 200

export type ScopeMode = "session" | "project"
export type TaskDetail = "lightweight" | "detailed"

// Wire shapes of the server part's RPC. src/session-store.ts and src/settings.ts own them, but
// they import server-only modules that this folder cannot load.
export interface Snapshot {
  boardID: string
  mode: ScopeMode
  revision: number
  backlog: Backlog
  updatedAt?: Record<string, number>
}

export interface StoredBacklog {
  boardID: string
  mode: ScopeMode
  title: string
  updatedAt: number
  tasks: number
}

interface BacklogSettings {
  defaultMode: ScopeMode
  retentionDays: number
  taskDetail: TaskDetail
}

interface SettingsSnapshot {
  projectID: string
  project: { revision: number; settings: BacklogSettings }
}

/** The session an operation started from. Capture it before opening a menu or dialog. */
export interface Target {
  sessionID: string
  directory: string
  server: string
}

export interface Board {
  status: "loading" | "ready" | "error"
  snapshot?: Snapshot
  error?: string
}

export type Store = ReturnType<typeof createStore>

const LOADING: Board = Object.freeze({ status: "loading" })

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

export function createStore(ctx: WindowContext) {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Toast = ctx.GetService("Toast")
  const I18n = ctx.GetService("I18n")

  // Fired after every visible change; panel memos include its version.
  const changed = ctx.CreateSignal()
  const boards = new Map<string, Board>()
  let target: Target | undefined
  let history: { boardID: string; title: string } | undefined
  let attempt = 0
  let failures = 0
  let retry: TaskHandle | undefined
  let queue: Promise<unknown> = Promise.resolve()

  function boardKey(owner: Target): string {
    return `${owner.server}\n${owner.sessionID}\n${history?.boardID ?? ""}`
  }

  function setBoard(key: string, board: Board): void {
    boards.delete(key)
    boards.set(key, board)
    if (boards.size > CACHED_BOARDS) {
      const oldest = boards.keys().next().value
      if (oldest !== undefined) boards.delete(oldest)
    }
    changed.Fire()
  }

  function cancelRetry(): void {
    if (retry !== undefined) task.cancel(retry)
    retry = undefined
  }

  async function call<T>(owner: Target, method: string, input: Record<string, unknown>): Promise<T> {
    const response = await Server.RpcAsync(RPC_ID, method, input, { server: owner.server, directory: owner.directory })
    const body = response.json
    if (!response.ok) throw new Error(body?.message || response.error || I18n.T("error.request"))
    // The HTTP endpoint wraps a method's result in `output`.
    return (body !== null && typeof body === "object" && "output" in body ? body.output : body) as T
  }

  async function read(owner: Target, historyBoardID?: string): Promise<Snapshot> {
    const snapshot = await call<Snapshot>(owner, "read", {
      sessionID: owner.sessionID,
      ...(historyBoardID === undefined ? {} : { historyBoardID }),
    })
    return { ...snapshot, backlog: parseBacklog(snapshot.backlog) }
  }

  async function load(): Promise<void> {
    const owner = target
    if (!owner) return
    cancelRetry()
    const current = ++attempt
    const key = boardKey(owner)
    if (!boards.has(key)) setBoard(key, LOADING)
    try {
      const snapshot = await read(owner, history?.boardID)
      if (current !== attempt) return
      failures = 0
      const shown = boards.get(key)
      const unchanged = shown?.status === "ready" && shown.snapshot?.updatedAt !== undefined
        && shown.snapshot.boardID === snapshot.boardID && shown.snapshot.revision === snapshot.revision
      if (!unchanged) setBoard(key, { status: "ready", snapshot })
    } catch (cause) {
      if (current !== attempt) return
      setBoard(key, { ...boards.get(key), status: "error", error: message(cause) })
      // A session that is still synchronizing fails its first reads. Back off, then leave it to Retry.
      if (failures < RETRY_LIMIT) {
        retry = task.delay(RETRY_MIN_SECONDS * 2 ** failures, () => { retry = undefined; void load() })
        failures += 1
      }
    }
  }

  function reload(): void {
    failures = 0
    void load()
  }

  function attach(session: Session | null | undefined): void {
    if (!session || !session.id) {
      if (!target) return
      target = undefined
      history = undefined
      attempt += 1
      cancelRetry()
      changed.Fire()
      return
    }
    if (target?.sessionID === session.id && target.directory === session.directory && target.server === session.serverId) return
    target = { sessionID: session.id, directory: session.directory, server: session.serverId }
    history = undefined
    reload()
  }

  /**
   * Applies an edit to fresh data. Menus and dialogs can stay open while the agent works, so the
   * edit names tasks by ID, and it is refused if the session now uses another backlog.
   */
  function edit(owner: Target, boardID: string, update: (backlog: Backlog) => Backlog): Promise<void> {
    const run = async () => {
      const fresh = await read(owner)
      if (fresh.boardID !== boardID) throw new Error(I18n.T("error.scopeChanged"))
      const saved = await call<Snapshot>(owner, "replace", {
        sessionID: owner.sessionID, expectedBoardID: boardID, revision: fresh.revision, backlog: update(fresh.backlog),
      })
      if (target?.sessionID !== owner.sessionID || target.server !== owner.server || history) return
      // A read that started before this write would bring the old tasks back.
      attempt += 1
      setBoard(boardKey(owner), { status: "ready", snapshot: { ...saved, backlog: parseBacklog(saved.backlog) } })
      // The write's answer has no timestamps.
      void load()
    }
    // One write at a time: each one needs the revision the previous one produced.
    const result = queue.then(run)
    queue = result.catch(() => undefined)
    return result
  }

  /** Runs a user operation and reports its failure. */
  async function attemptTo(operation: () => Promise<void>): Promise<boolean> {
    try {
      await operation()
      return true
    } catch (cause) {
      Toast.Error(I18n.T("error.title"), message(cause))
      reload()
      return false
    }
  }

  async function storedBacklogs(owner: Target): Promise<StoredBacklog[]> {
    const items: StoredBacklog[] = []
    while (items.length < HISTORY_LIMIT) {
      const page = await call<{ items: StoredBacklog[]; total: number }>(owner, "sessions", { offset: items.length, limit: HISTORY_PAGE })
      items.push(...page.items)
      if (page.items.length === 0 || items.length >= page.total) break
    }
    return items
  }

  async function setTaskDetail(owner: Target, taskDetail: TaskDetail): Promise<void> {
    const { projectID, project } = await call<SettingsSnapshot>(owner, "settings", {})
    await call(owner, "setSettings", {
      expectedProjectID: projectID, scope: "project", revision: project.revision, settings: { ...project.settings, taskDetail },
    })
  }

  Sessions.RoutedChanged.Connect(attach)
  // The routed session can appear, or move to another folder, without a route change.
  Sessions.Changed.Connect((session) => {
    if (session.id === Sessions.Routed()?.id) attach(Sessions.Routed())
  })
  Server.Connected.Connect((connected) => { if (connected) reload() })
  Server.OnEvent(`rpc.${RPC_ID}.`).Connect((event) => {
    if (!target || event.serverId !== target.server) return
    if (event.type === `rpc.${RPC_ID}.updated`) {
      const shown = boards.get(boardKey(target))?.snapshot
      const relevant = event.data?.sessionID === target.sessionID || event.data?.boardID === shown?.boardID
      if (!relevant || (shown?.updatedAt !== undefined && shown.boardID === event.data?.boardID && shown.revision === event.data?.revision)) return
    }
    reload()
  })
  ctx.Disposing.Connect(cancelRetry)
  attach(Sessions.Routed())

  return {
    changed,
    reload,
    edit,
    attemptTo,
    storedBacklogs,
    target: () => target,
    history: () => history,
    /** What the panel shows for a session. Synchronous and cached: safe in a render. */
    board(sessionID: string): Board {
      return target?.sessionID === sessionID ? boards.get(boardKey(target)) ?? LOADING : LOADING
    },
    showHistory(boardID: string, title: string): void {
      history = { boardID, title }
      changed.Fire()
      reload()
    },
    closeHistory(): void {
      history = undefined
      changed.Fire()
      reload()
    },
    async taskDetail(owner: Target): Promise<TaskDetail> {
      return (await call<SettingsSnapshot>(owner, "settings", {})).project.settings.taskDetail
    },
    setTaskDetail,
    async setMode(owner: Target, mode: ScopeMode | "default"): Promise<ScopeMode> {
      const result = await call<{ mode: ScopeMode }>(owner, "setMode", { sessionID: owner.sessionID, mode })
      reload()
      return result.mode
    },
    async exportMarkdown(owner: Target): Promise<{ path: string; tasks: number }> {
      return call(owner, "export", {
        sessionID: owner.sessionID,
        ...(history === undefined ? {} : { historyBoardID: history.boardID }),
      })
    },
  }
}
