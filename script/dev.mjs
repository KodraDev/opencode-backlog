import { utimesSync, watch } from "node:fs"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
// OpenCode watches the local plugin wrappers, not dist/. Touching them after a
// successful build makes OpenCode reload the plugin; the wrappers cache-bust dist.
const wrappers = ["index.js", "tui.js"].map((file) => new URL(`../.opencode/plugins/kodradev-backlog-dev/${file}`, import.meta.url))

function touchWrappers() {
  const now = new Date()
  for (const wrapper of wrappers) {
    try { utimesSync(wrapper, now, now) }
    catch (error) { console.error(`Could not touch ${fileURLToPath(wrapper)}`, error) }
  }
}
let timer
let building = false
let pending = false

function build() {
  if (building) { pending = true; return }
  building = true
  console.log("Building local Backlog. OpenCode reloads changed local modules.")
  // Fixed command; no filenames or user input are interpolated into the shell.
  const child = spawn("pnpm run build", { cwd: root, shell: true, stdio: "inherit" })
  child.on("error", (error) => { console.error(error); process.exit(1) })
  child.on("exit", (code) => {
    building = false
    if (code !== 0) console.error("Build failed; fix the source before reloading OpenCode.")
    else if (!pending) touchWrappers()
    if (pending) { pending = false; build() }
  })
}

function changed() {
  clearTimeout(timer)
  timer = setTimeout(build, 250)
}

for (const directory of ["src/", "gui/", "skills/"]) {
  watch(new URL(`../${directory}`, import.meta.url), { recursive: true }, changed)
}
console.log("Watching src/, gui/, and skills/. Ctrl+C stops development builds.")
build()
