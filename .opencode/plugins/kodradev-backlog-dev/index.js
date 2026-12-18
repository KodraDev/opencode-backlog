import { fileURLToPath } from "node:url"

// Cache-bust dist so a reload after `pnpm run dev` rebuilds picks up the new server module.
// Modules imported by dist/index.js keep their cached copy until the service restarts.
const { default: backlog } = await import(`../../../dist/index.js?v=${Date.now()}`)

const databasePath = fileURLToPath(new URL("../../backlog-dev.sqlite", import.meta.url))

export default {
  ...backlog,
  id: "kodradev.backlog-dev",
  setup(context) {
    return backlog.setup({
      ...context,
      options: { ...context.options, databasePath },
    })
  },
}
