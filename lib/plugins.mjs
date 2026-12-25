// Antigravity plugin state, capability classification, token estimates, and audit report.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"

import { DEFAULT_CONFIG } from "./config.mjs"

const SKIP_DIRS = new Set(["upstream", "inactive-skills", "node_modules"])
const MODES = new Set(["direct-read", "enable-subagent", "ui-only"])
const MAX_DEPTH = 6
const BYTES_PER_TOKEN = 4
const DISABLE_TIMEOUT_MS = 5000
const SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/
const REPORT_HEADER = ["| Plugin | Enabled | Mode | Tokens | Skills |", "| --- | --- | --- | --- | --- |"]
const CAPABILITY_FILES = [
  "mcp_config.json", "mcp.json", "rules/AGENTS.md",
  "rules/GEMINI.md", "hooks.json", "hooks/hooks.json",
]
const RULE_FILES = ["AGENTS.md", "GEMINI.md"]

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function isHidden(name) {
  return name.startsWith(".")
}

const compareNames = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const safeStat = (target) => { try { return fs.statSync(target) } catch { return null } }
const realOrResolve = (target) => { try { return fs.realpathSync(target) } catch { return path.resolve(target) } }
const isFile = (target) => Boolean(safeStat(target)?.isFile())
const isDirectory = (target) => Boolean(safeStat(target)?.isDirectory())

export function readEnabledPlugins({ home = os.homedir(), configPath = null } = {}) {
  try {
    const base = typeof home === "string" && home ? home : os.homedir()
    const file =
      typeof configPath === "string" && configPath
        ? configPath
        : path.join(base, ".gemini", "config", "config.json")
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    if (!isObject(parsed) || !isObject(parsed.plugins)) return {}
    const out = {}
    for (const name of Object.keys(parsed.plugins)) {
      const value = parsed.plugins[name]
      const disabled =
        value === false || (isObject(value) && (value.enabled === false || value.disabled === true))
      out[name] = !disabled
    }
    return out
  } catch {
    return {}
  }
}

function resolveManifestPath(pluginDir) {
  if (!pluginDir) return ""
  const candidates = [
    path.join(pluginDir, ".antigravity-plugin", "plugin.json"),
    path.join(pluginDir, "plugin.json"),
  ]
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return ""
}

function readManifest(manifestPath) {
  if (!manifestPath) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function hasNonHiddenEntry(dir) {
  try {
    return fs.readdirSync(dir).some((name) => !isHidden(name))
  } catch {
    return false
  }
}

function collectSkills(pluginDir) {
  const found = []
  const root = path.join(pluginDir, "skills")
  if (!isDirectory(root)) return found
  const visited = new Set()
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length > 0) {
    const frame = stack.pop()
    const real = realOrResolve(frame.dir)
    if (visited.has(real)) continue
    visited.add(real)
    let entries
    try {
      entries = fs.readdirSync(frame.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const name = entry.name
      if (isHidden(name) || SKIP_DIRS.has(name)) continue
      const full = path.join(frame.dir, name)
      const st = safeStat(full)
      if (!st) continue
      if (st.isDirectory()) {
        const skillFile = path.join(full, "SKILL.md")
        if (isFile(skillFile)) found.push({ id: name, file: skillFile })
        else if (frame.depth < MAX_DEPTH) stack.push({ dir: full, depth: frame.depth + 1 })
      } else if (st.isFile() && frame.depth === 0 && name.toLowerCase().endsWith(".md")) {
        found.push({ id: name.slice(0, -3), file: full })
      }
    }
  }
  found.sort((a, b) => compareNames(a.id, b.id))
  return found
}

export function classifyPluginMode({ pluginDir, manifest = null } = {}) {
  try {
    if (typeof pluginDir !== "string" || !pluginDir) return "ui-only"
    if (hasNonHiddenEntry(path.join(pluginDir, "agents"))) return "enable-subagent"
    for (const rel of CAPABILITY_FILES) {
      if (isFile(path.join(pluginDir, rel))) return "enable-subagent"
    }
    return collectSkills(pluginDir).length > 0 ? "direct-read" : "ui-only"
  } catch {
    return "ui-only"
  }
}

export function estimatePlugin({ pluginDir, name = null, manifestPath = null } = {}) {
  const dir = typeof pluginDir === "string" ? pluginDir : ""
  const pluginName = typeof name === "string" && name ? name : path.basename(dir)
  const chosen =
    typeof manifestPath === "string" && manifestPath ? manifestPath : resolveManifestPath(dir)
  let autoMode = "ui-only"
  let skills = []
  let bytes = 0
  try {
    autoMode = classifyPluginMode({ pluginDir: dir, manifest: readManifest(chosen) })
    skills = collectSkills(dir)
    const rulesFiles = RULE_FILES.map((rel) => path.join(dir, "rules", rel)).filter(isFile)
    for (const file of [...skills.map((skill) => skill.file), ...rulesFiles]) {
      const st = safeStat(file)
      if (st && st.isFile()) bytes += st.size
    }
  } catch {
    // estimates fail open with zero bytes
  }
  return {
    name: pluginName,
    dir,
    manifestPath: chosen,
    mode: autoMode,
    autoMode,
    modeSource: "auto",
    skillIds: skills.map((skill) => skill.id),
    bytes,
    tokens: Math.ceil(bytes / BYTES_PER_TOKEN),
  }
}

export function scanPlugins({
  home = os.homedir(),
  configPath = null,
  switcher = DEFAULT_CONFIG.switcher,
} = {}) {
  try {
    const base = typeof home === "string" && home ? home : os.homedir()
    const root = path.join(base, ".gemini", "config", "plugins")
    let names
    try {
      names = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((entry) => !isHidden(entry.name) && isDirectory(path.join(root, entry.name)))
        .map((entry) => entry.name)
    } catch {
      return { ok: true, plugins: [] }
    }
    names.sort(compareNames)
    const enabledMap = readEnabledPlugins({ home: base, configPath })
    const overrides = isObject(switcher?.overrides) ? switcher.overrides : {}
    const ignoreList = Array.isArray(switcher?.ignore) ? switcher.ignore : []
    const ignoreSet = new Set(ignoreList.filter((value) => typeof value === "string"))
    const plugins = []
    for (const name of names) {
      const estimate = estimatePlugin({ pluginDir: path.join(root, name), name })
      let enabled
      if (Object.prototype.hasOwnProperty.call(enabledMap, name)) {
        enabled = enabledMap[name] === true
      } else {
        enabled = readManifest(estimate.manifestPath)?.disabled !== true
      }
      let mode = estimate.autoMode
      let modeSource = "auto"
      if (Object.prototype.hasOwnProperty.call(overrides, name) && MODES.has(overrides[name])) {
        mode = overrides[name]
        modeSource = "override"
      }
      plugins.push({ ...estimate, mode, modeSource, enabled, ignored: ignoreSet.has(name) })
    }
    return { ok: true, plugins }
  } catch {
    return { ok: true, plugins: [] }
  }
}

export function formatScanReport(
  scan,
  { thresholdTokens = DEFAULT_CONFIG.switcher.thresholdTokens } = {},
) {
  try {
    const plugins = Array.isArray(scan?.plugins) ? scan.plugins : []
    const lines = [...REPORT_HEADER]
    let totalTokens = 0
    const heavy = []
    for (const plugin of plugins) {
      const enabled = plugin?.enabled ? "yes" : "no"
      const mode = plugin?.ignored ? `${plugin.mode} (ignored)` : plugin?.mode
      const tokens = Number.isFinite(plugin?.tokens) ? plugin.tokens : 0
      const skillIds = Array.isArray(plugin?.skillIds) ? plugin.skillIds : []
      totalTokens += tokens
      const skillsText = skillIds.length > 0 ? skillIds.join(", ") : "-"
      lines.push(`| ${plugin?.name} | ${enabled} | ${mode} | ${tokens} | ${skillsText} |`)
      if (tokens > thresholdTokens) heavy.push(String(plugin?.name))
    }
    lines.push(`| Total | ${plugins.length} plugins | | ${totalTokens} | |`)
    if (heavy.length > 0) {
      heavy.sort(compareNames)
      lines.push("")
      lines.push(`Heavy plugins over ${thresholdTokens} tokens: ${heavy.join(", ")}`)
    }
    return lines.join("\n")
  } catch {
    return REPORT_HEADER.join("\n")
  }
}

export function disablePlugin(name, { spawnImpl = spawnSync } = {}) {
  const label = typeof name === "string" ? name : String(name)
  if (typeof name !== "string" || name === "." || name === ".." || !SAFE_NAME_RE.test(name)) {
    return { ok: false, name: label, status: null, error: "invalid-name" }
  }
  try {
    const result = spawnImpl("agy", ["plugin", "disable", name], {
      encoding: "utf8",
      shell: false,
      timeout: DISABLE_TIMEOUT_MS,
    })
    const status = result?.status ?? null
    if (result?.error) {
      return { ok: false, name, status, error: String(result.error?.message ?? result.error) }
    }
    if (status === 0) return { ok: true, name, status: 0, error: null }
    return { ok: false, name, status, error: `exit-${status}` }
  } catch (err) {
    return { ok: false, name, status: null, error: String(err?.message ?? err) }
  }
}
