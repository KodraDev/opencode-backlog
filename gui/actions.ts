import {
  addCategory,
  CATEGORY_COLORS,
  CATEGORY_ICONS,
  moveCategory,
  moveItem,
  purgeCategory,
  removeCategory,
  renameCategory,
  setCategoryColor,
  setCategoryIcon,
} from "./backlog"
import type { BacklogItem, Category, CategoryColor, CategoryIcon } from "./backlog"
import { categoryColor, categoryGlyph, categoryIcon } from "./look"
import type { ScopeMode, Snapshot, Store, TaskDetail } from "./store"
import type { TaskDialog } from "./task-dialog"

const CLOSED_CATEGORIES = ["done", "cancelled"]

export type Actions = ReturnType<typeof createActions>

export function isClosed(categoryID: string): boolean {
  return CLOSED_CATEGORIES.includes(categoryID)
}

export function createActions(ctx: WindowContext, store: Store, dialog: TaskDialog) {
  const Dialog = ctx.GetService("Dialog")
  const I18n = ctx.GetService("I18n")
  const Menu = ctx.GetService("Menu")
  const Toast = ctx.GetService("Toast")

  function move(snapshot: Snapshot, id: string, status: string | undefined, position?: number): void {
    const owner = store.target()
    if (!owner) return
    void store.attemptTo(() => store.edit(owner, snapshot.boardID, (backlog) => ({
      ...backlog, items: moveItem(backlog.items, id, status, position, backlog.categories),
    })))
  }

  /** Drops a task beside another one, or at the top of a category when it lands on its heading. */
  function drop(snapshot: Snapshot, id: string, status: string, beside?: { id: string; after: boolean }): void {
    if (id === beside?.id) return
    const others = snapshot.backlog.items.filter((item) => item.status === status && item.id !== id)
    const index = beside ? others.findIndex((item) => item.id === beside.id) : 0
    if (index < 0) return
    move(snapshot, id, status, beside?.after ? index + 1 : index)
  }

  function categoryEntries(snapshot: Snapshot, current: string, prefix: string): MenuEntry[] {
    return snapshot.backlog.categories.map((category) => ({
      id: `${prefix}${category.id}`,
      title: category.title,
      icon: categoryGlyph(category),
      checked: category.id === current,
    }))
  }

  async function pickStatus(snapshot: Snapshot, item: BacklogItem, anchorKey: string): Promise<void> {
    const picked = await Menu.OpenAsync({
      anchorKey, label: I18n.T("task.move"), items: categoryEntries(snapshot, item.status, ""),
    })
    if (picked && picked !== item.status) move(snapshot, item.id, picked)
  }

  async function removeTask(snapshot: Snapshot, item: BacklogItem): Promise<void> {
    const owner = store.target()
    if (!owner) return
    const confirmed = await Dialog.ConfirmAsync({
      title: I18n.T("task.deleteTitle"), body: item.title, confirmLabel: I18n.T("delete"), destructive: true,
    })
    if (!confirmed) return
    await store.attemptTo(() => store.edit(owner, snapshot.boardID, (backlog) => ({
      ...backlog, items: backlog.items.filter((candidate) => candidate.id !== item.id),
    })))
  }

  async function taskMenu(snapshot: Snapshot, item: BacklogItem, at: { anchorKey: string } | { x: number; y: number }): Promise<void> {
    const siblings = snapshot.backlog.items.filter((candidate) => candidate.status === item.status)
    const position = siblings.findIndex((candidate) => candidate.id === item.id)
    const picked = await Menu.OpenAsync({
      ...at,
      label: item.title,
      items: [
        { id: "edit", title: I18n.T("task.edit") },
        { id: "move", title: I18n.T("task.move"), children: categoryEntries(snapshot, item.status, "to:") },
        { id: "up", title: I18n.T("moveUp"), enabled: position > 0 },
        { id: "down", title: I18n.T("moveDown"), enabled: position < siblings.length - 1 },
        { kind: "separator" },
        { id: "delete", title: I18n.T("delete"), danger: true },
      ],
    })
    if (picked === "edit") dialog.edit(snapshot, item)
    else if (picked === "up") move(snapshot, item.id, item.status, position - 1)
    else if (picked === "down") move(snapshot, item.id, item.status, position + 1)
    else if (picked === "delete") await removeTask(snapshot, item)
    else if (picked?.startsWith("to:") && picked.slice(3) !== item.status) move(snapshot, item.id, picked.slice(3))
  }

  async function purge(snapshot: Snapshot, category: Category): Promise<void> {
    const owner = store.target()
    if (!owner) return
    const ids = snapshot.backlog.items.filter((item) => item.status === category.id).map((item) => item.id)
    const confirmed = await Dialog.ConfirmAsync({
      title: I18n.T("category.purgeTitle", { title: category.title }),
      body: I18n.T("category.purgeBody", { count: ids.length }),
      confirmLabel: I18n.T("delete"),
      destructive: true,
    })
    if (!confirmed) return
    await store.attemptTo(() => store.edit(owner, snapshot.boardID, (backlog) => {
      const current = backlog.items.filter((item) => item.status === category.id)
      // Never delete tasks the confirmation did not count.
      if (current.length !== ids.length || current.some((item) => !ids.includes(item.id))) throw new Error(I18n.T("error.categoryChanged"))
      return purgeCategory(backlog, category.id)
    }))
  }

  async function categoryMenu(snapshot: Snapshot, category: Category, anchorKey: string): Promise<void> {
    const owner = store.target()
    if (!owner) return
    const { categories, items } = snapshot.backlog
    const position = categories.findIndex((candidate) => candidate.id === category.id)
    const count = items.filter((item) => item.status === category.id).length
    const picked = await Menu.OpenAsync({
      anchorKey,
      label: category.title,
      items: [
        { id: "add", title: I18n.T("task.add") },
        { id: "rename", title: I18n.T("category.rename") },
        {
          id: "color", title: I18n.T("category.color"),
          children: CATEGORY_COLORS.map((color) => ({ id: `color:${color}`, title: I18n.T(`color.${color}`), checked: color === categoryColor(category) })),
        },
        {
          id: "icon", title: I18n.T("category.icon"),
          children: CATEGORY_ICONS.map((icon) => ({
            id: `icon:${icon}`, title: I18n.T(`icon.${icon}`), icon: categoryGlyph({ ...category, icon }), checked: icon === categoryIcon(category),
          })),
        },
        { id: "up", title: I18n.T("moveUp"), enabled: position > 0 },
        { id: "down", title: I18n.T("moveDown"), enabled: position < categories.length - 1 },
        { kind: "separator" },
        count > 0
          ? { id: "purge", title: I18n.T("category.purge", { count }), danger: true }
          : { id: "remove", title: I18n.T("category.remove"), danger: true, enabled: categories.length > 1 },
      ],
    })
    if (!picked) return
    if (picked === "add") return dialog.add(snapshot, category.id)
    if (picked === "purge") return purge(snapshot, category)
    if (picked === "rename") {
      const title = (await Dialog.PromptAsync({ title: I18n.T("category.rename"), initial: category.title }))?.trim()
      if (!title || title === category.title) return
      await store.attemptTo(() => store.edit(owner, snapshot.boardID, (backlog) => renameCategory(backlog, category.id, title)))
      return
    }
    await store.attemptTo(() => store.edit(owner, snapshot.boardID, (backlog) => {
      if (picked === "up") return moveCategory(backlog, category.id, position - 1)
      if (picked === "down") return moveCategory(backlog, category.id, position + 1)
      if (picked === "remove") return removeCategory(backlog, category.id)
      if (picked.startsWith("color:")) return setCategoryColor(backlog, category.id, picked.slice(6) as CategoryColor)
      if (picked.startsWith("icon:")) return setCategoryIcon(backlog, category.id, picked.slice(5) as CategoryIcon)
      return backlog
    }))
  }

  async function addNewCategory(snapshot: Snapshot): Promise<void> {
    const owner = store.target()
    if (!owner) return
    const title = (await Dialog.PromptAsync({ title: I18n.T("category.add"), placeholder: I18n.T("category.placeholder") }))?.trim()
    if (!title) return
    await store.attemptTo(() => store.edit(owner, snapshot.boardID, (backlog) => {
      const base = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "category"
      let id = base
      for (let suffix = 2; backlog.categories.some((category) => category.id === id); suffix += 1) id = `${base}-${suffix}`
      return addCategory(backlog, { id, title, color: "info", icon: "circle" })
    }))
  }

  async function scopeMenu(snapshot: Snapshot, anchorKey: string): Promise<void> {
    const owner = store.target()
    if (!owner) return
    const picked = await Menu.OpenAsync({
      anchorKey,
      label: I18n.T("scope.title"),
      items: [
        { kind: "group", title: I18n.T("scope.title") },
        { id: "session", title: I18n.T("scope.session"), detail: I18n.T("scope.sessionDetail"), checked: snapshot.mode === "session" },
        { id: "project", title: I18n.T("scope.project"), detail: I18n.T("scope.projectDetail"), checked: snapshot.mode === "project" },
        { kind: "separator" },
        { id: "default", title: I18n.T("scope.default") },
      ],
    })
    if (!picked || picked === snapshot.mode) return
    await store.attemptTo(async () => {
      const mode = await store.setMode(owner, picked as ScopeMode | "default")
      Toast.Success(I18n.T(`scope.now.${mode}`), I18n.T("scope.notMoved"))
    })
  }

  async function exportBacklog(): Promise<void> {
    const owner = store.target()
    if (!owner) return
    await store.attemptTo(async () => {
      const result = await store.exportMarkdown(owner)
      Toast.Success(I18n.T("export.done", { count: result.tasks }), result.path)
    })
  }

  async function browseHistory(): Promise<void> {
    const owner = store.target()
    if (!owner) return
    await store.attemptTo(async () => {
      const stored = await store.storedBacklogs(owner)
      if (stored.length === 0) {
        Toast.Info(I18n.T("history.empty"))
        return
      }
      const picked = await Dialog.SelectAsync({
        title: I18n.T("history.title"),
        body: I18n.T("history.body"),
        placeholder: I18n.T("history.filter"),
        options: stored.map((entry) => ({
          value: entry.boardID,
          label: entry.title,
          description: `${I18n.T(`scope.${entry.mode}`)} · ${I18n.T("tasks", { count: entry.tasks })} · ${I18n.Date(entry.updatedAt, "monthDayYear")}`,
        })),
      })
      const entry = stored.find((candidate) => candidate.boardID === picked)
      if (entry && store.target()?.sessionID === owner.sessionID) store.showHistory(entry.boardID, entry.title)
    })
  }

  async function moreMenu(snapshot: Snapshot | undefined, anchorKey: string): Promise<void> {
    const owner = store.target()
    if (!owner) return
    let detail: TaskDetail | undefined
    // The menu still opens without the setting; its two rows are then disabled.
    try { detail = await store.taskDetail(owner) } catch { detail = undefined }
    const editable = snapshot !== undefined && !store.history()
    const picked = await Menu.OpenAsync({
      anchorKey,
      label: I18n.T("more"),
      items: [
        { id: "category", title: I18n.T("category.add"), enabled: editable },
        { id: "history", title: I18n.T("history.title") },
        { id: "export", title: I18n.T("export.action"), enabled: snapshot !== undefined },
        { id: "reload", title: I18n.T("reload") },
        { kind: "separator" },
        { kind: "group", title: I18n.T("detail.title") },
        { id: "lightweight", title: I18n.T("detail.lightweight"), detail: I18n.T("detail.lightweightDetail"), checked: detail === "lightweight", enabled: detail !== undefined },
        { id: "detailed", title: I18n.T("detail.detailed"), detail: I18n.T("detail.detailedDetail"), checked: detail === "detailed", enabled: detail !== undefined },
      ],
    })
    if (picked === "category" && snapshot) await addNewCategory(snapshot)
    else if (picked === "history") await browseHistory()
    else if (picked === "export") await exportBacklog()
    else if (picked === "reload") store.reload()
    else if ((picked === "lightweight" || picked === "detailed") && picked !== detail) {
      await store.attemptTo(() => store.setTaskDetail(owner, picked))
    }
  }

  return { move, drop, pickStatus, taskMenu, categoryMenu, scopeMenu, exportBacklog, moreMenu }
}
