import fs from "node:fs"
import path from "node:path"

const HOSTS = new Set(["opencode", "antigravity", "claude", "portable"])

export function detectHosts({ home, env = process.env, whichFn = () => null }) {
  const base = path.join(home, ".config")
  const found = []
  const available = (command) => { try { return Boolean(whichFn(command)) } catch { return false } }
  if (fs.existsSync(path.join(base, "opencode")) || available("opencode")) found.push("opencode")
  if (fs.existsSync(path.join(home, ".gemini/config")) || fs.existsSync(path.join(home, ".gemini")) || available("agy")) {
    found.push("antigravity")
  }
  if (fs.existsSync(path.join(home, ".claude")) || available("claude")) found.push("claude")
  return found
}

export function inspectSymlinkAction(linkPath, targetPath) {
  let stat
  try { stat = fs.lstatSync(linkPath) } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return { kind: "create", linkPath, targetPath, existingTarget: null }
    throw error
  }
  if (!stat.isSymbolicLink()) return { kind: "conflict-file", linkPath, targetPath, existingTarget: null }
  let existingTarget = null
  try { existingTarget = fs.readlinkSync(linkPath) } catch { /* lstat already established a link */ }
  const resolved = existingTarget && path.resolve(path.dirname(linkPath), existingTarget)
  return resolved === path.resolve(targetPath)
    ? { kind: "noop", linkPath, targetPath, existingTarget }
    : { kind: "conflict-symlink", linkPath, targetPath, existingTarget }
}

export function formatManualHostInstructions(hostId, pkgRoot) {
  if (hostId === "claude") return `Claude Code (manual): run claude --plugin-dir ${pkgRoot}. The package uses .claude-plugin/plugin.json and hooks/hooks.json; there is no doctor check.`
  if (hostId === "portable") return `Portable plugin (manual): add ${pkgRoot} as a plugin. The package uses plugin.json and hooks.json; there is no doctor check.`
  if (hostId === "antigravity-app" || hostId === "antigravity-ide") {
    return "Antigravity App and IDE are NOT verified. A successful config or symlink does not establish compatibility."
  }
  if (!HOSTS.has(hostId)) return `Unknown host: ${hostId}`
  return ""
}
