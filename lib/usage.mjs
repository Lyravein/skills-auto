// Usage tracking, Stop transcript processing, and idle plugin sweep for skills-auto.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import { DEFAULT_CONFIG } from "./config.mjs"
import { sessionKey } from "./state.mjs"
import { disablePlugin, scanPlugins } from "./plugins.mjs"
const USAGE_FILE = "usage.json"
const SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/
const ALLOWED_ROOTS = [".gemini", ".antigravity", ".claude"]
const NUMERIC_FIELDS = new Set(["firstSeen", "lastUsed", "disabledAt", "uses", "offset"])
const STOP_CHARS = new Set(["/", '"', "'", " ", "\t", "\n", ",", "}", "]", ":"])
const NUL = String.fromCharCode(0)
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const compareNames = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const isSafeName = (name) => typeof name === "string" && name !== "." && name !== ".." && SAFE_NAME_RE.test(name)
const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest("hex")
const stopResult = (skipped = null, recorded = [], offset = null) => ({ ok: true, skipped, recorded, offset })
const emptyUsage = () => ({ version: 1, cursors: {}, plugins: {}, trackedOnDemand: {} })
const safeStat = (target) => { try { return fs.statSync(target) } catch { return null } }
const realOrResolve = (target) => { try { return fs.realpathSync(target) } catch { return path.resolve(target) } }
const isInsideRoots = (candidate, roots) => roots.some((root) => candidate === root || candidate.startsWith(root + path.sep))
const hasParentSegment = (raw) => raw.split("\\").join("/").split("/").includes("..")
const argsTextOf = (argsValue) => (typeof argsValue === "string" ? argsValue : JSON.stringify(argsValue ?? {})).split("\\").join("/")

export function resolveDataDir({ config = DEFAULT_CONFIG, env = process.env, home = null } = {}) {
  try {
    const homeDir = (isObject(env) && env.HOME) || (typeof home === "string" && home ? home : os.homedir())
    const configured = typeof config?.switcher?.dataDir === "string" ? config.switcher.dataDir : ""
    const raw = configured || (isObject(env) && env.SKILLS_AUTO_DATA_DIR) || ""
    if (!raw) return path.resolve(path.join(homeDir, ".cache", "skills-auto"))
    const expanded = raw === "~" ? homeDir : raw.startsWith("~/") ? path.join(homeDir, raw.slice(2)) : raw
    return configured ? path.resolve(homeDir, expanded) : path.resolve(expanded)
  } catch { return path.resolve(path.join(os.homedir(), ".cache", "skills-auto")) }
}

export function usageFilePath(dir) {
  return path.join(dir, USAGE_FILE)
}
function sanitizeMap(section) {
  if (!isObject(section)) return {}
  const keep = ([field, value]) => !NUMERIC_FIELDS.has(field) || Number.isFinite(value)
  const entries = Object.entries(section).filter(([, entry]) => isObject(entry))
  return Object.fromEntries(entries.map(([key, entry]) => [key, Object.fromEntries(Object.entries(entry).filter(keep))]))
}
export function loadUsage(dataDir) {
  try {
    if (typeof dataDir !== "string" || !dataDir) return emptyUsage()
    const parsed = JSON.parse(fs.readFileSync(usageFilePath(dataDir), "utf8"))
    return { version: 1, cursors: sanitizeMap(parsed?.cursors), plugins: sanitizeMap(parsed?.plugins), trackedOnDemand: sanitizeMap(parsed?.trackedOnDemand) }
  } catch { return emptyUsage() }
}
export function saveUsageAtomic(dataDir, usage) {
  if (typeof dataDir !== "string" || !dataDir) return false
  const tmp = `${usageFilePath(dataDir)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  try {
    fs.mkdirSync(dataDir, { recursive: true })
    fs.writeFileSync(tmp, JSON.stringify(usage ?? {}))
    fs.renameSync(tmp, usageFilePath(dataDir))
    return true
  } catch {
    try { fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    return false
  }
}
export function recordOnDemand(dataDir, pluginName, { now = Date.now() } = {}) {
  try {
    if (!isSafeName(pluginName)) return false
    const usage = loadUsage(dataDir)
    const prev = usage.plugins[pluginName] ?? {}
    const prevTracked = usage.trackedOnDemand[pluginName] ?? {}
    const seen = Number.isFinite(prevTracked.firstSeen) ? prevTracked.firstSeen : now
    usage.plugins[pluginName] = { ...prev, firstSeen: Number.isFinite(prev.firstSeen) ? prev.firstSeen : now, lastUsed: now, uses: (Number.isFinite(prev.uses) ? prev.uses : 0) + 1 }
    usage.trackedOnDemand[pluginName] = { firstSeen: seen, lastUsed: now }
    return saveUsageAtomic(dataDir, usage)
  } catch { return false }
}
function resolveAllowedRoots({ home, allowedRoots }) {
  if (Array.isArray(allowedRoots)) return allowedRoots.filter((r) => typeof r === "string" && r).map(realOrResolve)
  const base = typeof home === "string" && home ? home : os.homedir()
  return ALLOWED_ROOTS.map((rel) => realOrResolve(path.join(base, rel)))
}
function resolveTranscript(input, roots) {
  const raw = input?.transcriptPath ?? input?.transcript_path
  if (typeof raw !== "string" || !raw) return { skipped: "no-transcript" }
  if (raw.includes(NUL) || hasParentSegment(raw)) return { skipped: "transcript-outside-allowed-roots" }
  const resolved = path.resolve(raw)
  const stat = safeStat(resolved)
  if (!stat || !stat.isFile()) return { skipped: isInsideRoots(resolved, roots) ? "unreadable-transcript" : "transcript-outside-allowed-roots" }
  try {
    const real = fs.realpathSync(resolved)
    return isInsideRoots(real, roots) ? { path: real, size: stat.size } : { skipped: "transcript-outside-allowed-roots" }
  } catch { return { skipped: "unreadable-transcript" } }
}
function readBytes(file, start, length) {
  if (length <= 0) return Buffer.alloc(0)
  const buffer = Buffer.alloc(length)
  const fd = fs.openSync(file, "r")
  try { return buffer.subarray(0, fs.readSync(fd, buffer, 0, length, start)) } finally { fs.closeSync(fd) }
}
function cursorKey(input) {
  const id = input?.session_id ?? input?.sessionID ?? input?.sessionId ?? input?.conversationId ?? ""
  return sha256(sessionKey({ sessionId: id, cwd: input?.cwd ?? input?.workspacePaths?.[0] ?? process.cwd() })).slice(0, 16)
}

function collectToolRecords(value, records, depth = 0) {
  if (depth > 8 || !value || typeof value !== "object") return
  if (Array.isArray(value)) return value.forEach((item) => collectToolRecords(item, records, depth + 1))
  const fn = isObject(value.function) ? value.function : {}
  const calls = Array.isArray(value.tool_calls) ? value.tool_calls : []
  for (const item of calls.filter(isObject)) {
    const itemFn = isObject(item.function) ? item.function : {}
    const name = itemFn.name ?? item.name ?? item.tool_name
    if (typeof name === "string" && name) records.push({ name, args: itemFn.arguments ?? item.arguments ?? item.input ?? {} })
  }
  const isCall = ["tool_call", "tool_use", "function_call"].includes(value.type)
  const name = isCall ? value.name ?? fn.name ?? value.tool_name : value.tool_name
  if (typeof name === "string" && name) records.push({ name, args: value.input ?? value.arguments ?? value.args ?? {} })
  for (const [key, child] of Object.entries(value)) if (key !== "tool_calls" && child && typeof child === "object") collectToolRecords(child, records, depth + 1)
}

function pathPluginNames(argsText) {
  const names = []
  const marker = "/plugins/"
  const stop = (index) => index >= argsText.length || STOP_CHARS.has(argsText[index])
  for (let index = argsText.indexOf(marker); index !== -1; index = argsText.indexOf(marker, index + marker.length)) {
    const start = index + marker.length
    let end = start
    while (!stop(end)) end++
    if (end > start) names.push(argsText.slice(start, end))
  }
  return names
}

function detectNames(record, known) {
  const found = []
  const lowerName = record.name.toLowerCase()
  const args = isObject(record.args) ? record.args : {}
  const pathNames = pathPluginNames(argsTextOf(record.args))
  const pick = (values) => values.filter((value) => typeof value === "string" && value)
  if (lowerName.includes("read") || lowerName === "call_mcp_tool" || lowerName.includes("subagent")) found.push(...pathNames)
  if (lowerName.startsWith("mcp_")) {
    for (const name of known) if (lowerName === `mcp_${name.toLowerCase()}` || lowerName.startsWith(`mcp_${name.toLowerCase()}_`)) found.push(name)
  }
  if (lowerName === "call_mcp_tool") found.push(...pick([args.server, args.plugin, args.name]))
  if (lowerName.includes("subagent")) found.push(...pick([args.plugin]))
  return found
}
export function processStopEvent({ input = {}, dataDir, config = DEFAULT_CONFIG, home = os.homedir(), now = Date.now(), allowedRoots = null } = {}) {
  try {
    if (typeof dataDir !== "string" || !dataDir) return stopResult("error")
    const guard = resolveTranscript(input, resolveAllowedRoots({ home, allowedRoots }))
    if (guard.skipped) return stopResult(guard.skipped)
    const usage = loadUsage(dataDir)
    const key = cursorKey(input)
    const cursor = usage.cursors[key] ?? null
    const prevOffset = cursor && cursor.transcriptPath === guard.path && Number.isInteger(cursor.offset) && cursor.offset >= 0 ? cursor.offset : 0
    const startOffset = guard.size < prevOffset ? 0 : prevOffset
    const chunk = readBytes(guard.path, startOffset, guard.size - startOffset)
    const lastNewline = chunk.lastIndexOf(10)
    if (lastNewline < 0) {
      if (startOffset !== prevOffset) { usage.cursors[key] = { transcriptPath: guard.path, offset: startOffset, updatedAt: now }; saveUsageAtomic(dataDir, usage) }
      return stopResult(null, [], startOffset)
    }
    const records = []
    for (const line of chunk.subarray(0, lastNewline + 1).toString("utf8").split("\n")) {
      if (!line.trim()) continue
      try { collectToolRecords(JSON.parse(line), records) } catch { /* malformed lines are ignored */ }
    }
    const known = new Set([...Object.keys(usage.plugins), ...Object.keys(usage.trackedOnDemand), ...records.flatMap((record) => pathPluginNames(argsTextOf(record.args)))])
    const detected = new Set()
    for (const record of records) for (const name of detectNames(record, known)) if (isSafeName(name)) detected.add(name)
    for (const name of detected) {
      const prev = usage.plugins[name] ?? {}
      usage.plugins[name] = { ...prev, firstSeen: Number.isFinite(prev.firstSeen) ? prev.firstSeen : now, lastUsed: now, uses: (Number.isFinite(prev.uses) ? prev.uses : 0) + 1 }
      if (usage.trackedOnDemand[name]) usage.trackedOnDemand[name] = { ...usage.trackedOnDemand[name], lastUsed: now }
    }
    const newOffset = startOffset + lastNewline + 1
    usage.cursors[key] = { transcriptPath: guard.path, offset: newOffset, updatedAt: now }
    saveUsageAtomic(dataDir, usage)
    return stopResult(null, [...detected].sort(compareNames), newOffset)
  } catch { return stopResult("error") }
}

export function sweepIdlePlugins({ dataDir, config = DEFAULT_CONFIG, now = Date.now(), spawnImpl = spawnSync, home = os.homedir(), configPath = null } = {}) {
  const result = { disabled: [], pending: [], kept: [], cleaned: [], errors: [] }
  try {
    const switcher = isObject(config?.switcher) ? config.switcher : DEFAULT_CONFIG.switcher
    if (switcher.autoDisable !== "idle" || typeof dataDir !== "string" || !dataDir) return result
    const usage = loadUsage(dataDir)
    const scan = scanPlugins({ home, configPath, switcher })
    const byName = new Map((Array.isArray(scan?.plugins) ? scan.plugins : []).map((plugin) => [plugin.name, plugin]))
    const keepSet = new Set(Array.isArray(switcher.keep) ? switcher.keep : [])
    const ignoreSet = new Set(Array.isArray(switcher.ignore) ? switcher.ignore : [])
    const idleMs = (Number.isFinite(switcher.idleMinutes) ? switcher.idleMinutes : DEFAULT_CONFIG.switcher.idleMinutes) * 60000
    let mutated = false
    for (const name of Object.keys(usage.trackedOnDemand).sort(compareNames)) {
      const entry = usage.trackedOnDemand[name]
      const scanned = byName.get(name)
      if (keepSet.has(name) || ignoreSet.has(name)) { result.kept.push(name); continue }
      if (!scanned || scanned.enabled === false) { delete usage.trackedOnDemand[name]; result.cleaned.push(name); mutated = true; continue }
      const pluginUsage = usage.plugins[name] ?? {}
      const stamps = [pluginUsage.lastUsed, entry.lastUsed, entry.firstSeen].filter((value) => Number.isFinite(value))
      const lastUsed = stamps.length > 0 ? Math.max(...stamps) : now
      if (now - lastUsed < idleMs) { result.pending.push(name); continue }
      const disabled = disablePlugin(name, { spawnImpl })
      if (!disabled.ok) { result.errors.push({ name, error: disabled.error }); continue }
      delete usage.trackedOnDemand[name]
      usage.plugins[name] = { ...pluginUsage, lastUsed, disabledAt: now }
      result.disabled.push(name)
      mutated = true
    }
    if (mutated) saveUsageAtomic(dataDir, usage)
    return result
  } catch { return result }
}
