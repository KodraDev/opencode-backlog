# KodraDev OpenCode Backlog

A persistent task backlog for [OpenCode](https://opencode.ai) V2. Agents track their work with built-in tools, and you see and edit the same tasks in the terminal UI and in OpenCode Desktop.

**OpenCode Desktop**

![Backlog panel next to a session in OpenCode Desktop](https://raw.githubusercontent.com/KodraDev/opencode-backlog/main/docs/images/desktop-panel.png)

**Terminal UI**

![Backlog sidebar in the OpenCode TUI](https://raw.githubusercontent.com/KodraDev/opencode-backlog/main/docs/images/opencode-backlog.jpg)

- **Agent tools** to add, move, and update tasks, plus a bundled workflow skill. No `AGENTS.md` setup needed.
- **Live sidebar** in the terminal UI, and a panel in subagent sessions.
- **Desktop panel** in OpenCode Desktop, with drag and drop.
- **Session or project scope**: one backlog per session, or one shared by every session in the project.
- **SQLite storage** on the OpenCode server, with automatic cleanup of old finished work.

## Install

```sh
opencode plugin add kodradev-opencode-backlog@latest
```

That's it: one package loads the agent tools, the TUI sidebar, and the Desktop panel. Requires OpenCode **2.6.7** or newer.

<details>
<summary>Manual configuration</summary>

Add the package to `~/.config/opencode/opencode.jsonc` (or a project's `opencode.jsonc`), keeping your other plugins:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "kodradev-opencode-backlog@latest", "options": { "defaultMode": "session" } }
  ]
}
```

To use the plugin in OpenCode Desktop, configure the plugin in the **global** config. If you used the original `opencode-backlog`, remove it to avoid two sidebars.

</details>

## Quick start

1. Ask the agent: *"Add a Todo task to document the release process."*
2. The task appears in the sidebar under **Todo**.
3. Click it to see its details, change its category, reorder, edit, or delete it.

The agent decides when to track work: medium or long tasks get a backlog, while one-off actions and questions don't.

## Categories

Every backlog starts with these categories. A task's status is its category ID.

| Category | ID | Use for |
| --- | --- | --- |
| Todo | `todo` | Planned, not started |
| Doing | `doing` | In progress |
| Blocked | `blocked` | Stopped by a dependency or missing access |
| Review | `review` | Waiting for review |
| Waiting | `waiting` | Waiting for an external event or reply |
| Done | `done` | Completed |
| Cancelled | `cancelled` | Dropped on purpose, kept for context |

Rename, recolor, reorder, add, or remove categories with `/session-backlog-categories`. Only `done` and `cancelled` count as finished.

## Terminal UI

### Sidebar

The sidebar shows the scope, an **Add / Browse / Reorder** toolbar, and a preview of pending tasks grouped by category.

- Click a category title to collapse or expand it.
- Click a task to open its details.
- The preview shows 8 tasks by default; change that in **Settings → Sidebar preview**.
- If loading fails, the sidebar retries on its own; **Retry** forces it.

### Subagent panel

OpenCode hides the sidebar in subagent sessions, so the plugin opens a backlog panel there instead.

| Key | Action |
| --- | --- |
| `n` | Add a task |
| `b` | Browse all tasks |
| `r` | Reorder a task |
| `f` | Toggle fullscreen (only when the terminal is at least 108 columns wide) |

If OpenCode closes the panel (for example, to show a terminal), it stays closed. Reopen it from the command palette with **Show backlog panel**.

### Task browser

Open it with `/session-tasks`, **Browse**, or `b` in the panel. Tasks are grouped by category; typing filters the current page. `ctrl+f` searches titles, notes, and IDs across every page.

| Key | Action |
| --- | --- |
| `ctrl+f` | Search every task in the backlog |
| `ctrl+a` | Add a task |
| `ctrl+s` | Change the highlighted task's category |
| `ctrl+r` | Reorder the highlighted task |
| `ctrl+e` | Edit the highlighted task |
| `ctrl+d` | Delete the highlighted task |
| `ctrl+x` | Purge a category |

Task details show the category, ID, last update, and notes, with `c` category, `r` reorder, `e` edit, and `d` delete.

### Commands

| Command | Purpose |
| --- | --- |
| `/session-tasks` | Browse the selected backlog |
| `/session-task-add` | Add a task |
| `/session-task-move` | Change a task's category |
| `/session-task-reorder` | Move a task within its category |
| `/session-backlog-categories` | Manage categories |
| `/session-backlog-purge` | Delete every task in a category |
| `/session-backlogs` | Read-only history of this project's backlogs |
| `/backlog-scope` | Choose this session's scope |
| `/backlog-settings` | Settings, storage, and cleanup |
| `/backlog-export` | Export the backlog to Markdown |

Deleting tasks and purging categories always ask for confirmation.

## OpenCode Desktop

Desktop shows the same backlog in a side panel, updated live as the agent works. Open it from the task counter above the composer, or with `/session-tasks`.

- Click a task to read its notes, and right-click it to edit, move, or delete it.
- Drag tasks to reorder them or change their category. Right-click a category to rename, recolor, or move it.
- Search filters by title, notes, and ID.
- The scope menu switches between the session and project backlogs. The `...` menu has stored backlogs (read-only), Markdown export, and task detail.

![Task menu in the Desktop panel, light theme](https://raw.githubusercontent.com/KodraDev/opencode-backlog/main/docs/images/desktop-task-menu.png)

![Editing a task in OpenCode Desktop](https://raw.githubusercontent.com/KodraDev/opencode-backlog/main/docs/images/desktop-edit-task.png)

| Command | Purpose |
| --- | --- |
| `/session-tasks` | Open the backlog panel |
| `/session-task-add` | Add a task |
| `/backlog-export` | Export the backlog to Markdown |

Desktop asks for approval the first time it loads the panel, and again after each update. The task counter can be hidden in the plugin's settings. Storage cleanup, retention, and the default scope are only in the terminal UI.

## Scope

| Scope | Behavior |
| --- | --- |
| **Session** (default) | Each session has its own backlog |
| **Project** | All sessions in the project share one backlog |

Change it per session with `/backlog-scope`, or set the default in Settings. Switching scope only selects another backlog; it never moves, merges, or deletes tasks.

## Settings

Open `/backlog-settings`. Settings apply **globally** or per **project** (project overrides global).

| Setting | Default | Meaning |
| --- | --- | --- |
| Task detail | Lightweight | **Lightweight**: short notes (max 200 characters), fewer tokens. **Detailed**: objectives, progress, and next steps for long work. |
| Retention | 90 days | Inactive *session* backlogs containing only finished tasks are deleted after this many days. `0` disables it. |
| Default scope | Session | Scope for sessions without their own choice |
| Sidebar preview | 8 tasks | Stored per terminal, not on the server |

Plugin `options` set the initial global values:

| Option | Values |
| --- | --- |
| `defaultMode` | `"session"` (default) or `"project"` |
| `taskDetail` | `"lightweight"` (default) or `"detailed"` |
| `retentionDays` | Non-negative integer, default `90` |
| `databasePath` | Absolute path to the SQLite file |

## Agent tools

| Tool | Purpose |
| --- | --- |
| `session_backlog_list` | List tasks (hides finished tasks unless `activeOnly: false`) |
| `session_backlog_get` | Read one task with full notes |
| `session_backlog_add` | Add a task |
| `session_backlog_update` | Edit a title or notes |
| `session_backlog_move` | Change category or position |
| `session_backlog_remove` | Delete a task (needs user authorization) |
| `session_backlog_category_add` / `_update` / `_move` / `_remove` / `_purge` | Manage categories |

Tools use the calling session's scope automatically.

## Data and storage

Everything lives in one SQLite database on the OpenCode server:

```text
~/.local/share/opencode/kodradev-opencode-backlog/backlog.sqlite
```

`$XDG_DATA_HOME` replaces `~/.local/share` when set.

<details>
<summary>Retention, cleanup, and export details</summary>

**Automatic retention** runs when the plugin loads and then daily. It only deletes *session* backlogs that are inactive and contain no pending tasks. Project backlogs and any backlog with pending tasks (including Blocked, Review, and Waiting) are never deleted automatically. Deletion is permanent.

**Manual cleanup** (Settings → Storage) shows disk usage and deletes `done`/`cancelled` tasks unchanged for more than 24 hours, after confirmation. It then compacts the database, which can briefly block writes and needs free disk space up to twice the database size.

**Export** (`/backlog-export`) writes a Markdown checklist to `.opencode/backlog-exports/` in the project directory on the server.

Schema version 4 is not readable by older releases. Back up the database before upgrading if you might downgrade.

</details>

## Updating

`@latest` does not upgrade automatically; OpenCode may keep a cached copy. To update explicitly:

```sh
opencode plugin update kodradev-opencode-backlog@latest
```

Pin an exact version for reproducible installs.

## Development

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run dev
```

`pnpm run dev` rebuilds `dist/` when `src/`, `gui/`, or `skills/` change, then touches the local wrappers in `.opencode/plugins/kodradev-backlog-dev/` so OpenCode reloads them. Changes to modules imported by the entry files (for example `backlog.ts`) may still need an OpenCode restart.

Opening OpenCode in this repository loads the development build with its own database, `.opencode/backlog-dev.sqlite`; your real backlog is untouched.

| Command | Purpose |
| --- | --- |
| `pnpm run typecheck:src` | Type-check the source |
| `pnpm run build` | Build `dist/` |

Desktop compiles the files in `gui/` itself; the build only copies them, with `src/backlog.ts`, to `dist/gui`. To try them without the approval prompt, run `opencode-desktop --plugin-dir <path to dist/gui>`.

## License

MIT. Fork of [sachahjkl/opencode-backlog](https://github.com/sachahjkl/opencode-backlog); original attribution is in [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
