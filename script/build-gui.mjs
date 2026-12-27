import { cp, readFile, rm, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(fileURLToPath(new URL("..", import.meta.url)))
const source = resolve(root, "gui")
const outputs = [
  resolve(root, "dist/gui"),
  // Desktop ignores GUI exports that point outside the plugin directory.
  resolve(root, ".opencode/plugins/kodradev-backlog-dev/gui"),
]

const { version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))
const manifest = (await readFile(resolve(source, "plugin.toml"), "utf8"))
  .replace(/^# The build writes.*\n/m, "")
  .replace(/^version = .*$/m, `version = "${version}"`)

// Desktop compiles TypeScript itself, so the folder ships as source. It only loads files inside
// the folder, which is why the shared domain logic is copied in.
for (const output of outputs) {
  await rm(output, { recursive: true, force: true })
  await cp(source, output, { recursive: true, filter: (path) => basename(path) !== "tsconfig.json" })
  await cp(resolve(root, "src/backlog.ts"), resolve(output, "backlog.ts"))
  await writeFile(resolve(output, "plugin.toml"), manifest)
}
