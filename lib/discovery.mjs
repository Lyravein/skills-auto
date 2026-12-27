// Skill discovery, frontmatter YAML subset parsing, and root scanning.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_CONFIG } from "./config.mjs"
import { scanPlugins } from "./plugins.mjs"

export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const MAX_DEPTH = 6
const PLUGIN_SKIP_NAMES = new Set(["upstream", "inactive-skills"])
const PROJECT_SUBDIRS = [".agents/skills", ".agent/skills", ".opencode/skills", ".claude/skills"]
export const GLOBAL_SUBDIRS = [
  ".agents/skills", ".agent/skills", ".config/opencode/skills", ".opencode/skills", ".claude/skills",
  ".gemini/config/skills", ".gemini/antigravity/skills", ".gemini/antigravity-cli/skills",
  ".gemini/antigravity-ide/skills",
]

function unquote(value) {
  const v = String(value ?? "").trim()
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1).replace(/\\(["'\\])/g, "$1")
  }
  return v
}

// Strip a trailing YAML comment from a scalar, ignoring '#' inside quotes.
function stripInlineComment(raw) {
  const v = String(raw ?? "").trim()
  if (!v) return v
  let quote = null
  for (let i = 0; i < v.length; i++) {
    const ch = v[i]
    if (quote) {
      if (quote === '"' && ch === "\\") { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === "#" && (i === 0 || /\s/.test(v[i - 1]))) return v.slice(0, i).trimEnd()
  }
  return v
}

// Split a YAML flow list body on commas outside quoted strings.
function splitFlowItems(body) {
  const items = []
  let quote = null
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (quote) {
      if (quote === '"' && ch === "\\") { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === ",") {
      items.push(body.slice(start, i))
      start = i + 1
    }
  }
  items.push(body.slice(start))
  return items
}

function minIndent(lines) {
  let min = Infinity
  for (const line of lines) {
    if (!line.trim()) continue
    const m = /^[ \t]*/.exec(line)
    min = Math.min(min, m ? m[0].length : 0)
  }
  return min === Infinity ? 0 : min
}

// Fold plain scalar lines into one space-separated value.
function foldPlain(lines) {
  const parts = lines.map((line) => stripInlineComment(line).trim()).filter(Boolean)
  return unquote(parts.join(" ").replace(/\s+/g, " "))
}

function parseYamlSubset(lines) {
  const data = {}
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith("#")) { i++; continue }
    const colon = line.indexOf(":")
    if (colon <= 0) { i++; continue }
    const key = line.slice(0, colon)
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) { i++; continue }
    const rest = stripInlineComment(line.slice(colon + 1).trim())
    i++
    const cont = []
    while (i < lines.length) {
      const l = lines[i]
      if (!l.trim()) { cont.push(""); i++; continue }
      if (/^[ \t]/.test(l)) { cont.push(l); i++; continue }
      break
    }
    while (cont.length && cont[cont.length - 1] === "") cont.pop()
    if (/^[|>][+-]?$/.test(rest)) {
      const indent = minIndent(cont)
      const cleaned = cont.map((l) => (l === "" ? "" : l.slice(indent)))
      let value = rest.startsWith(">") ? cleaned.join(" ").replace(/\s+/g, " ") : cleaned.join("\n")
      if (!rest.endsWith("+")) value = value.trimEnd()
      data[key] = value.trim()
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      data[key] = splitFlowItems(rest.slice(1, -1)).map((s) => unquote(stripInlineComment(s))).filter(Boolean)
    } else if (rest === "") {
      const items = []
      const obj = {}
      const plain = []
      for (const l of cont) {
        const trimmed = l.trimStart()
        if (trimmed.startsWith("-") && trimmed.length > 1 && /\s/.test(trimmed[1])) {
          const value = unquote(stripInlineComment(trimmed.slice(1).trimStart()))
          if (value) items.push(value)
          continue
        }
        const colon = trimmed.indexOf(":")
        if (colon > 0 && /^[A-Za-z0-9_./-]+$/.test(trimmed.slice(0, colon))) {
          obj[trimmed.slice(0, colon)] = unquote(stripInlineComment(trimmed.slice(colon + 1).trimStart()))
          continue
        }
        if (l.trim()) plain.push(l)
      }
      data[key] = items.length ? items : Object.keys(obj).length ? obj : plain.length ? foldPlain(plain) : ""
    } else {
      data[key] = foldPlain([rest, ...cont])
    }
  }
  return data
}

export function parseFrontmatter(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "")
  const lines = src.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return { data: {}, body: src.trim() }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") { end = i; break }
  }
  if (end === -1) return { data: {}, body: src.trim() }
  return { data: parseYamlSubset(lines.slice(1, end)), body: lines.slice(end + 1).join("\n").trim() }
}

function normalizeList(value) {
  if (!value) return []
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean)
  return String(value).split(/[,\n]/).map((v) => v.trim()).filter(Boolean)
}

function statSafe(p) {
  try { return fs.statSync(p) } catch { return null }
}
function isFile(p) { return statSafe(p)?.isFile() === true }
function realpathSafe(p) {
  try { return fs.realpathSync(p) } catch { return path.resolve(p) }
}

export function parseSkillFile(filePath, idHint) {
  let raw
  try { raw = fs.readFileSync(filePath, "utf8") } catch { return null }
  const { data, body } = parseFrontmatter(raw)
  const id = idHint || (path.basename(filePath).toLowerCase() === "skill.md"
    ? path.basename(path.dirname(filePath))
    : path.basename(filePath, path.extname(filePath)))
  const name = String(data.name ?? "").trim() || id
  const description = String(data.description ?? "").trim()
  const triggers = normalizeList(data.triggers ?? data["when-to-use"] ?? data.when_to_use)
  const disable = data["disable-model-invocation"]
  const autoInvoke =
    disable === true || String(disable).toLowerCase() === "true"
      ? false
      : !(data.metadata && String(data.metadata["opencode/autoinvoke"]).toLowerCase() === "false")
  return {
    id, name, description, triggers, autoInvoke,
    summary: typeof data.summary === "string" ? data.summary.trim() : "",
    filePath: path.resolve(filePath), dir: path.dirname(path.resolve(filePath)),
    body,
  }
}

export function collectFromRoot(root, out, skipNames = null) {
  if (!statSafe(root)?.isDirectory()) return
  const visited = new Set()
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length) {
    const { dir, depth } = stack.pop()
    const real = realpathSafe(dir)
    if (visited.has(real)) continue
    visited.add(real)
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      if (ent.name.startsWith(".") || ent.name === "node_modules") continue
      if (skipNames?.has(ent.name)) continue
      const full = path.join(dir, ent.name)
      const est = statSafe(full)
      if (!est) continue
      if (est.isDirectory()) {
        const skillFile = path.join(full, "SKILL.md")
        if (isFile(skillFile)) out.push({ filePath: skillFile, id: ent.name })
        else if (depth < MAX_DEPTH) stack.push({ dir: full, depth: depth + 1 })
      } else if (est.isFile() && ent.name.toLowerCase().endsWith(".md") && depth === 0) {
        out.push({ filePath: full, id: ent.name.slice(0, -3) })
      }
    }
  }
}

export function expandHome(p, home) {
  if (!p) return p
  if (p === "~") return home
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2))
  return p
}

export function projectSkillRoots(cwd, home) {
  const roots = []
  const resolvedHome = path.resolve(home)
  const realHome = realpathSafe(resolvedHome)
  let dir = path.resolve(cwd)
  while (true) {
    for (const rel of PROJECT_SUBDIRS) roots.push(path.join(dir, rel))
    const parent = path.dirname(dir)
    if (parent === dir) break
    if (statSafe(path.join(dir, ".git")) !== null) break
    if (dir === resolvedHome || dir === realHome || realpathSafe(dir) === realHome) break
    if (parent === resolvedHome || parent === realHome) break
    dir = parent
  }
  return roots
}

export function pluginSkillRoots(home, switcher, scan = scanPlugins({ home, switcher })) {
  const entries = []
  for (const plugin of Array.isArray(scan?.plugins) ? scan.plugins : []) {
    if (plugin.mode === "ui-only" || plugin.name === "skills-auto") continue
    if (switcher.enabled !== true && plugin.enabled === false) continue
    entries.push({
      root: path.join(plugin.dir, "skills"),
      skipNames: PLUGIN_SKIP_NAMES,
      skillIds: new Set(plugin.skillIds),
      plugin: { name: plugin.name, enabled: plugin.enabled, mode: plugin.mode },
    })
  }
  return entries
}

export function discoverSkills({
  cwd = process.cwd(), home = os.homedir(), config = DEFAULT_CONFIG,
  includeGlobal = true, extraSkillDirs = [], host = "", diagnostics,
} = {}) {
  const projectRoots = projectSkillRoots(cwd, home)
  const switcher = config.switcher ?? DEFAULT_CONFIG.switcher
  const globalSubdirs = host === "opencode" ? GLOBAL_SUBDIRS.filter((r) => !r.startsWith(".gemini/")) : GLOBAL_SUBDIRS
  const globalRoots = includeGlobal ? globalSubdirs.map((rel) => path.join(home, rel)) : []
  const extraRoots = [...(config.extraSkillDirs ?? []), ...(extraSkillDirs ?? [])]
    .map((p) => expandHome(String(p), home))
    .map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p)))
  const roots = [...projectRoots, ...globalRoots, path.join(PKG_ROOT, "skills"), ...extraRoots]
  const entries = [
    ...roots.map((root) => ({ root })),
    ...(includeGlobal && host !== "opencode" ? pluginSkillRoots(home, switcher) : []),
  ]
  const disabled = new Set((config.disabledSkills ?? []).map((s) => String(s)))
  const seenIds = new Set()
  const seenFiles = new Set()
  const skills = []
  for (const entry of entries) {
    const detail = diagnostics && {root: entry.root, exists: !!statSafe(entry.root)?.isDirectory(), count: 0, skipped: []}
    if (detail) diagnostics.push(detail)
    const found = []
    collectFromRoot(entry.root, found, entry.skipNames)
    for (const item of found) {
      const skip = reason => detail?.skipped.push({id: item.id, reason})
      if (entry.skillIds && !entry.skillIds.has(item.id)) { skip('plugin-filter'); continue }
      const real = realpathSafe(item.filePath)
      if (seenFiles.has(real)) { skip('alias'); continue }
      seenFiles.add(real)
      if (seenIds.has(item.id)) { skip('duplicate'); continue }
      if (disabled.has(item.id)) { skip('disabled'); continue }
      const skill = parseSkillFile(item.filePath, item.id)
      if (!skill) { skip('unreadable'); continue }
      if (!skill.autoInvoke) { skip('auto-off'); continue }
      if (!skill.description) { skip('no-description'); continue }
      if (detail) detail.count++
      seenIds.add(skill.id)
      if (entry.plugin) skill.plugin = { ...entry.plugin }
      skills.push(skill)
    }
  }
  return skills
}
export { scanSkillFiles, hydrateSkillBody } from "./discovery-cache.mjs"
