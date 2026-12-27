// Read-only aggregation of private trace records for terminal output.
import fs from "node:fs"
import path from "node:path"
import { MAX_TRACE_RECORDS, listTraceFiles, resolveTraceDir, safeId } from "./trace.mjs"
import { systemOneSection } from "./trace-stats-system-one.mjs"

const HOSTS = ["opencode", "antigravity", "claude", "portable", "default"]
const SOURCES = ["cli", "stdin", "plugin", "core"]
const REASONS = ["none", "below-threshold", "no-skills", "ambiguous", "resolver-failed", "error", "dedupe",
  "repeated-prompt", "chitchat", "empty", "reset", "empty-injection", "host-command"]
const LAYERS = ["exact", "embedding", "lexical", "llm", "skip", "error"]
const CONFIDENCES = ["high", "medium", "none"]
const DELIVERIES = ["hint", "text", "native", "mixed", "failed", "systemMessage", "none", "unknown"]
const INJECTION_MODES = ["full", "summary", "hint", "switch", "none"]
const SUMMARY_SOURCES = ["frontmatter", "extracted"]
const CACHES = ["hit", "miss", "rebuild", "invalid", "disabled"]
const ALLOWED_RESOLVERS = ["embedding", "llm", "system-one"]
const STATUSES = ["ok", "abstain", "unavailable", "failed", "error", "bad-response", "dimension-mismatch",
  "timeout", "network"]
const LATENCY_KEYS = ["total", "discovery", "index", "scoring", "resolver", "injection"]
const HEX16 = /^[a-f0-9]{16}$/
const HEX64 = /^[a-f0-9]{64}$/
const HTTP_STATUS = /^http-\d{3}$/
const HOUR = 3600000
const DAY = 24 * HOUR

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const pick = (value, allowed) => (allowed.includes(value) ? value : "other")

export function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const idx = (sorted.length - 1) * (p / 100)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}

const pct = (count, total) => (total > 0 ? `${((count / total) * 100).toFixed(1)}%` : "0.0%")

function validRecord(r) {
  return isObject(r) &&
    typeof r.timestamp === "string" && Number.isFinite(Date.parse(r.timestamp)) &&
    HOSTS.includes(r.host) &&
    typeof r.session === "string" && HEX16.test(r.session) &&
    typeof r.promptHash === "string" && HEX64.test(r.promptHash) &&
    typeof r.layer === "string" && typeof r.confidence === "string" && typeof r.source === "string" &&
    Array.isArray(r.selected) && r.selected.every((id) => typeof id === "string") &&
    isObject(r.ms)
}

function reasonOf(r) {
  if (r.reason === undefined || r.reason === null || r.reason === "") return "none"
  return pick(r.reason, REASONS)
}

function sortCounts(map) {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}

function tally(records, keyOf) {
  const map = new Map()
  for (const r of records) {
    const key = keyOf(r)
    if (key === undefined) continue
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  return sortCounts(map)
}

const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0
const sortedNumbers = (values) => values.filter(finite).sort((a, b) => a - b)
const round = (value, digits = 2) => value.toFixed(digits)

function describeNumbers(values, digits = 2) {
  if (values.length === 0) return "n=0"
  return `n=${values.length} p50=${round(percentile(values, 50), digits)} p95=${round(percentile(values, 95), digits)} max=${
    round(values.at(-1), digits)
  }`
}

function describeChars(values) {
  if (values.length === 0) return "n=0"
  const total = values.reduce((sum, value) => sum + value, 0)
  return `n=${values.length} total=${round(total, 1)} median=${round(percentile(values, 50), 1)} p95=${
    round(percentile(values, 95), 2)
  } max=${round(values.at(-1), 2)}`
}

function formatSpan(ms) {
  const seconds = Math.round(ms / 1000)
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const parts = []
  if (days) parts.push(`${days}d`)
  if (hours) parts.push(`${hours}h`)
  if (minutes) parts.push(`${minutes}m`)
  if (!days && !hours) parts.push(`${seconds % 60}s`)
  return parts.join(" ")
}

function resolverCounts(records) {
  const map = new Map()
  for (const r of records) {
    if (!Array.isArray(r.resolvers)) continue
    for (const entry of r.resolvers) {
      if (!isObject(entry)) continue
      const kind = pick(entry.kind, ALLOWED_RESOLVERS)
      const status = typeof entry.status === "string" && HTTP_STATUS.test(entry.status)
        ? entry.status
        : pick(entry.status, STATUSES)
      const key = `${kind}:${status}`
      map.set(key, (map.get(key) ?? 0) + 1)
    }
  }
  return sortCounts(map)
}

function breakdown(title, entries, total) {
  const lines = [`${title}:`]
  if (entries.length === 0) return [...lines, "  (none)"]
  for (const [key, count] of entries) lines.push(`  ${key}: ${count} (${pct(count, total)})`)
  return lines
}

export function stats({ host, stateDir, config, topN = 10 } = {}) {
  const dir = resolveTraceDir({ stateDir, config }).dir
  let files = []
  try {
    files = listTraceFiles(dir)
  } catch { /* missing or unreadable trace directory */ }
  const records = []
  let skipped = 0
  for (const name of files) {
    let r
    try {
      r = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))
    } catch {
      skipped += 1
      continue
    }
    if (!validRecord(r)) {
      skipped += 1
      continue
    }
    if (host && r.host !== host) continue
    records.push(r)
  }

  const n = records.length
  const times = records.map((r) => Date.parse(r.timestamp))
  const earliest = n ? Math.min(...times) : null
  const latest = n ? Math.max(...times) : null
  const span = n ? latest - earliest : 0
  const lines = []

  lines.push("skills-auto trace stats")
  lines.push(`host=${host || "all"} readable=${n} skipped=${skipped} files=${files.length} cap=${MAX_TRACE_RECORDS}`)
  lines.push(
    n
      ? `range=${new Date(earliest).toISOString()}..${new Date(latest).toISOString()} span=${formatSpan(span)}`
      : "range=none span=0s",
  )
  if (span > 0) {
    const hours = span / HOUR
    const rate = hours >= 1
      ? `${round(n / hours)} records/hour`
      : `${round(n / (span / DAY))} records/day`
    lines.push(`rate=${rate}`)
  } else {
    lines.push("rate=n/a")
  }
  if (n === 0) lines.push("note: no readable records found")

  lines.push(...breakdown("Host", tally(records, (r) => pick(r.host, HOSTS)), n))
  lines.push(...breakdown("Source", tally(records, (r) => pick(r.source, SOURCES)), n))
  const cacheRecords = records.filter((r) => CACHES.includes(r.cache))
  if (cacheRecords.length > 0) {
    lines.push(...breakdown("Cache", tally(cacheRecords, (r) => r.cache), n))
  }
  lines.push(...breakdown("Reason", tally(records, reasonOf), n))
  lines.push(...breakdown("Layer", tally(records, (r) => pick(r.layer, LAYERS)), n))
  lines.push(...breakdown("Confidence", tally(records, (r) => pick(r.confidence, CONFIDENCES)), n))
  const deliveryRecords = records.filter((r) => typeof r.delivery === "string")
  if (deliveryRecords.length > 0) {
    lines.push(...breakdown("Delivery", tally(deliveryRecords, (r) => pick(r.delivery, DELIVERIES)), n))
  }
  if (n > 0) {
    const modeOf = (r) => (typeof r.injectionMode === "string" ? pick(r.injectionMode, INJECTION_MODES) : "unspecified")
    lines.push(...breakdown("Injection mode", tally(records, modeOf), n))
  }
  const sourceRecords = records.filter((r) => typeof r.summarySource === "string")
  if (sourceRecords.length > 0) {
    lines.push(...breakdown("Summary source", tally(sourceRecords, (r) => pick(r.summarySource, SUMMARY_SOURCES)), n))
  }

  const countWhere = (fn) => records.filter(fn).length
  const reasons = (r) => reasonOf(r)
  lines.push(
    "Selection:",
    `  selected: ${countWhere((r) => r.selected.length > 0)} (${pct(countWhere((r) => r.selected.length > 0), n)})`,
    `  unselected: ${countWhere((r) => r.selected.length === 0)} (${pct(countWhere((r) => r.selected.length === 0), n)})`,
    `  dedupe: ${countWhere((r) => reasons(r) === "dedupe")} (${pct(countWhere((r) => reasons(r) === "dedupe"), n)})`,
    `  repeated-prompt: ${countWhere((r) => reasons(r) === "repeated-prompt")} (${
      pct(countWhere((r) => reasons(r) === "repeated-prompt"), n)
    })`,
    `  suppressed: ${
      countWhere((r) => r.dedupe === true || ["dedupe", "repeated-prompt"].includes(reasons(r)))
    } (${pct(countWhere((r) => r.dedupe === true || ["dedupe", "repeated-prompt"].includes(reasons(r))), n)})`,
  )
  lines.push(
    "Outcomes:",
    `  ambiguous: ${countWhere((r) => reasons(r) === "ambiguous")} (${pct(countWhere((r) => reasons(r) === "ambiguous"), n)})`,
    `  resolver-failed: ${countWhere((r) => reasons(r) === "resolver-failed")} (${
      pct(countWhere((r) => reasons(r) === "resolver-failed"), n)
    })`,
    `  error: ${countWhere((r) => reasons(r) === "error" || r.layer === "error")} (${
      pct(countWhere((r) => reasons(r) === "error" || r.layer === "error"), n)
    })`,
    `  no-match: ${countWhere((r) => ["below-threshold", "no-skills"].includes(reasons(r)))} (${
      pct(countWhere((r) => ["below-threshold", "no-skills"].includes(reasons(r))), n)
    })`,
  )

  const uniquePrompts = new Set(records.map((r) => r.promptHash)).size
  const uniqueSessionPrompts = new Set(records.map((r) => `${r.session}:${r.promptHash}`)).size
  const uniqueSessions = new Set(records.map((r) => r.session)).size
  lines.push(
    "Unique groups:",
    `  prompts: ${uniquePrompts}`,
    `  sessionPrompts: ${uniqueSessionPrompts}`,
    `  sessions: ${uniqueSessions}`,
  )

  const resolvers = resolverCounts(records)
  lines.push("Resolvers:")
  if (resolvers.length === 0) lines.push("  (none)")
  for (const [key, count] of resolvers) lines.push(`  ${key}: ${count}`)
  lines.push(...systemOneSection(records))

  lines.push("Latency ms:")
  for (const key of LATENCY_KEYS) {
    lines.push(`  ${key}: ${describeNumbers(sortedNumbers(records.map((r) => r.ms[key])))}`)
  }

  const injectionChars = sortedNumbers(records.map((r) => r.injectionChars))
  const deliveredChars = sortedNumbers(
    deliveryRecords.map((r) => r.deliveredChars),
  )
  lines.push("Characters:", `  injectionChars: ${describeChars(injectionChars)}`)
  if (deliveredChars.length > 0) {
    lines.push(`  deliveredChars: ${describeChars(deliveredChars)}`)
  }

  const skillMap = new Map()
  for (const r of records) {
    for (const id of r.selected) {
      const safe = safeId(id)
      skillMap.set(safe, (skillMap.get(safe) ?? 0) + 1)
    }
  }
  const topSkills = sortCounts(skillMap).slice(0, Math.max(0, Number.isFinite(topN) ? topN : 10))
  lines.push("Top selected skills:")
  if (topSkills.length === 0) lines.push("  (none)")
  for (const [id, count] of topSkills) lines.push(`  ${id}: ${count}`)

  const warnings = []
  if (n < 30) warnings.push(`small sample: ${n} readable records (< 30); rates are directional`)
  if (n > 0 && span < DAY) warnings.push(`short span: ${formatSpan(span)} (< 24h); rates are noisy`)
  if (skipped > 0) warnings.push(`skipped: ${skipped} malformed or incomplete files ignored`)
  if (files.length >= MAX_TRACE_RECORDS) {
    warnings.push(`retention cap reached: ${files.length} trace files (>= ${MAX_TRACE_RECORDS} record cap); ` +
      "history may not represent multi-day usage")
  }
  if (n > 0 && deliveryRecords.length < n) {
    warnings.push(
      deliveryRecords.length === 0
        ? "delivery missing on all readable records; delivery stats unavailable"
        : `delivery missing on ${n - deliveryRecords.length} of ${n} records; delivery stats are partial`,
    )
  }
  lines.push("Warnings:")
  if (warnings.length === 0) lines.push("  none")
  for (const warning of warnings) lines.push(`  - ${warning}`)

  return lines.join("\n")
}
