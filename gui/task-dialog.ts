import ui from "@opencode/ui"
import { moveItem } from "./backlog"
import type { BacklogItem } from "./backlog"
import type { Snapshot, Store, Target, TaskDetail } from "./store"

const DIALOG_ID = "task"
// Mirror LIGHTWEIGHT_NOTES_MAX in src/settings.ts and LIMITS.title in src/session-store.ts. The
// server enforces both; checking here keeps the message beside the field.
const LIGHTWEIGHT_NOTES_MAX = 200
const TITLE_MAX = 240

interface Form {
  owner: Target
  snapshot: Snapshot
  item?: BacklogItem
  status: string
  detail: TaskDetail
  saving: boolean
  error?: string
}

export type TaskDialog = ReturnType<typeof createTaskDialog>

function newID(): string {
  const random = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0")
  return `${Date.now().toString(36)}-${random()}${random()}`
}

export function createTaskDialog(ctx: WindowContext, store: Store) {
  const Dialog = ctx.GetService("Dialog")
  const I18n = ctx.GetService("I18n")
  const title = ctx.CreateEditor()
  const notes = ctx.CreateEditor()
  const changed = ctx.CreateSignal()
  let form: Form | undefined

  function open(next: Form): void {
    form = next
    title.SetText(next.item?.title ?? "")
    notes.SetText(next.item?.notes ?? "")
    changed.Fire()
    Dialog.Open(DIALOG_ID)
  }

  function close(): void {
    form = undefined
    changed.Fire()
    Dialog.Close()
  }

  function notesRequired(current: Form): boolean {
    return current.item === undefined && current.detail === "lightweight"
  }

  function problem(current: Form, name: string, description: string): string | undefined {
    if (!name) return I18n.T("form.titleRequired")
    if (name.length > TITLE_MAX) return I18n.T("form.titleLong", { max: TITLE_MAX })
    if (!notesRequired(current)) return undefined
    if (!description) return I18n.T("form.notesRequired")
    return description.length > LIGHTWEIGHT_NOTES_MAX ? I18n.T("form.notesLong", { max: LIGHTWEIGHT_NOTES_MAX }) : undefined
  }

  async function save(): Promise<void> {
    const current = form
    if (!current || current.saving) return
    const name = title.Text().trim()
    const description = notes.Text().trim()
    current.error = problem(current, name, description)
    current.saving = current.error === undefined
    changed.Fire()
    if (!current.saving) return
    try {
      await store.edit(current.owner, current.snapshot.boardID, (backlog) => {
        const existing = current.item && backlog.items.find((item) => item.id === current.item?.id)
        if (current.item && !existing) throw new Error(I18n.T("error.taskGone"))
        const saved: BacklogItem = {
          id: existing?.id ?? newID(),
          title: name,
          // An untouched category keeps the one the agent may have moved the task to meanwhile.
          status: existing && current.status === current.item?.status ? existing.status : current.status,
          ...(description ? { notes: description } : {}),
        }
        if (existing && existing.status === saved.status) {
          return { ...backlog, items: backlog.items.map((item) => (item.id === saved.id ? saved : item)) }
        }
        const others = backlog.items.filter((item) => item.id !== saved.id)
        return { ...backlog, items: moveItem([...others, saved], saved.id, saved.status, existing ? undefined : 0, backlog.categories) }
      })
      if (form === current) close()
    } catch (cause) {
      // Keep the dialog open: the text the user typed is still in its fields.
      current.saving = false
      current.error = cause instanceof Error ? cause.message : String(cause)
      changed.Fire()
      store.reload()
    }
  }

  function label(text: string, hint?: string): UiNode {
    return ui.row({ gap: 6, align: "center" }, [
      ui.text(text, { size: 12, weight: "medium", color: "text-base" }),
      ...(hint ? [ui.text(hint, { size: 12, color: "text-weaker" })] : []),
    ])
  }

  ctx.AddDialog({
    id: DIALOG_ID,
    title: I18n.T("form.dialog"),
    onDismiss: () => { form = undefined },
    render(view) {
      const current = form
      if (!current) return null
      const version = `${changed.Version()}:${title.Version()}:${notes.Version()}:${I18n.Locale().id}`
      return view.Memo("backlog-task-dialog", version, () => {
        const required = notesRequired(current)
        const length = notes.Text().trim().length
        const hint = required ? I18n.T("form.notesCount", { count: length, max: LIGHTWEIGHT_NOTES_MAX }) : I18n.T("form.optional")
        return ui.col({ w: "full" }, [
          ui.dialogHeader({ title: I18n.T(current.item ? "task.edit" : "task.add"), wrapTitle: false }),
          ui.col({ w: "full", px: 16, pb: 16, gap: 14 }, [
            ui.col({ w: "full", gap: 6 }, [
              label(I18n.T("form.title")),
              ui.field({
                key: "backlog-title", w: "full", editor: title, label: I18n.T("form.title"),
                placeholder: I18n.T("form.titlePlaceholder"), readOnly: current.saving, onSubmit: () => save(),
              }),
            ]),
            ui.col({ w: "full", gap: 6 }, [
              label(I18n.T("form.notes"), hint),
              ui.field({
                key: "backlog-notes", w: "full", editor: notes, label: I18n.T("form.notes"), multiline: true, minH: 88, maxH: 240,
                placeholder: I18n.T(required ? "form.notesShortPlaceholder" : "form.notesPlaceholder"),
                invalid: required && length > LIGHTWEIGHT_NOTES_MAX, readOnly: current.saving, onSubmit: () => save(),
              }),
            ]),
            ui.col({ w: "full", gap: 6 }, [
              label(I18n.T("form.category")),
              ui.select({
                key: "backlog-status", w: "full", label: I18n.T("form.category"), value: current.status, disabled: current.saving,
                options: current.snapshot.backlog.categories.map((category) => ({ value: category.id, label: category.title })),
                onChange: (event) => {
                  if (event.value === undefined) return
                  current.status = event.value
                  changed.Fire()
                },
              }),
            ]),
            ...(current.error ? [ui.text(current.error, { size: 12, color: "status-danger", wrap: true, role: "alert" })] : []),
            ui.row({ w: "full", gap: 8, justify: "end", pt: 2 }, [
              ui.button({ text: I18n.T("cancel"), variant: "ghost", onPress: close }),
              ui.button({
                text: I18n.T(current.item ? "save" : "task.add"), variant: "submit", loading: current.saving, onPress: () => save(),
              }),
            ]),
          ]),
        ])
      })
    },
  })

  return {
    async add(snapshot: Snapshot, status?: string): Promise<void> {
      const owner = store.target()
      const first = snapshot.backlog.categories[0]
      if (!owner || !first) return
      await store.attemptTo(async () => {
        const detail = await store.taskDetail(owner)
        open({ owner, snapshot, status: status ?? first.id, detail, saving: false })
      })
    },
    edit(snapshot: Snapshot, item: BacklogItem): void {
      const owner = store.target()
      if (owner) open({ owner, snapshot, item, status: item.status, detail: "detailed", saving: false })
    },
  }
}
