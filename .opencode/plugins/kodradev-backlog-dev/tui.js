// Cache-bust dist so a reload after `pnpm run dev` rebuilds picks up the new TUI module.
// Modules imported by dist/tui.js keep their cached copy until OpenCode restarts.
const { default: backlog } = await import(`../../../dist/tui.js?v=${Date.now()}`)

export default { ...backlog, id: "kodradev.backlog-dev.tui" }
