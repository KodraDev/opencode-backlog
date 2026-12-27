import ui from "@opencode/ui"
import { isClosed } from "./actions"
import type { Actions } from "./actions"
import type { BacklogItem, Category } from "./backlog"
import { categoryGlyph, categoryInk } from "./look"
import type { Board, Snapshot, Store } from "./store"
import type { TaskDialog } from "./task-dialog"

const DRAG_GROUP = "backlog-task"
const ROW_HEIGHT = 34

type Row =
  | { kind: "category"; category: Category; count: number; open: boolean }
  | { kind: "task"; category: Category; item: BacklogItem; expanded: boolean }

const PANEL = Object.freeze({ w: "full", h: "full", fill: "bg-base" } as const)
const HEADER = Object.freeze({ w: "full", px: 12, pt: 12, pb: 8, gap: 8 } as const)
const CENTERED = Object.freeze({ w: "full", grow: 1, minH: 0, align: "center", justify: "center", gap: 10, pad: 24 } as const)
const HINT = Object.freeze({ size: 12, lineHeight: 18, color: "text-weaker", wrap: true, textAlign: "center", maxW: 280 } as const)
const TASK = Object.freeze({ direction: "row", w: "full", px: 4, py: 5, gap: 4, align: "start", radius: 6, hover: "surface-hover", hoverTransition: "instant", hoverGroup: true } as const)
const CLIPPED = Object.freeze({ size: 12, lineHeight: 18, color: "text-weaker", truncate: true, shrink: true, minW: 0 } as const)

export function createPanel(ctx: WindowContext, store: Store, actions: Actions, dialog: TaskDialog) {
  const I18n = ctx.GetService("I18n")
  const Theme = ctx.GetService("Theme")
  // Category IDs the user opened or closed; the others follow isClosed.
  const collapsed = ctx.GetService("Store").Value<Record<string, boolean>>("collapsed", {})
  const search = ctx.CreateEditor()
  const changed = ctx.CreateSignal()
  const expanded = new Set<string>()

  function toggleCategory(id: string, open: boolean): void {
    collapsed.Set({ ...collapsed.Get(), [id]: open })
  }

  function toggleTask(id: string): void {
    if (!expanded.delete(id)) expanded.add(id)
    changed.Fire()
  }

  function listRows(snapshot: Snapshot, query: string): Row[] {
    const { categories, items } = snapshot.backlog
    const matches = query
      ? items.filter((item) => [item.id, item.title, item.notes ?? ""].some((text) => text.toLowerCase().includes(query)))
      : items
    return categories.flatMap((category): Row[] => {
      const tasks = matches.filter((item) => item.status === category.id)
      // Empty custom categories stay visible: their heading is the only way to manage them.
      if (tasks.length === 0 && (query || isClosed(category.id) || isDefault(category.id))) return []
      const open = query !== "" || !(collapsed.Get()[category.id] ?? isClosed(category.id))
      return [
        { kind: "category", category, count: tasks.length, open },
        ...(open ? tasks.map((item): Row => ({ kind: "task", category, item, expanded: expanded.has(item.id) })) : []),
      ]
    })
  }

  function categoryRow(snapshot: Snapshot, row: Extract<Row, { kind: "category" }>, readonly: boolean): UiNode {
    const { category, count, open } = row
    const menuKey = `backlog-category-menu-${category.id}`
    const heading = ui.row({ w: "full", h: 30, mt: 4, pl: 4, pr: 4, gap: 4, align: "center", hoverGroup: true }, [
      ui.row({
        role: "button", focusable: true, label: I18n.T(open ? "category.collapse" : "category.expand", { title: category.title }),
        grow: 1, minW: 0, shrink: true, h: 24, px: 4, gap: 6, align: "center", radius: 6, hover: "surface-hover", hoverTransition: "instant",
        onPress: () => toggleCategory(category.id, open),
      }, [
        ui.icon(open ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }),
        ui.text(category.title, { size: 12, weight: "medium", color: "text-weak", truncate: true, shrink: true, minW: 0 }),
        ui.text(I18n.Number(count), { size: 12, color: "text-weaker", tabular: true }),
      ]),
      ...(readonly ? [] : [ui.row({ revealOnHover: true }, [
        ui.iconButton({
          key: menuKey, icon: "outline-dots", size: "small", label: I18n.T("category.actions", { title: category.title }), menuTrigger: true,
          onPress: () => actions.categoryMenu(snapshot, category, menuKey),
        }),
      ])]),
    ])
    if (readonly) return heading
    return ui.dropZone({
      w: "full", group: DRAG_GROUP,
      onDrop: (event) => { if (event.data) actions.drop(snapshot, event.data, category.id) },
    }, [heading])
  }

  function taskRow(snapshot: Snapshot, row: Extract<Row, { kind: "task" }>, readonly: boolean, sortable: boolean): UiNode {
    const { category, item } = row
    const done = item.status === "done"
    const statusKey = `backlog-status-${item.id}`
    const menuKey = `backlog-menu-${item.id}`
    const updated = snapshot.updatedAt?.[item.id]
    const glyph = categoryGlyph(category)
    const canFinish = !isClosed(item.status) && snapshot.backlog.categories.some(({ id }) => id === "done")
    const status = readonly
      ? ui.row({ w: 24, h: 24, center: true }, [ui.icon(glyph, { size: 14, color: categoryInk(category) })])
      : ui.iconButton({
          key: statusKey, icon: glyph, size: "small", color: categoryInk(category), menuTrigger: true,
          label: I18n.T("task.status", { status: category.title }), help: I18n.T("task.move"),
          onPress: () => actions.pickStatus(snapshot, item, statusKey),
        })
    const body = ui.col({ grow: 1, minW: 0, shrink: true, gap: 2, pt: 2 }, [
      ui.col({
        role: "button", focusable: true, w: "full", minW: 0, label: item.title,
        onPress: () => toggleTask(item.id),
      }, [
        ui.text(item.title, {
          size: 13, lineHeight: 20, color: isClosed(item.status) ? "text-weak" : "text-strong", dir: "auto",
          ...(row.expanded ? { wrap: true } : { truncate: true, shrink: true, minW: 0 }),
        }),
        ...(!row.expanded && item.notes ? [ui.text(previewText(item.notes), CLIPPED)] : []),
      ]),
      ...(row.expanded ? [
        item.notes
          ? ui.markdown({ source: item.notes, size: "small", w: "full" })
          : ui.text(I18n.T("task.noNotes"), { size: 12, lineHeight: 18, color: "text-weaker" }),
        // Rows from before per-task timestamps report 0.
        ...(updated ? [ui.text(I18n.T("task.updated", { date: I18n.Date(updated, "dateTime") }), { size: 11, lineHeight: 16, color: "text-weaker" })] : []),
      ] : []),
    ])
    const controls = readonly ? [] : [ui.row({ gap: 2, revealOnHover: true }, [
      ...(canFinish && !done ? [ui.iconButton({
        icon: "check", size: "small", label: I18n.T("task.finish"), help: I18n.T("task.finish"),
        onPress: () => actions.move(snapshot, item.id, "done", 0),
      })] : []),
      ui.iconButton({
        key: menuKey, icon: "outline-dots", size: "small", label: I18n.T("task.actions", { title: item.title }), menuTrigger: true,
        onPress: () => actions.taskMenu(snapshot, item, { anchorKey: menuKey }),
      }),
    ])]
    const line = ui.frame(TASK, readonly ? {} : {
      onContextMenu: (event) => {
        if (event.x !== undefined && event.y !== undefined) void actions.taskMenu(snapshot, item, { x: event.x, y: event.y })
      },
    }, [status, body, ...controls])
    if (!sortable) return line
    return ui.dropZone({
      w: "full", group: DRAG_GROUP,
      onDrop: (event) => {
        if (event.data) actions.drop(snapshot, event.data, item.status, { id: item.id, after: event.placement === "after" })
      },
    }, [ui.dragItem({ w: "full", group: DRAG_GROUP, data: item.id, label: item.title }, [line])])
  }

  function toolbar(snapshot: Snapshot | undefined, readonly: boolean): UiNode {
    return ui.row({ w: "full", gap: 4, align: "center" }, [
      ui.field({
        key: "backlog-search", grow: 1, minW: 0, shrink: true, editor: search, size: "small", icon: "magnifying-glass",
        label: I18n.T("search"), placeholder: I18n.T("search"), clearable: search.Text() !== "",
      }),
      ui.iconButton({
        icon: "plus", label: I18n.T("task.add"), help: I18n.T("task.add"), disabled: !snapshot || readonly,
        onPress: () => { if (snapshot) void dialog.add(snapshot) },
      }),
      ui.iconButton({
        key: "backlog-more", icon: "outline-dots", label: I18n.T("more"), help: I18n.T("more"), menuTrigger: true,
        onPress: () => actions.moreMenu(snapshot, "backlog-more"),
      }),
    ])
  }

  function summary(snapshot: Snapshot): UiNode[] {
    // Cancelled work is neither pending nor completed.
    const counted = snapshot.backlog.items.filter((item) => item.status !== "cancelled")
    const done = counted.filter((item) => item.status === "done").length
    return [
      ui.row({ w: "full", h: 24, align: "center", gap: 8 }, [
        ui.row({
          key: "backlog-scope", role: "button", focusable: true, menuTrigger: true, label: I18n.T("scope.title"), help: I18n.T("scope.title"),
          h: 24, px: 6, ml: -6, gap: 4, align: "center", radius: 6, hover: "surface-hover", hoverTransition: "instant",
          onPress: () => actions.scopeMenu(snapshot, "backlog-scope"),
        }, [
          ui.text(I18n.T(`scope.${snapshot.mode}`), { size: 12, color: "text-weak" }),
          ui.icon("chevron-down", { size: 12, color: "icon-weak" }),
        ]),
        ui.spacer(),
        ...(counted.length > 0 ? [ui.text(I18n.T("progress", { done, total: counted.length }), { size: 12, color: "text-weaker", tabular: true })] : []),
      ]),
      ...(counted.length > 0 ? [ui.progressBar({
        w: "full", value: done, max: counted.length, tone: "success", height: 3, label: I18n.T("progress", { done, total: counted.length }),
      })] : []),
    ]
  }

  function historyBanner(title: string): UiNode {
    return ui.row({ w: "full", px: 10, py: 6, gap: 8, align: "center", radius: 6, fill: "surface-1" }, [
      ui.icon("clock", { size: 14, color: "icon-weak" }),
      ui.text(I18n.T("history.viewing", { title }), { size: 12, color: "text-weak", truncate: true, shrink: true, minW: 0, grow: 1 }),
      ui.button({ text: I18n.T("history.back"), size: "small", variant: "ghost", onPress: () => store.closeHistory() }),
    ])
  }

  function failure(error: string): UiNode {
    return ui.row({ w: "full", px: 10, py: 6, gap: 8, align: "center", radius: 6, fill: "status-danger-bg", role: "alert" }, [
      ui.text(error, { size: 12, lineHeight: 18, color: "text-base", wrap: true, shrink: true, minW: 0, grow: 1 }),
      ui.button({ text: I18n.T("retry"), size: "small", variant: "outline", onPress: () => store.reload() }),
    ])
  }

  function content(snapshot: Snapshot, readonly: boolean, version: string): UiNode {
    const query = search.Text().trim().toLowerCase()
    const rows = listRows(snapshot, query)
    if (query && rows.length === 0) {
      return ui.col(CENTERED, [ui.text(I18n.T("search.empty", { query: search.Text().trim() }), HINT)])
    }
    if (snapshot.backlog.items.length === 0) {
      return ui.col(CENTERED, [
        ui.icon("checklist", { size: 20, color: "icon-weaker" }),
        ui.text(I18n.T("empty.title"), { size: 13, weight: "medium", color: "text-base" }),
        ...(readonly ? [] : [
          ui.text(I18n.T("empty.body"), HINT),
          ui.button({ text: I18n.T("task.add"), icon: "plus", size: "small", variant: "outline", onPress: () => dialog.add(snapshot) }),
        ]),
      ])
    }
    return ui.virtualList({
      key: "backlog-list", w: "full", grow: 1, minH: 0, px: 8, pb: 12, role: "list", label: I18n.T("title"),
      count: rows.length,
      estimatedRowHeight: ROW_HEIGHT,
      version,
      rowKey: (index) => {
        const row = rows[index]
        return row?.kind === "task" ? `task-${row.item.id}` : `category-${row?.category.id ?? index}`
      },
      renderRow: (index) => {
        const row = rows[index]
        if (!row) return ui.box({})
        // Filtered rows hide their neighbors, so a drop position would be misleading.
        return row.kind === "category" ? categoryRow(snapshot, row, readonly) : taskRow(snapshot, row, readonly, !readonly && query === "")
      },
    })
  }

  function render(view: View, props: PanelProps): UiNode | null {
    const board: Board = store.board(props.sessionId)
    const look = `${Theme.Current().id}:${Theme.IsDark()}:${I18n.Locale().id}`
    const version = `${props.sessionId}:${store.changed.Version()}:${changed.Version()}:${collapsed.Version()}:${search.Version()}:${look}`
    return view.Memo("backlog-panel", version, () => {
      const { snapshot, error, status } = board
      const history = store.history()
      return ui.col(PANEL, [
        ui.col(HEADER, [
          toolbar(snapshot, history !== undefined),
          ...(history ? [historyBanner(history.title)] : snapshot ? summary(snapshot) : []),
          ...(status === "error" ? [failure(error ?? I18n.T("error.request"))] : []),
        ]),
        ...(snapshot ? [content(snapshot, history !== undefined, version)] : []),
        ...(!snapshot && status === "loading" ? [ui.col(CENTERED, [ui.loader({ label: I18n.T("loading") })])] : []),
      ])
    })
  }

  return { render }
}

/** Notes on one line, without the Markdown marks the expanded task renders. */
function previewText(notes: string): string {
  return notes.replace(/[*`#>]+/g, "").replace(/\s+/g, " ").trim()
}

function isDefault(categoryID: string): boolean {
  return ["todo", "doing", "blocked", "review", "waiting"].includes(categoryID)
}
