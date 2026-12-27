import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { createActions, isClosed } from "./actions"
import { createPanel } from "./panel"
import { createStore } from "./store"
import { createTaskDialog } from "./task-dialog"

const PANEL_ID = "tasks"

export default plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n")
  const Layout = ctx.GetService("Layout")
  const showPill = ctx.GetService("Store").Value<boolean>("show-pill", true)

  const store = createStore(ctx)
  const dialog = createTaskDialog(ctx, store)
  const actions = createActions(ctx, store, dialog)
  const panel = createPanel(ctx, store, actions, dialog)

  ctx.AddPanel({
    id: PANEL_ID,
    title: I18n.T("title"),
    description: I18n.T("description"),
    icon: "checklist",
    mobile: { title: I18n.T("title"), order: 50, kind: "menu", icon: "checklist" },
    render: panel.render,
  })

  const pill = ctx.AddComposerPill({
    id: "progress",
    show(props) {
      const items = store.board(props.sessionId).snapshot?.backlog.items
      if (!showPill.Get() || store.history() || !items?.some((item) => !isClosed(item.status))) return null
      const counted = items.filter((item) => item.status !== "cancelled")
      const done = counted.filter((item) => item.status === "done").length
      return { label: I18n.T("pill", { done, total: counted.length }), title: I18n.T("pill.title", { done, total: counted.length }), icon: "checklist" }
    },
    run: (props) => Layout.TogglePanel(PANEL_ID, { sessionId: props.sessionId }),
  })
  store.changed.Connect(() => pill.Refresh())
  showPill.Changed.Connect(() => pill.Refresh())

  ctx.AddSetting({
    id: "show-pill",
    title: I18n.T("setting.pill"),
    description: I18n.T("setting.pillDescription"),
    render: () => ui.switch({ label: I18n.T("setting.pill"), checked: showPill.Get(), onChange: (event) => showPill.Set(event.checked === true) }),
  })

  // The slash names match the terminal UI's commands.
  ctx.AddCommand({
    id: "open",
    title: I18n.T("command.open"),
    keywords: "todo tasks kanban",
    section: "session",
    requiresSession: true,
    slash: { name: "session-tasks" },
    run: () => Layout.TogglePanel(PANEL_ID),
  })
  ctx.AddCommand({
    id: "add",
    title: I18n.T("command.add"),
    keywords: "todo new task",
    section: "session",
    requiresSession: true,
    slash: { name: "session-task-add" },
    run: async () => {
      const target = store.target()
      const snapshot = target && !store.history() ? store.board(target.sessionID).snapshot : undefined
      if (snapshot) await dialog.add(snapshot)
      else Layout.OpenPanel(PANEL_ID)
    },
  })
  ctx.AddCommand({
    id: "export",
    title: I18n.T("command.export"),
    keywords: "todo tasks markdown",
    section: "session",
    requiresSession: true,
    slash: { name: "backlog-export" },
    run: () => actions.exportBacklog(),
  })
})
