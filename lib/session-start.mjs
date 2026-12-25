// SessionStart alert builder for the Antigravity plugin switcher.
import os from "node:os"
import { spawnSync } from "node:child_process"
import { DEFAULT_CONFIG } from "./config.mjs"
import { scanPlugins } from "./plugins.mjs"
import { loadUsage, resolveDataDir, saveUsageAtomic, sweepIdlePlugins } from "./usage.mjs"

const DAY_MS = 86400000
const WRAP_OPEN = "<skills_auto_switcher>"
const WRAP_CLOSE = "</skills_auto_switcher>"
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const finiteOr = (value, fallback) => (Number.isFinite(value) ? value : fallback)
const listOf = (value) => (Array.isArray(value) ? value : [])

export function buildSessionStartMessage({
  home = os.homedir(),
  config = DEFAULT_CONFIG,
  cwd = process.cwd(),
  dataDir = null,
  now = Date.now(),
  spawnImpl = spawnSync,
  configPath = null,
} = {}) {
  try {
    void cwd // accepted for API compatibility; alerts do not depend on cwd
    const switcher = config?.switcher
    if (!switcher?.enabled) return ""
    const dir = dataDir || resolveDataDir({ config, home })
    let sweep = { disabled: [], errors: [] }
    if (switcher.autoDisable === "idle") {
      sweep = sweepIdlePlugins({ dataDir: dir, config, now, spawnImpl, home, configPath }) ?? sweep
    }
    const usage = loadUsage(dir)
    const scan = scanPlugins({ home, configPath, switcher })
    const plugins = listOf(scan?.plugins).slice().sort((a, b) => cmp(a.name, b.name))
    const byName = new Map(plugins.map((plugin) => [plugin.name, plugin]))
    const keepSet = new Set(listOf(switcher.keep))
    const idleMinutes = finiteOr(switcher.idleMinutes, DEFAULT_CONFIG.switcher.idleMinutes)
    const thresholdTokens = finiteOr(switcher.thresholdTokens, DEFAULT_CONFIG.switcher.thresholdTokens)
    const staleDays = finiteOr(switcher.staleDays, DEFAULT_CONFIG.switcher.staleDays)
    const idleMs = idleMinutes * 60000
    let mutated = false

    // Reconcile tracked entries against the current scan.
    for (const name of Object.keys(usage.trackedOnDemand)) {
      const scanned = byName.get(name)
      if (!scanned || scanned.enabled === false) {
        delete usage.trackedOnDemand[name]
        mutated = true
      }
    }

    // Missing timestamps get a grace record and do not alert this run.
    const graceSkipped = new Set()
    for (const [name, entry] of Object.entries(usage.trackedOnDemand)) {
      if (Number.isFinite(entry.lastUsed) || Number.isFinite(entry.firstSeen)) continue
      const prev = isObject(usage.plugins[name]) ? usage.plugins[name] : {}
      usage.plugins[name] = { ...prev, firstSeen: now }
      usage.trackedOnDemand[name] = { ...entry, firstSeen: now, lastUsed: now }
      graceSkipped.add(name)
      mutated = true
    }

    const lines = []
    const disabledNames = listOf(sweep?.disabled).filter((name) => typeof name === "string").sort(cmp)
    for (const name of disabledNames) {
      lines.push(`- [auto-disabled] ${name} (idle >= ${idleMinutes}m)`)
    }
    const failedNames = []
    for (const err of listOf(sweep?.errors)) {
      const name = isObject(err) ? err.name : err
      if (typeof name === "string" && name) failedNames.push(name)
    }
    failedNames.sort(cmp)
    for (const name of failedNames) {
      lines.push(`- [idle-disable-failed] ${name} (idle disable failed; retry or run /switch-reset)`)
    }

    if (switcher.autoDisable === "manual") {
      for (const name of Object.keys(usage.trackedOnDemand).sort(cmp)) {
        if (graceSkipped.has(name) || keepSet.has(name)) continue
        const scanned = byName.get(name)
        if (!scanned || scanned.enabled !== true || scanned.ignored) continue
        const entry = usage.trackedOnDemand[name] ?? {}
        const stamps = [entry.lastUsed, entry.firstSeen].filter((value) => Number.isFinite(value))
        if (stamps.length === 0 || now - Math.max(...stamps) < idleMs) continue
        const since = Number.isFinite(entry.firstSeen) ? entry.firstSeen : now
        lines.push(
          `- [forgotten-on-demand] ${name} enabled since ${new Date(since).toISOString()}; run /switch-reset or disable it`,
        )
      }
    }

    for (const plugin of plugins) {
      if (plugin.enabled !== true || plugin.ignored) continue
      const tokens = finiteOr(plugin.tokens, 0)
      if (tokens > thresholdTokens) {
        lines.push(
          `- [heavy-active] ${plugin.name} uses ~${tokens} tokens (> ${thresholdTokens}); consider: agy plugin disable ${plugin.name}`,
        )
      }
    }

    for (const plugin of plugins) {
      if (plugin.enabled !== true || plugin.ignored) continue
      const lastUsed = usage.plugins[plugin.name]?.lastUsed
      if (!Number.isFinite(lastUsed)) continue
      const elapsed = now - lastUsed
      if (elapsed < staleDays * DAY_MS) continue
      lines.push(
        `- [stale-active] ${plugin.name} unused for ${Math.floor(elapsed / DAY_MS)} days; consider disabling`,
      )
    }

    const overrides = isObject(switcher.overrides) ? switcher.overrides : {}
    for (const name of Object.keys(overrides).sort(cmp)) {
      const override = overrides[name]
      if (typeof override !== "string") continue
      const scanned = byName.get(name)
      if (!scanned) {
        lines.push(`- [mode-drift] ${name} override=${override} plugin=missing`)
      } else if (!scanned.ignored && scanned.autoMode !== override) {
        lines.push(`- [mode-drift] ${name} auto=${scanned.autoMode} override=${override}`)
      }
    }

    if (switcher.emitCatalog === true) {
      for (const plugin of plugins) {
        if (plugin.enabled !== false || plugin.ignored || plugin.mode === "ui-only") continue
        const skillIds = listOf(plugin.skillIds)
        const skill = skillIds.length > 0 ? skillIds[0] : "-"
        const tokens = finiteOr(plugin.tokens, 0)
        lines.push(
          `- [disabled-plugin] ${plugin.name} mode=${plugin.mode} tokens=${tokens} skill=${skill}`,
        )
      }
    }

    if (mutated) saveUsageAtomic(dir, usage)
    if (lines.length === 0) return ""
    return `${WRAP_OPEN}\n${lines.join("\n")}\n${WRAP_CLOSE}`
  } catch {
    return ""
  }
}