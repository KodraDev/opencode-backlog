import { randomUUID } from "node:crypto"
import { Plugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, onMount, Show, untrack } from "solid-js"
import {
  addCategory,
  CATEGORY_COLORS,
  CATEGORY_ICONS,
  CATEGORY_PRESETS,
  moveItem,
  moveCategory,
  purgeCategory,
  removeCategory,
  renameCategory,
  setCategoryColor,
  setCategoryIcon,
  type Backlog,
  type BacklogItem,
  type Category,
  type CategoryColor,
  type CategoryIcon,
  type Status,
} from "./backlog.js"
import { cleanStorage, exportBacklog, listBacklog, listSessions, readBacklog, readSettings, readStorage, saveSettings, sessionAccess, updateBacklog, type BacklogAccess, type SettingsAccess } from "./ui-client.js"
import { SessionBacklog } from "./session-rpc.js"
import type { BacklogPage } from "./session-store.js"
import { LIGHTWEIGHT_NOTES_MAX, parseLightweightNotes, parseRetentionDays, type BacklogSettings, type SettingsScope, type TaskDetail } from "./settings.js"

const pinned = new WeakMap<Plugin.Context, BacklogAccess>()
const BACKLOG_PANEL = "kodradev.backlog.tasks"
// Mirrors the host's SESSION_PANEL_SPLIT_MIN_WIDTH (preferred session width 64 + minimum pane width 44).
const PANEL_SPLIT_MIN_WIDTH = 108
const FALLBACK_REFRESH_MS = 120_000
const RETRY_MIN_MS = 2_000
const RETRY_MAX_MS = 30_000
const PREVIEW_LIMIT_DEFAULT = 8
const PREVIEW_LIMIT_MAX = 50

// Per-terminal display preferences, persisted by the TUI and synced across its instances.
interface Preferences {
  previewLimit: number
  collapsed: string[]
}
let preferences: Preferences | undefined
let updatePreferences: ((mutation: (draft: Preferences) => void) => Promise<void>) | undefined

function previewLimit(): number {
  const value = preferences?.previewLimit
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= PREVIEW_LIMIT_MAX ? value : PREVIEW_LIMIT_DEFAULT
}

function isCollapsed(categoryID: string): boolean {
  return preferences?.collapsed?.includes(categoryID) ?? false
}

function toggleCollapsed(categoryID: string): void {
  void updatePreferences?.((draft) => {
    const collapsed = Array.isArray(draft.collapsed) ? draft.collapsed : []
    draft.collapsed = collapsed.includes(categoryID) ? collapsed.filter((id) => id !== categoryID) : [...collapsed, categoryID]
  }).catch((error) => console.warn("Could not save backlog display preferences", error))
}

function pinContext(context: Plugin.Context, access: BacklogAccess): Plugin.Context {
  // Keep live theme/location getters while capturing only the backlog access.
  const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(context)) as Plugin.Context
  pinned.set(copy, access)
  return copy
}

type BrowseAction = "details" | "status" | "reorder" | "edit" | "delete"

function categoryTitle(categories: readonly Category[], status: Status): string {
  return categories.find((category) => category.id === status)?.title ?? status
}

function categoryColorName(category: Category): CategoryColor {
  return category.color ?? CATEGORY_PRESETS[category.id]?.color ?? "info"
}

function categoryColor(context: Plugin.Context, category: Category) {
  const name = categoryColorName(category)
  if (name === "default") return context.theme.text.base
  if (name === "subdued") return context.theme.text.muted
  return context.theme.text.feedback[name].base
}

function categoryIconName(category: Category): CategoryIcon {
  return category.icon ?? CATEGORY_PRESETS[category.id]?.icon ?? "circle"
}

function categoryIcon(category: Category): string {
  const icon = categoryIconName(category)
  if (icon === "circle") return "○"
  if (icon === "dot") return "●"
  if (icon === "check") return "✓"
  if (icon === "cross") return "×"
  if (icon === "pause") return "‖"
  if (icon === "diamond") return "◆"
  return ""
}

function BacklogView(props: { context: Plugin.Context; sessionID: string; showCommandHints?: boolean }) {
  const theme = () => props.context.theme
  const client = props.context.client.rpc(SessionBacklog)
  const controller = new AbortController()
  const [snapshot, { refetch }] = createResource(
    () => ({ sessionID: props.sessionID, limit: previewLimit() }),
    async ({ sessionID, limit }): Promise<{ page?: BacklogPage; error?: string }> => {
      try {
        return { page: await listBacklog(sessionAccess(props.context, sessionID), { activeOnly: true, balanced: true, limit }, controller.signal) }
      } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
      }
    },
  )
  const page = () => snapshot()?.page
  const unsubscribe = client.events.on("updated", (event) => {
    if (event.data.sessionID === props.sessionID || event.data.boardID === snapshot.latest?.page?.boardID) void refetch()
  }, { signal: controller.signal })
  const unsubscribeSettings = client.events.on("settingsUpdated", () => { void refetch() }, { signal: controller.signal })
  const unsubscribeStorage = client.events.on("storageUpdated", () => { void refetch() }, { signal: controller.signal })
  // Server events drive updates; this slow fallback only covers events missed during a reconnect.
  const timer = setInterval(() => { void refetch() }, FALLBACK_REFRESH_MS)
  // A session that is not synchronized yet fails the first load. Retry with backoff instead of
  // waiting for the fallback refresh.
  let retryDelay = RETRY_MIN_MS
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  createEffect(() => {
    clearTimeout(retryTimer)
    if (!snapshot()?.error) { retryDelay = RETRY_MIN_MS; return }
    retryTimer = setTimeout(() => { void refetch() }, retryDelay)
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS)
  })
  onCleanup(() => { clearInterval(timer); clearTimeout(retryTimer); controller.abort(); unsubscribe(); unsubscribeSettings(); unsubscribeStorage() })
  const error = () => snapshot()?.error
  const open = async (item: BacklogItem) => {
    try {
      const access = sessionAccess(props.context, props.sessionID)
      const backlog = await readBacklog(access)
      const current = backlog.items.find((candidate) => candidate.id === item.id)
      if (!current) throw new Error("This task no longer exists")
      showTaskDetails(pinContext(props.context, access), current, backlog.categories, access.snapshot?.updatedAt?.[current.id])
    } catch (cause) {
      props.context.ui.toast.show({ message: cause instanceof Error ? cause.message : String(cause), variant: "error" })
    }
  }
  const perform = async (operation: (context: Plugin.Context) => Promise<void>) => {
    try {
      await operation(pinContext(props.context, sessionAccess(props.context, props.sessionID)))
    } catch (cause) {
      props.context.ui.toast.show({ message: cause instanceof Error ? cause.message : String(cause), variant: "error" })
    }
  }

  return (
    <box paddingTop={1} paddingBottom={1} gap={1}>
      <box flexDirection="row" flexWrap="wrap" justifyContent="space-between" gap={1}>
        <text fg={theme().text.base} flexShrink={0} wrapMode="none"><b>Backlog</b></text>
        <ActionControl context={props.context} label="Settings" run={() => perform(manageSettings)} />
      </box>
      <box flexDirection="row" flexWrap="wrap" gap={2}>
        <ActionControl context={props.context} variant="button" label="Add" run={() => perform(addBacklogItem)} />
        <ActionControl context={props.context} variant="button" label="Browse" run={() => perform(browseBacklog)} />
        <ActionControl context={props.context} variant="button" label="Reorder" run={() => perform(reorderBacklogItem)} />
      </box>
      <Show when={page()}>
        <box flexDirection="row" flexWrap="wrap" gap={2}>
          <text fg={theme().text.muted}>{page()?.mode === "project" ? "Shared project" : "Only this session"}</text>
          <ActionControl context={props.context} label="Change scope" run={() => perform(chooseScope)} />
        </box>
      </Show>
      <Show when={snapshot.loading && !page()}><text fg={theme().text.muted}>Loading tasks…</text></Show>
      <Show when={error()}>
        {(message) => (
          <box flexDirection="row" flexWrap="wrap" gap={1}>
            <text fg={theme().text.feedback.error.base} wrapMode="word">{message()}</text>
            <ActionControl context={props.context} label="Retry" run={() => { void refetch() }} />
          </box>
        )}
      </Show>
      <Show when={!error() && page()?.total === 0}>
        <text fg={theme().text.muted}>No pending tasks</text>
      </Show>
      <For each={page()?.categories.filter((category) => (page()?.items.some((item) => item.status === category.id) ?? false) || (category.id !== "done" && category.id !== "cancelled" && (page()?.counts[category.id] ?? 0) > 0)) ?? []}>
        {(category) => {
          const items = createMemo(() => page()?.items.filter((item) => item.status === category.id) ?? [])
          const count = () => page()?.counts[category.id] ?? items().length
          const hidden = () => Math.max(0, count() - items().length)
          const color = () => categoryColor(props.context, category)
          const collapsed = () => isCollapsed(category.id)
          return (
            <box>
              <text fg={color()} onMouseUp={() => toggleCollapsed(category.id)}>
                {collapsed() ? "▸" : "▾"} <b>{category.title}</b> ({count()})
              </text>
              <For each={collapsed() ? [] : items()}>
                {(item) => (
                  <box
                    flexDirection="row"
                    gap={1}
                    minWidth={0}
                    onMouseUp={() => open(item)}
                  >
                    <Show when={categoryIcon(category)}>
                      {(icon) => <text fg={color()} flexShrink={0}>{icon()}</text>}
                    </Show>
                    <text fg={categoryColorName(category) === "subdued" ? theme().text.base : color()} wrapMode="none" truncate flexGrow={1} minWidth={0}>
                      {item.title}
                    </text>
                  </box>
                )}
              </For>
              <Show when={!collapsed() && hidden() > 0}>
                <box flexDirection="row" flexWrap="wrap" gap={1}>
                  <text fg={theme().text.muted}>+{hidden()} more ·</text>
                  <ActionControl context={props.context} label={props.showCommandHints === false ? "browse all" : "/session-tasks"} run={() => perform(browseBacklog)} />
                </box>
              </Show>
            </box>
          )
        }}
      </For>
      <Show when={(page()?.counts.done ?? 0) > 0}>
        <box flexDirection="row" flexWrap="wrap" gap={1}>
          <text fg={categoryColor(props.context, page()?.categories.find(({ id }) => id === "done") ?? { id: "done", title: "Done" })}>
            ✓ {page()?.counts.done} completed ·
          </text>
          <ActionControl context={props.context} label={props.showCommandHints === false ? "browse all" : "/session-tasks"} run={() => perform(browseBacklog)} />
        </box>
      </Show>
    </box>
  )
}

function BacklogPanel(props: { context: Plugin.Context; panel: PanelInput }) {
  // The host forces fullscreen below its split width and ignores toggleFullscreen there.
  // In fullscreen, panel.width is the whole session area, so it tells whether a split fits.
  const canToggle = () => props.panel.presentation === "panel" || props.panel.width >= PANEL_SPLIT_MIN_WIDTH
  props.context.keymap.layer(() => ({
    commands: [
      { bind: "f", title: "Toggle backlog fullscreen", group: "Backlog", enabled: canToggle, run: props.panel.toggleFullscreen },
      { bind: "b", title: "Browse backlog tasks", group: "Backlog", run: () => props.context.keymap.dispatch("kodradev.backlog.browse") },
      { bind: "n", title: "Add backlog task", group: "Backlog", run: () => props.context.keymap.dispatch("kodradev.backlog.add") },
      { bind: "r", title: "Reorder backlog task", group: "Backlog", run: () => props.context.keymap.dispatch("kodradev.backlog.reorder") },
    ],
  }))

  return (
    <box height="100%" minHeight={0} padding={1} gap={1}>
      <Show when={canToggle()}>
        <box flexDirection="row" justifyContent="flex-end" gap={2} flexShrink={0}>
          <ActionControl context={props.context} label={props.panel.presentation === "fullscreen" ? "Restore" : "Fullscreen"} run={props.panel.toggleFullscreen} />
        </box>
      </Show>
      <scrollbox flexGrow={1} minHeight={0} horizontalScrollbarOptions={{ visible: false }}>
        <BacklogView context={props.context} sessionID={props.panel.sessionID} showCommandHints={false} />
      </scrollbox>
      <text fg={props.context.theme.text.muted} wrapMode="word" flexShrink={0}>
        {canToggle() ? "n add · b browse · r reorder · f fullscreen" : "n add · b browse · r reorder"}
      </text>
    </box>
  )
}

function updatedLabel(updatedAt: number | undefined): string | undefined {
  // Rows from before per-task timestamps report 0; there is nothing meaningful to show.
  if (!updatedAt) return undefined
  return `Updated: ${new Date(updatedAt).toLocaleString()}`
}

function taskDetails(item: BacklogItem, categories: readonly Category[], updatedAt?: number): string {
  const updated = updatedLabel(updatedAt)
  return [`Category: ${categoryTitle(categories, item.status)}`, `ID: ${item.id}`, ...(updated ? [updated] : []), "", item.notes ?? "No notes"].join("\n")
}

function ActionControl(props: {
  context: Plugin.Context
  variant?: "button" | "text"
  shortcut?: string
  label: string
  danger?: boolean
  run: () => void | Promise<void>
}) {
  const [hovered, setHovered] = createSignal(false)
  const button = () => props.variant === "button"
  return (
    <text
      fg={props.danger ? props.context.theme.text.feedback.error.base : button() || hovered() ? props.context.theme.text.base : props.context.theme.text.muted}
      bg={button() ? hovered() ? props.context.theme.background.raised.max : props.context.theme.background.raised.high : "transparent"}
      flexShrink={0}
      wrapMode="none"
      onMouseOver={() => setHovered(true)}
      onMouseOut={() => setHovered(false)}
      onMouseUp={props.run}
    >
      {button() ? " " : ""}<b>{props.shortcut ? `${props.shortcut} ` : ""}{props.label}</b>{button() ? " " : ""}
    </text>
  )
}

function TaskDetailsDialog(props: { context: Plugin.Context; item: BacklogItem; categories: readonly Category[]; updatedAt?: number | undefined }) {
  const category = () => props.categories.find(({ id }) => id === props.item.status) ?? { id: props.item.status, title: props.item.status }
  const run = (operation: () => Promise<void>) => {
    props.context.ui.dialog.clear()
    void operation().catch((cause) =>
      props.context.ui.toast.show({
        message: cause instanceof Error ? cause.message : String(cause),
        variant: "error",
      }),
    )
  }
  const changeStatus = () => run(() => changeTaskStatus(props.context, props.item))
  const reorder = () => run(() => reorderTask(props.context, props.item))
  const edit = () => run(() => editBacklogItem(props.context, props.item))
  const remove = () => run(() => removeBacklogItem(props.context, props.item))

  onMount(() => props.context.ui.dialog.set({ size: "medium" }))
  props.context.keymap.layer(() => ({
    mode: "modal",
    priority: 100,
    commands: [
      { bind: "c", title: "Change backlog task status", group: "Backlog", run: changeStatus },
      { bind: "r", title: "Reorder backlog task", group: "Backlog", run: reorder },
      { bind: "e", title: "Edit backlog task", group: "Backlog", run: edit },
      { bind: "d", title: "Delete backlog task", group: "Backlog", run: remove },
    ],
  }))

  return (
    <box paddingLeft={2} paddingRight={2} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={2}>
        <text fg={props.context.theme.text.base} wrapMode="word" flexGrow={1}>
          <b>{props.item.title}</b>
        </text>
        <ActionControl context={props.context} label="esc" run={() => props.context.ui.dialog.clear()} />
      </box>
      <text fg={categoryColor(props.context, category())}>
        {categoryIcon(category())} <b>{category().title}</b>
      </text>
      <text fg={props.context.theme.text.muted} wrapMode="word">
        ID: {props.item.id}
      </text>
      <Show when={updatedLabel(props.updatedAt)}>
        {(label) => <text fg={props.context.theme.text.muted} wrapMode="word">{label()}</text>}
      </Show>
      <text fg={props.context.theme.text.base} wrapMode="word">
        {props.item.notes ?? "No notes"}
      </text>
      <box flexDirection="row" flexWrap="wrap" justifyContent="flex-end" gap={1} paddingBottom={1}>
        <ActionControl context={props.context} shortcut="c" label="status" run={changeStatus} />
        <ActionControl context={props.context} shortcut="r" label="reorder" run={reorder} />
        <ActionControl context={props.context} shortcut="e" label="edit" run={edit} />
        <ActionControl context={props.context} shortcut="d" label="delete" danger run={remove} />
      </box>
    </box>
  )
}

function showTaskDetails(context: Plugin.Context, item: BacklogItem, categories: readonly Category[], updatedAt?: number): void {
  context.ui.dialog.show(() => <TaskDetailsDialog context={context} item={item} categories={categories} updatedAt={updatedAt} />)
}

async function browseBacklog(context: Plugin.Context): Promise<void> {
  return browseBacklogWithState(context)
}

function backlogLocation(context: Plugin.Context): { directory: string; path: BacklogAccess } {
  const captured = pinned.get(context)
  if (captured) return { directory: captured.directory, path: captured }
  const route = context.ui.router.current()
  if (route.type !== "session") throw new Error("Open a session before using Backlog")
  const path = sessionAccess(context, route.sessionID)
  return { directory: path.directory, path }
}

async function addBacklogItem(context: Plugin.Context): Promise<void> {
  const { path } = backlogLocation(context)
  const settings = (await readSettings(path)).project.settings
  const title = await context.ui.dialog.prompt({
    title: "New backlog task",
    placeholder: "Task title",
  })
  if (!title?.trim()) return

  let notes = ""
  while (true) {
    const value = await context.ui.dialog.prompt({
      title: title.trim(),
      description: settings.taskDetail === "lightweight" ? `Short description · required, max ${LIGHTWEIGHT_NOTES_MAX} characters` : "Optional brief context",
      placeholder: settings.taskDetail === "lightweight" ? "One short sentence explaining the task" : "Leave empty for no notes",
      value: notes,
    })
    if (value === undefined) return
    notes = value.trim()
    try {
      if (settings.taskDetail === "lightweight") notes = parseLightweightNotes(notes)
      break
    } catch (cause) {
      context.ui.toast.show({ message: cause instanceof Error ? cause.message : String(cause), variant: "error" })
    }
  }

  let item: BacklogItem | undefined
  await updateBacklog(path, (current) => {
    const firstCategory = current.categories[0]
    if (!firstCategory) throw new Error("Add a backlog category before adding a task")
    item = {
      id: randomUUID(),
      title: title.trim(),
      ...(notes.trim() ? { notes: notes.trim() } : {}),
      status: firstCategory.id,
    }
    return {
      ...current,
      items: moveItem([...current.items, item], item.id, firstCategory.id, 0, current.categories),
    }
  })
  if (!item) throw new Error("Backlog update did not add a task")
  context.ui.toast.show({ message: `Added "${item.title}".`, variant: "success" })
}

async function changeTaskStatus(context: Plugin.Context, item: BacklogItem): Promise<void> {
  const { path } = backlogLocation(context)
  const backlog = await readBacklog(path)
  const status = await context.ui.dialog.select<Status>({
    title: `Change category: ${item.title}`,
    current: item.status,
    options: backlog.categories.map((category) => ({
      title: category.title,
      value: category.id,
      ...(category.id === item.status ? { description: "Current category" } : {}),
    })),
  })
  if (!status || status === item.status) return

  await updateBacklog(path, (current) => ({
    ...current,
    items: moveItem(current.items, item.id, status, undefined, current.categories),
  }))
  context.ui.toast.show({ message: `Moved "${item.title}" to ${categoryTitle(backlog.categories, status)}.`, variant: "success" })
}

async function refreshTask(path: BacklogAccess, id: string): Promise<void> {
  const backlog = await readBacklog(path)
  if (!backlog.items.some((candidate) => candidate.id === id)) throw new Error("This task no longer exists. Refresh the list.")
}

async function editBacklogItem(context: Plugin.Context, item: BacklogItem): Promise<void> {
  const title = await context.ui.dialog.prompt({
    title: "Edit backlog task",
    placeholder: "Task title",
    value: item.title,
  })
  if (!title?.trim()) return

  const notes = await context.ui.dialog.prompt({
    title: title.trim(),
    description: "Optional notes",
    placeholder: "Leave empty for no notes",
    value: item.notes ?? "",
  })
  if (notes === undefined) return

  const { path } = backlogLocation(context)
  // Prompts can stay open while the agent edits the backlog; write against fresh data.
  await refreshTask(path, item.id)
  await updateBacklog(path, (current) => ({
    ...current,
    items: current.items.map((candidate) => {
      if (candidate.id !== item.id) return candidate
      return {
        id: candidate.id,
        title: title.trim(),
        status: candidate.status,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      }
    }),
  }))
  context.ui.toast.show({ message: `Updated "${title.trim()}".`, variant: "success" })
}

async function removeBacklogItem(context: Plugin.Context, item: BacklogItem): Promise<void> {
  const confirmed = await context.ui.dialog.confirm({
    title: "Delete backlog task",
    message: item.title,
    label: { confirm: "Delete", cancel: "Cancel" },
  })
  if (!confirmed) return

  const { path } = backlogLocation(context)
  await refreshTask(path, item.id)
  await updateBacklog(path, (current) => ({
    ...current,
    items: current.items.filter((candidate) => candidate.id !== item.id),
  }))
  context.ui.toast.show({ message: `Deleted "${item.title}".`, variant: "success" })
}

async function purgeConfirmedCategory(path: BacklogAccess, status: Status, confirmedIDs: readonly string[]): Promise<void> {
  await updateBacklog(path, (current) => {
    const currentIDs = current.items.filter((item) => item.status === status).map((item) => item.id)
    const changed = currentIDs.length !== confirmedIDs.length || currentIDs.some((id) => !confirmedIDs.includes(id))
    if (changed) throw new Error("The category changed. Review its tasks and confirm the purge again.")
    return purgeCategory(current, status)
  })
}

async function purgeBacklogCategory(context: Plugin.Context): Promise<void> {
  const { path } = backlogLocation(context)
  const backlog = await readBacklog(path)
  const status = await context.ui.dialog.select<Status>({
    title: "Purge backlog category",
    placeholder: "Select a category",
    options: backlog.categories.map((category) => {
      const count = backlog.items.filter((item) => item.status === category.id).length
      return {
        title: category.title,
        value: category.id,
        description: `${count} ${count === 1 ? "task" : "tasks"}`,
      }
    }),
  })
  if (!status) return

  const category = backlog.categories.find((candidate) => candidate.id === status)
  if (!category) return
  const taskIDs = backlog.items.filter((item) => item.status === status).map((item) => item.id)
  const count = taskIDs.length
  const confirmed = await context.ui.dialog.confirm({
    title: `Purge ${category.title}`,
    message: `Permanently delete ${count} ${count === 1 ? "task" : "tasks"} from this category?`,
    label: { confirm: "Purge", cancel: "Cancel" },
  })
  if (!confirmed) return

  await purgeConfirmedCategory(path, status, taskIDs)
  context.ui.toast.show({
    message: `Purged ${count} ${count === 1 ? "task" : "tasks"} from ${category.title}.`,
    variant: "success",
  })
}

async function addBacklogCategory(context: Plugin.Context): Promise<void> {
  const title = await context.ui.dialog.prompt({
    title: "New backlog category",
    placeholder: "Category title",
  })
  if (!title?.trim()) return

  const suggestedID = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
  const id = await context.ui.dialog.prompt({
    title: title.trim(),
    description: "Stable category ID",
    placeholder: "Category ID",
    value: suggestedID,
  })
  if (!id?.trim()) return
  const preset = CATEGORY_PRESETS[id.trim()]

  const color = await context.ui.dialog.select<CategoryColor>({
    title: title.trim(),
    placeholder: "Category color",
    current: preset?.color ?? "info",
    options: CATEGORY_COLORS.map((value) => ({ title: value, value })),
  })
  if (!color) return

  const icon = await context.ui.dialog.select<CategoryIcon>({
    title: title.trim(),
    placeholder: "Category icon",
    current: preset?.icon ?? "circle",
    options: CATEGORY_ICONS.map((value) => ({
      title: `${categoryIcon({ id: "", title: "", icon: value }) || " "} ${value}`,
      value,
    })),
  })
  if (!icon) return

  const category: Category = { id: id.trim(), title: title.trim(), color, icon }
  const { path } = backlogLocation(context)
  await updateBacklog(path, (current) => addCategory(current, category))
  context.ui.toast.show({ message: `Added category "${category.title}".`, variant: "success" })
}

async function renameBacklogCategory(context: Plugin.Context, category: Category): Promise<void> {
  const title = await context.ui.dialog.prompt({
    title: "Rename backlog category",
    placeholder: "Category title",
    value: category.title,
  })
  if (!title?.trim() || title.trim() === category.title) return

  const { path } = backlogLocation(context)
  await updateBacklog(path, (current) => renameCategory(current, category.id, title.trim()))
  context.ui.toast.show({ message: `Renamed category to "${title.trim()}".`, variant: "success" })
}

async function colorBacklogCategory(context: Plugin.Context, category: Category): Promise<void> {
  const color = await context.ui.dialog.select<CategoryColor>({
    title: `Color: ${category.title}`,
    placeholder: "Category color",
    current: categoryColorName(category),
    options: CATEGORY_COLORS.map((value) => ({ title: value, value })),
  })
  if (!color || color === categoryColorName(category)) return

  const { path } = backlogLocation(context)
  await updateBacklog(path, (current) => setCategoryColor(current, category.id, color))
  context.ui.toast.show({ message: `Updated color for "${category.title}".`, variant: "success" })
}

async function iconBacklogCategory(context: Plugin.Context, category: Category): Promise<void> {
  const icon = await context.ui.dialog.select<CategoryIcon>({
    title: `Icon: ${category.title}`,
    placeholder: "Category icon",
    current: categoryIconName(category),
    options: CATEGORY_ICONS.map((value) => ({
      title: `${categoryIcon({ id: "", title: "", icon: value }) || " "} ${value}`,
      value,
    })),
  })
  if (!icon || icon === categoryIconName(category)) return

  const { path } = backlogLocation(context)
  await updateBacklog(path, (current) => setCategoryIcon(current, category.id, icon))
  context.ui.toast.show({ message: `Updated icon for "${category.title}".`, variant: "success" })
}

async function moveBacklogCategory(context: Plugin.Context, category: Category): Promise<void> {
  const { path } = backlogLocation(context)
  const backlog = await readBacklog(path)
  const position = await context.ui.dialog.select<number>({
    title: `Move ${category.title}`,
    placeholder: "Select a position",
    options: backlog.categories.map((candidate, index) => ({
      title: `${index + 1}. ${candidate.title}`,
      value: index,
      ...(candidate.id === category.id ? { description: "Current position" } : {}),
    })),
  })
  if (position === undefined || backlog.categories[position]?.id === category.id) return

  await updateBacklog(path, (current) => moveCategory(current, category.id, position))
  context.ui.toast.show({ message: `Moved category "${category.title}".`, variant: "success" })
}

async function deleteBacklogCategory(context: Plugin.Context, category: Category): Promise<void> {
  const confirmed = await context.ui.dialog.confirm({
    title: "Delete backlog category",
    message: category.title,
    label: { confirm: "Delete", cancel: "Cancel" },
  })
  if (!confirmed) return

  const { path } = backlogLocation(context)
  await updateBacklog(path, (current) => removeCategory(current, category.id))
  context.ui.toast.show({ message: `Deleted category "${category.title}".`, variant: "success" })
}

async function manageBacklogCategories(context: Plugin.Context): Promise<void> {
  const { path } = backlogLocation(context)
  const backlog = await readBacklog(path)
  let addSelection = `__add:${randomUUID()}`
  while (backlog.categories.some((category) => category.id === addSelection)) {
    addSelection = `__add:${randomUUID()}`
  }
  const selection = await context.ui.dialog.select({
    title: "Backlog categories",
    placeholder: "Add or select a category",
    options: [
      { title: "Add category", value: addSelection },
      ...backlog.categories.map((category) => ({
        title: category.title,
        value: category.id,
        description: `${category.id} - ${backlog.items.filter((item) => item.status === category.id).length} tasks`,
      })),
    ],
  })
  if (!selection) return
  if (selection === addSelection) return addBacklogCategory(context)

  const category = backlog.categories.find((candidate) => candidate.id === selection)
  if (!category) return
  const taskIDs = backlog.items.filter((item) => item.status === category.id).map((item) => item.id)
  const count = taskIDs.length
  const action = await context.ui.dialog.select<"rename" | "color" | "icon" | "move" | "purge" | "delete">({
    title: category.title,
    placeholder: "Select an action",
    options: [
      { title: "Rename", value: "rename" },
      { title: "Change color", value: "color" },
      { title: "Change icon", value: "icon" },
      { title: "Move", value: "move" },
      ...(count === 0
        ? [{ title: "Delete empty category", value: "delete" as const }]
        : [{ title: `Purge category and ${count} ${count === 1 ? "task" : "tasks"}`, value: "purge" as const }]),
    ],
  })
  if (action === "rename") return renameBacklogCategory(context, category)
  if (action === "color") return colorBacklogCategory(context, category)
  if (action === "icon") return iconBacklogCategory(context, category)
  if (action === "move") return moveBacklogCategory(context, category)
  if (action === "delete") return deleteBacklogCategory(context, category)
  if (action !== "purge") return

  const confirmed = await context.ui.dialog.confirm({
    title: `Purge ${category.title}`,
    message: `Permanently delete ${count} ${count === 1 ? "task" : "tasks"} from this category?`,
    label: { confirm: "Purge", cancel: "Cancel" },
  })
  if (!confirmed) return
  await purgeConfirmedCategory(path, category.id, taskIDs)
  context.ui.toast.show({ message: `Purged category "${category.title}".`, variant: "success" })
}

async function moveBacklogItem(context: Plugin.Context): Promise<void> {
  return browseBacklogWithState(context, "status")
}

async function reorderBacklogItem(context: Plugin.Context): Promise<void> {
  return browseBacklogWithState(context, "reorder")
}

async function reorderTask(context: Plugin.Context, item: BacklogItem): Promise<void> {
  const { path } = backlogLocation(context)
  const backlog = await readBacklog(path)
  const task = backlog.items.find((candidate) => candidate.id === item.id)
  if (!task) throw new Error("This task no longer exists. Refresh the list.")
  const items = backlog.items.filter((candidate) => candidate.status === task.status)
  const category = categoryTitle(backlog.categories, task.status)
  if (items.length < 2) {
    await context.ui.dialog.alert({ title: "Reorder task", message: `This is the only task in ${category}.` })
    return
  }
  const currentPosition = items.findIndex((candidate) => candidate.id === task.id) + 1
  let value = String(currentPosition)
  while (true) {
    const input = await context.ui.dialog.prompt({
      title: `Reorder: ${task.title}`,
      description: `Final position in ${category}: 1–${items.length}. Current: ${currentPosition}. Category stays unchanged.`,
      placeholder: `1–${items.length}`,
      value,
    })
    if (input === undefined) return
    value = input.trim()
    const position = Number(value)
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(position) || position < 1 || position > items.length) {
      context.ui.toast.show({ message: `Enter a whole-number position from 1 to ${items.length}.`, variant: "error" })
      continue
    }
    if (position === currentPosition) return
    await updateBacklog(path, (current) => ({
      ...current,
      items: moveItem(current.items, task.id, task.status, position - 1, current.categories),
    }))
    context.ui.toast.show({ message: `Moved "${task.title}" to position ${position} in ${category}.`, variant: "success" })
    return
  }
}

type BrowseRequest = { action: "add" | "purge" | "search" } | { action: BrowseAction; id: string }

async function browseBacklogWithState(
  context: Plugin.Context,
  action: BrowseAction = "details",
  readonly = false,
): Promise<void> {
  const { path } = backlogLocation(context)
  const captured = pinContext(context, path)
  let offset = 0
  let query = ""
  const next = `next:${randomUUID()}`
  const previous = `previous:${randomUUID()}`
  const clear = `clear:${randomUUID()}`
  const navigation = new Set([next, previous, clear])
  while (true) {
    const page = await listBacklog(path, { offset, limit: 20, ...(query ? { query } : {}) })
    if (page.total === 0) {
      await context.ui.dialog.alert({ title: "Backlog", message: query ? `No tasks match "${query}"` : "No tasks" })
      if (!query) return
      query = ""
      offset = 0
      continue
    }
    if (offset >= page.total) { offset = Math.floor((page.total - 1) / 20) * 20; continue }
    // Footer actions belong to this dialog only. Modifier bindings keep the
    // search field usable, and the request is consumed once per dialog.
    let request: BrowseRequest | undefined
    const finish = (value: BrowseRequest) => {
      request = value
      context.ui.dialog.clear()
    }
    const onTask = (taskAction: BrowseAction) => (value: string) => {
      if (navigation.has(value)) return
      finish({ action: taskAction, id: value })
    }
    const searchAction = { bind: "ctrl+f", title: "search all", selection: "none" as const, onTrigger: () => finish({ action: "search" }) }
    const selected = await context.ui.dialog.select<string>({
      title: `${readonly ? "Backlog history" : "Backlog"}${query ? ` · "${query}"` : ""} · ${offset + 1}–${offset + page.items.length} of ${page.total}`,
      placeholder: "Filter this page · ctrl+f searches notes and all pages",
      options: [
        ...page.items.map((item) => {
          const updated = page.updatedAt?.[item.id]
          return {
            title: item.title, value: item.id, category: categoryTitle(page.categories, item.status),
            ...(updated ? { footer: new Date(updated).toLocaleDateString() } : {}),
          }
        }),
        ...(query ? [{ title: "Clear search", value: clear }] : []),
        ...(offset > 0 ? [{ title: "Previous page", value: previous }] : []),
        ...(offset + page.items.length < page.total ? [{ title: "Next page", value: next }] : []),
      ],
      // No custom `search`: the host lists its results flat, which would drop the
      // grouping by category. The built-in filter keeps the groups; ctrl+f covers
      // notes and IDs through the server.
      actions: readonly ? [searchAction] : [
          searchAction,
          { bind: "ctrl+a", title: "new", selection: "none" as const, onTrigger: () => finish({ action: "add" }) },
          { bind: "ctrl+s", title: "status", onTrigger: onTask("status") },
          { bind: "ctrl+r", title: "reorder", onTrigger: onTask("reorder") },
          { bind: "ctrl+e", title: "edit", onTrigger: onTask("edit") },
          { bind: "ctrl+d", title: "delete", onTrigger: onTask("delete") },
          { bind: "ctrl+x", title: "purge", side: "right" as const, selection: "none" as const, onTrigger: () => finish({ action: "purge" }) },
        ],
    })
    const chosen: BrowseRequest | undefined = request
    if (chosen?.action === "search") {
      const value = await context.ui.dialog.prompt({
        title: "Search backlog", placeholder: "Title, notes, or ID", value: query,
        description: "Searches every task in this backlog. Leave empty to show all tasks.",
      })
      if (value !== undefined) { query = value.trim().slice(0, 240); offset = 0 }
      continue
    }
    if (chosen && !("id" in chosen)) return chosen.action === "add" ? addBacklogItem(captured) : purgeBacklogCategory(captured)
    const id = chosen ? chosen.id : selected
    if (!id) return
    if (id === clear) { query = ""; offset = 0; continue }
    if (id === next) { offset += 20; continue }
    if (id === previous) { offset = Math.max(0, offset - 20); continue }
    const backlog = await readBacklog(path)
    const item = backlog.items.find((candidate) => candidate.id === id)
    if (!item) throw new Error("This task no longer exists. Refresh the list.")
    const updatedAt = path.snapshot?.updatedAt?.[item.id]
    if (readonly) {
      await context.ui.dialog.alert({ title: item.title, message: taskDetails(item, backlog.categories, updatedAt) })
      continue
    }
    const selectedAction = chosen ? chosen.action : action
    if (selectedAction === "status") return changeTaskStatus(captured, item)
    if (selectedAction === "reorder") return reorderTask(captured, item)
    if (selectedAction === "edit") return editBacklogItem(captured, item)
    if (selectedAction === "delete") return removeBacklogItem(captured, item)
    showTaskDetails(captured, item, backlog.categories, updatedAt)
    return
  }
}

async function browseSessions(context: Plugin.Context): Promise<void> {
  const { path } = backlogLocation(context)
  let offset = 0
  const next = `next:${randomUUID()}`
  const previous = `previous:${randomUUID()}`
  while (true) {
    const page = await listSessions(path, offset)
    if (page.total === 0) {
      await context.ui.dialog.alert({ title: "Stored backlogs", message: "No stored backlogs in this project" })
      return
    }
    const id = await context.ui.dialog.select({
      title: "Stored backlogs · read-only history",
      options: [
        ...page.items.map((session) => ({
          title: session.title, value: session.boardID,
          description: `${session.mode} · ${session.tasks} tasks · ${new Date(session.updatedAt).toLocaleDateString()}`,
        })),
        ...(offset > 0 ? [{ title: "Previous page", value: previous }] : []),
        ...(offset + page.items.length < page.total ? [{ title: "Next page", value: next }] : []),
      ],
    })
    if (!id) return
    if (id === next) { offset += 20; continue }
    if (id === previous) { offset = Math.max(0, offset - 20); continue }
    const session = page.items.find((candidate) => candidate.boardID === id)
    if (!session) return
    const access = sessionAccess(context, path.sessionID, path.directory)
    access.historyBoardID = session.boardID
    await browseBacklogWithState(pinContext(context, access), "details", true)
  }
}

async function chooseScope(context: Plugin.Context): Promise<void> {
  const { path } = backlogLocation(context)
  const page = await listBacklog(path, { limit: 1 })
  const choice = await context.ui.dialog.select({
    title: "Backlog scope for this session",
    current: page.mode,
    options: [
      { title: "Session", value: "session", description: "An isolated backlog for this session" },
      { title: "Project", value: "project", description: "Shared with sessions in this project" },
      { title: "Use configured default", value: "default", description: "Remove this session's override" },
      { title: "Settings", value: "settings", description: "Task detail, retention, and default scope for this project" },
    ],
  })
  if (!choice) return
  if (choice === "settings") return manageSettings(context)
  const result = await path.client.setMode({ sessionID: path.sessionID, mode: choice }, { location: { directory: path.directory } }) as { mode: string }
  context.ui.toast.show({ message: `Using ${result.mode} backlog. Existing tasks were not moved.`, variant: "success" })
}

function settingsLocation(context: Plugin.Context): SettingsAccess {
  const captured = pinned.get(context)
  if (captured) return captured
  const route = context.ui.router.current()
  if (route.type === "session") return sessionAccess(context, route.sessionID)
  const directory = context.location?.directory ?? context.data.location.default()?.directory
  if (!directory) throw new Error("Open a project before using Backlog Settings")
  return { directory, client: context.client.rpc(SessionBacklog) }
}

function retentionWarning(previous: number, next: number, scope: SettingsScope): string {
  if (next === 0 || (previous !== 0 && next >= previous)) return ""
  const target = scope === "global"
    ? "Eligible session backlogs in every project"
    : "Eligible session backlogs in this project"
  return `${target} inactive for ${next} days can be permanently deleted at the next daily cleanup. Project backlogs and pending tasks are protected. There is no undo.`
}

function TaskDetailDialog(props: { context: Plugin.Context; current: TaskDetail; choose: (detail: TaskDetail) => void }) {
  const options: { value: TaskDetail; title: string; shortcut: string; description: string }[] = [
    {
      value: "lightweight", title: "Lightweight", shortcut: "l",
      description: `Fewer tokens. Every task has a very short description: one sentence, up to ${LIGHTWEIGHT_NOTES_MAX} characters. Best for small, clearly scoped steps.`,
    },
    {
      value: "detailed", title: "Detailed", shortcut: "d",
      description: "More tokens. Keeps objectives, constraints, progress, and next steps for more precise resumption of complex work. Does not guarantee better model answers.",
    },
  ]
  onMount(() => props.context.ui.dialog.set({ size: "medium" }))
  props.context.keymap.layer(() => ({
    mode: "modal", priority: 100,
    commands: options.map((option) => ({
      bind: option.shortcut, title: `Use ${option.title} task detail`, group: "Backlog",
      run: () => props.choose(option.value),
    })),
  }))
  return (
    <box paddingLeft={2} paddingRight={2} paddingBottom={1} gap={1}>
      <box flexDirection="row" justifyContent="space-between" gap={1}>
        <text fg={props.context.theme.text.base}><b>Task detail</b></text>
        <ActionControl context={props.context} label="esc" run={() => props.context.ui.dialog.clear()} />
      </box>
      <For each={options}>
        {(option) => (
          <box gap={1} minWidth={0} onMouseUp={() => props.choose(option.value)}>
            <text fg={props.context.theme.text.base} wrapMode="word">
              <b>{props.current === option.value ? "●" : "○"} {option.shortcut} {option.title}</b>
              {props.current === option.value ? " · current" : ""}
            </text>
            <text fg={props.context.theme.text.base} wrapMode="word">{option.description}</text>
          </box>
        )}
      </For>
      <text fg={props.context.theme.text.muted} wrapMode="word">Press l or d to choose · esc to cancel</text>
    </box>
  )
}

function chooseTaskDetail(context: Plugin.Context, current: TaskDetail): Promise<TaskDetail | undefined> {
  return new Promise((resolve) => {
    context.ui.dialog.show(() => <TaskDetailDialog context={context} current={current} choose={(detail) => {
      resolve(detail)
      context.ui.dialog.clear()
    }} />, () => resolve(undefined))
  })
}

function storageSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"]
  const index = bytes === 0 ? 0 : Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / 1024 ** index).toLocaleString(undefined, { maximumFractionDigits: index === 0 ? 0 : 2 })} ${units[index]}`
}

async function manageStorage(context: Plugin.Context, access: SettingsAccess, initialScope: SettingsScope): Promise<void> {
  let scope = initialScope
  while (true) {
    const { stats, preview } = await readStorage(access, scope)
    const target = scope === "global" ? "all projects in this database" : "this project"
    const choice = await context.ui.dialog.select<"details" | "cleanup" | "scope">({
      title: `Backlog Storage · ${scope === "global" ? "Global · all projects" : "Project · this project"}`,
      placeholder: "Database size is global; cleanup uses the selected scope",
      options: [
        { title: `Disk usage · ${storageSize(stats.totalBytes)}`, value: "details", description: `${stats.totalTasks} tasks · ${stats.totalBacklogs} backlogs · SQLite + WAL + SHM` },
        { title: `Cleanup scope · ${scope === "global" ? "Global" : "Project"}`, value: "scope", description: `Cleanup affects ${target}; click to switch` },
        {
          title: `Clean finished tasks >24h · ${preview.tasks}`,
          value: "cleanup", disabled: preview.tasks === 0,
          description: preview.tasks === 0 ? "No eligible done/cancelled tasks; pending tasks are protected" : `${preview.backlogs} backlogs in ${target} · confirmation required`,
        },
      ],
    })
    if (!choice) return
    if (choice === "scope") { scope = scope === "global" ? "project" : "global"; continue }
    if (choice === "details") {
      await context.ui.dialog.alert({
        title: "Backlog database · server storage",
        message: [
          `Total disk usage (all projects): ${storageSize(stats.totalBytes)}`,
          `SQLite: ${storageSize(stats.databaseBytes)}`,
          `WAL (write-ahead log): ${storageSize(stats.walBytes)}`,
          `SHM (shared-memory index): ${storageSize(stats.shmBytes)}`,
          `Reusable space inside SQLite: ${storageSize(stats.reusableBytes)}`,
          "",
          `All projects: ${stats.totalTasks} tasks / ${stats.totalBacklogs} backlogs`,
          `This project: ${stats.projectTasks} tasks / ${stats.projectBacklogs} backlogs`,
          "",
          `Server path: ${stats.path}`,
          "",
          "Cleanup only removes done/cancelled tasks unchanged for more than 24 hours. Legacy tasks receive a fresh 24-hour window on upgrade. Categories, settings, and pending tasks are preserved.",
        ].join("\n"),
      })
      continue
    }
    if (!await context.ui.dialog.confirm({
      title: `Permanently delete ${preview.tasks} finished tasks?`,
      message: `Delete ${preview.tasks} done/cancelled tasks from ${preview.backlogs} backlogs in ${target}?\n\nOnly tasks last modified before ${new Date(preview.cutoff).toLocaleString()} are included. Pending tasks, categories, and settings are preserved. There is no undo.\n\nSQLite compaction may briefly block writes and needs temporary free disk space up to twice the database size.`,
      label: { confirm: "Delete and compact", cancel: "Cancel" },
    })) continue
    try {
      const result = await cleanStorage(access, preview)
      context.ui.toast.show({ message: `Deleted ${result.deletedTasks} finished tasks.${result.compacted ? " Database compacted." : ""}`, variant: "success" })
      if (result.warning) await context.ui.dialog.alert({ title: "Cleanup complete · compaction deferred", message: result.warning })
    } catch (cause) {
      context.ui.toast.show({ message: cause instanceof Error ? cause.message : String(cause), variant: "error" })
    }
  }
}

async function choosePreviewLimit(context: Plugin.Context): Promise<void> {
  let value = String(previewLimit())
  while (true) {
    const input = await context.ui.dialog.prompt({
      title: "Sidebar preview",
      description: `Pending tasks shown in the sidebar and subagent panel: 1–${PREVIEW_LIMIT_MAX}. Stored for this terminal only.`,
      placeholder: String(PREVIEW_LIMIT_DEFAULT),
      value,
    })
    if (input === undefined) return
    value = input.trim()
    const limit = Number(value)
    if (!/^\d+$/.test(value) || limit < 1 || limit > PREVIEW_LIMIT_MAX) {
      context.ui.toast.show({ message: `Enter a whole number from 1 to ${PREVIEW_LIMIT_MAX}.`, variant: "error" })
      continue
    }
    if (!updatePreferences) throw new Error("Backlog preferences are not available")
    await updatePreferences((draft) => { draft.previewLimit = limit })
    context.ui.toast.show({ message: `Sidebar shows up to ${limit} pending tasks.`, variant: "success" })
    return
  }
}

async function exportSelectedBacklog(context: Plugin.Context): Promise<void> {
  const { path } = backlogLocation(context)
  const result = await exportBacklog(path)
  context.ui.toast.show({
    title: "Backlog exported",
    message: `${result.tasks} ${result.tasks === 1 ? "task" : "tasks"} → ${context.ui.format.path(result.path)}`,
    variant: "success",
    duration: 8000,
  })
}

async function manageSettings(context: Plugin.Context): Promise<void> {
  const access = settingsLocation(context)
  let scope: SettingsScope = "project"
  while (true) {
    const snapshot = await readSettings(access)
    const level = scope === "global" ? snapshot.global : snapshot.project
    const current = level.settings
    const scopeName = scope === "global" ? "Global" : "Project"
    const inheritance = level.override ? "Customized here" : scope === "global" ? "Using configured defaults" : "Inherited from global"
    const choice = await context.ui.dialog.select<"scope" | "detail" | "retention" | "defaultScope" | "preview" | "storage" | "reset">({
      title: `Backlog Settings · ${scope === "global" ? "Global · all projects" : "Project · this project"}`,
      placeholder: scope === "global"
        ? "Defaults for every project unless a project overrides them"
        : "Overrides global settings for this project",
      options: [
        {
          title: `Settings scope · ${scopeName}`,
          value: "scope",
          description: scope === "global" ? "Switch to this project's overrides" : "Switch to global defaults",
        },
        { title: `Task detail · ${current.taskDetail === "lightweight" ? "Lightweight" : "Detailed"}`, value: "detail", description: level.override ? "Customized here" : "Inherited" },
        { title: `Retention · ${current.retentionDays === 0 ? "Disabled" : `${current.retentionDays} days`}`, value: "retention", description: level.override ? "Customized here" : "Inherited" },
        { title: `Default scope · ${current.defaultMode === "session" ? "Session" : "Project"}`, value: "defaultScope", description: level.override ? "Customized here" : "Inherited" },
        { title: `Sidebar preview · ${previewLimit()} tasks`, value: "preview", description: "Pending tasks shown in the sidebar and panel · this terminal only" },
        { title: "Storage · database size and cleanup", value: "storage", description: "Inspect disk usage; manually clean finished tasks older than 24 hours" },
        {
          title: scope === "global" ? "Reset global to configured defaults" : "Reset project to inherit global",
          value: "reset",
          description: "Existing tasks and notes stay unchanged",
        },
      ],
    })
    if (!choice) return
    if (choice === "scope") { scope = scope === "global" ? "project" : "global"; continue }
    if (choice === "storage") { await manageStorage(context, access, scope); continue }
    if (choice === "preview") { await choosePreviewLimit(context); continue }
    let next: BacklogSettings | null = { ...current }
    if (choice === "detail") {
      const detail = await chooseTaskDetail(context, current.taskDetail)
      if (!detail || detail === current.taskDetail) continue
      next.taskDetail = detail
    }
    if (choice === "retention") {
      const value = await context.ui.dialog.prompt({
        title: `Retention days · ${scopeName}`, value: String(current.retentionDays), placeholder: "90",
        description: "Whole days without access. 0 disables expiration. Project backlogs and pending tasks never expire.",
      })
      if (value === undefined) continue
      try {
        if (!/^\d+$/.test(value.trim())) throw new Error("Enter a non-negative whole number; 0 disables expiration")
        next.retentionDays = parseRetentionDays(Number(value.trim()))
      } catch (cause) {
        context.ui.toast.show({ message: cause instanceof Error ? cause.message : String(cause), variant: "error" })
        continue
      }
      if (next.retentionDays === current.retentionDays) continue
      const warning = retentionWarning(current.retentionDays, next.retentionDays, scope)
      if (warning && !await context.ui.dialog.confirm({ title: "Change automatic retention?", message: warning, label: { confirm: "Apply", cancel: "Cancel" } })) continue
    }
    if (choice === "defaultScope") {
      const mode = await context.ui.dialog.select<BacklogSettings["defaultMode"]>({
        title: `Default backlog scope · ${scopeName}`, current: current.defaultMode,
        options: [
          { title: "Session", value: "session", description: "Separate backlog for each session" },
          { title: "Project", value: "project", description: "Shared backlog; per-session overrides still apply" },
        ],
      })
      if (!mode || mode === current.defaultMode) continue
      next.defaultMode = mode
    }
    if (choice === "reset") {
      const inherited = scope === "global" ? snapshot.defaults : snapshot.global.settings
      const warning = retentionWarning(current.retentionDays, inherited.retentionDays, scope)
      const parent = scope === "global" ? "plugin-configured defaults" : "global settings"
      if (!await context.ui.dialog.confirm({
        title: "Reset Backlog Settings?",
        message: `Restore ${parent} for ${scopeName.toLowerCase()} settings? Tasks and notes are not rewritten.${warning ? `\n\n${warning}` : ""}`,
        label: { confirm: "Reset", cancel: "Cancel" },
      })) continue
      next = null
    }
    await saveSettings(access, scope, snapshot, next)
    context.ui.toast.show({ message: `${scopeName} backlog settings saved.`, variant: "success" })
  }
}

function Commands(props: { context: Plugin.Context }) {
  const subagentSession = createMemo(() => {
    const route = props.context.ui.router.current()
    if (route.type !== "session") return undefined
    const session = props.context.data.session.get(route.sessionID)
    return session?.parentID && session.location.directory ? route.sessionID : undefined
  })
  // Child sessions have no composer, so open the panel when entering one. Do not
  // reopen it whenever the host closes it: the host closes panels to show a
  // terminal, and reopening would immediately deselect that terminal again.
  // The palette command below restores a closed panel.
  createEffect(on(subagentSession, (sessionID) => {
    const panel = untrack(() => props.context.ui.panel.current())
    if (sessionID) {
      if (panel?.name !== BACKLOG_PANEL || panel.sessionID !== sessionID) props.context.ui.panel.open(BACKLOG_PANEL)
      return
    }
    if (panel?.name === BACKLOG_PANEL) props.context.ui.panel.close()
  }))
  onCleanup(() => {
    if (props.context.ui.panel.current()?.name === BACKLOG_PANEL) {
      props.context.ui.panel.close()
    }
  })

  const run = async (operation: (context: Plugin.Context) => Promise<void>) => {
    try {
      const { path } = backlogLocation(props.context)
      await readBacklog(path)
      await operation(pinContext(props.context, path))
    } catch (cause) {
      props.context.ui.toast.show({
        message: cause instanceof Error ? cause.message : String(cause),
        variant: "error",
      })
    }
  }

  props.context.keymap.layer(() => ({
    mode: "global",
    commands: [
      {
        id: "kodradev.backlog.browse",
        title: "Browse selected backlog",
        description: "View backlog tasks and change their category",
        group: "Backlog",
        palette: true,
        slash: { name: "session-tasks" },
        run: () => run(browseBacklog),
      },
      {
        id: "kodradev.backlog.panel",
        title: "Show backlog panel",
        description: "Reopen the backlog panel in this subagent session",
        group: "Backlog",
        palette: true,
        enabled: () => subagentSession() !== undefined,
        run: () => { props.context.ui.panel.open(BACKLOG_PANEL) },
      },
      {
        id: "kodradev.backlog.add",
        title: "Add backlog task",
        description: "Create a task at the top of the first category",
        group: "Backlog",
        palette: true,
        slash: { name: "session-task-add" },
        run: () => run(addBacklogItem),
      },
      {
        id: "kodradev.backlog.move",
        title: "Move backlog task",
        description: "Change a backlog task category",
        group: "Backlog",
        palette: true,
        slash: { name: "session-task-move" },
        run: () => run(moveBacklogItem),
      },
      {
        id: "kodradev.backlog.reorder",
        title: "Reorder backlog task",
        description: "Move a task to another position within its current category",
        group: "Backlog",
        palette: true,
        slash: { name: "session-task-reorder" },
        run: () => run(reorderBacklogItem),
      },
      {
        id: "kodradev.backlog.purge",
        title: "Purge backlog category",
        description: "Permanently delete every task in a category",
        group: "Backlog",
        palette: true,
        slash: { name: "session-backlog-purge" },
        run: () => run(purgeBacklogCategory),
      },
      {
        id: "kodradev.backlog.categories",
        title: "Manage backlog categories",
        description: "Add, rename, move, purge, or delete a category",
        group: "Backlog",
        palette: true,
        slash: { name: "session-backlog-categories" },
        run: () => run(manageBacklogCategories),
      },
      {
        id: "kodradev.backlog.sessions",
        title: "Browse stored backlogs",
        description: "Read-only history for this project",
        group: "Backlog",
        palette: true,
        slash: { name: "session-backlogs" },
        run: () => run(browseSessions),
      },
      {
        id: "kodradev.backlog.export",
        title: "Export backlog to Markdown",
        description: "Write the selected backlog to .opencode/backlog-exports/ in this project",
        group: "Backlog",
        palette: true,
        slash: { name: "backlog-export" },
        run: () => run(exportSelectedBacklog),
      },
      {
        id: "kodradev.backlog.scope",
        title: "Choose backlog scope for this session",
        group: "Backlog",
        palette: true,
        slash: { name: "backlog-scope" },
        run: () => run(chooseScope),
      },
      {
        id: "kodradev.backlog.settings",
        title: "Backlog Settings",
        description: "Configure task detail, retention, scope, and database storage",
        group: "Backlog", palette: true,
        slash: { name: "backlog-settings" },
        run: async () => {
          try { await manageSettings(props.context) }
          catch (cause) { props.context.ui.toast.show({ message: cause instanceof Error ? cause.message : String(cause), variant: "error" }) }
        },
      },
    ],
  }))
  return null
}

export default Plugin.define({
  id: "kodradev.backlog.tui",
  setup(context) {
    const [store, update] = context.storage.store<Preferences>("preferences", {
      initial: { previewLimit: PREVIEW_LIMIT_DEFAULT, collapsed: [] },
    })
    preferences = store as Preferences
    updatePreferences = update
    const releaseCommands = context.ui.slot({
      append: "app",
      render: () => <Commands context={context} />,
    })

    const releaseSlot = context.ui.slot({
      append: "sidebar.content",
      render: (props) => {
        const directory = context.data.session.get(props.sessionID)?.location.directory
        if (!directory) return null
        return <BacklogView context={context} sessionID={props.sessionID} />
      },
    })

    const releasePanel = context.ui.slot({
      append: "session.panel",
      render: (panel) => (
        <Show when={panel.name === BACKLOG_PANEL && !!context.data.session.get(panel.sessionID)?.parentID}>
          <BacklogPanel context={context} panel={panel} />
        </Show>
      ),
    })

    return () => {
      releasePanel()
      releaseSlot()
      releaseCommands()
    }
  },
})
