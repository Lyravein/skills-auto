// System One shadow aggregation and compact report section.
import { safeId, safeModelLabel, safeProviderLabel } from "./trace.mjs"

const STATUSES = ["ok", "abstain", "unavailable", "failed"]
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const finite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0
const pct = (count, total) => (total > 0 ? `${((count / total) * 100).toFixed(1)}%` : "0.0%")

function percentile(sorted, p) {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]
  const idx = (sorted.length - 1) * (p / 100)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo)
}

function systemOneEntries(records) {
  const entries = []
  for (const record of records) {
    if (!Array.isArray(record?.resolvers)) continue
    for (const entry of record.resolvers) {
      if (isObject(entry) && entry.kind === "system-one") entries.push(entry)
    }
  }
  return entries
}

function bumped(counts, key) {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}

function sortedCounts(counts) {
  return [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
  )
}

export function systemOneStats(records) {
  const entries = systemOneEntries(records)
  const statusCounts = Object.fromEntries(STATUSES.map((status) => [status, 0]))
  const providerCounts = new Map([["unspecified", 0]])
  const modelCounts = new Map([["unspecified", 0]])
  const choices = new Map()
  const latencies = []
  let agree = 0
  let disagree = 0
  for (const entry of entries) {
    const status = STATUSES.includes(entry.status) ? entry.status : "failed"
    statusCounts[status] += 1
    bumped(providerCounts, safeProviderLabel(entry.provider) ?? "unspecified")
    bumped(modelCounts, safeModelLabel(entry.model) ?? "unspecified")
    if (finite(entry.latency)) latencies.push(entry.latency)
    if (entry.choice === "none") {
      bumped(choices, "none")
    } else if (typeof entry.choice === "string") {
      bumped(choices, safeId(entry.choice))
    }
    if (entry.agreement === "agree") agree += 1
    else if (entry.agreement === "disagree") disagree += 1
  }
  latencies.sort((a, b) => a - b)
  const sortedProviders = sortedCounts(providerCounts)
  const sortedModels = sortedCounts(modelCounts)
  const sortedChoices = sortedCounts(choices)
  const providerCountsObject = Object.fromEntries(sortedProviders)
  const modelCountsObject = Object.fromEntries(sortedModels)
  const total = entries.length
  const agreed = agree + disagree
  return {
    total,
    statusCounts,
    providerCounts: providerCountsObject,
    providers: providerCountsObject,
    providerGroups: sortedProviders,
    modelCounts: modelCountsObject,
    models: modelCountsObject,
    modelGroups: sortedModels,
    latencies,
    choices: sortedChoices,
    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    abstentionRate: total > 0 ? statusCounts.abstain / total : 0,
    failureRate: total > 0 ? statusCounts.failed / total : 0,
    agreementRate: agreed > 0 ? agree / agreed : null,
    agree,
    disagree,
  }
}

function latencyText(stats) {
  if (!stats.latencies.length) return "n=0"
  return `n=${stats.latencies.length} p50=${stats.p50.toFixed(2)} p95=${stats.p95.toFixed(2)}`
}

function choicesText(stats) {
  if (!stats.choices.length) return "(none)"
  return stats.choices.map(([id, count]) => `${id}=${count}`).join(" ")
}

function agreementText(stats) {
  const agreed = stats.agree + stats.disagree
  if (agreed === 0) return "n/a (0/0)"
  return `${pct(stats.agree, agreed)} (${stats.agree}/${agreed})`
}

function groupsText(groups) {
  return groups.map(([label, count]) => `${label}=${count}`).join(" ") || "unspecified=0"
}

export function systemOneSection(records) {
  const stats = systemOneStats(records)
  if (stats.total === 0) return []
  const statuses = STATUSES.map((status) => `${status}=${stats.statusCounts[status]}`).join(" ")
  return [
    "System One (shadow):",
    `  count: ${stats.total}`,
    `  providers: ${groupsText(stats.providerGroups)}`,
    `  models: ${groupsText(stats.modelGroups)}`,
    `  statuses: ${statuses}`,
    `  latency ms: ${latencyText(stats)}`,
    `  selections: ${choicesText(stats)}`,
    `  abstention rate: ${pct(stats.statusCounts.abstain, stats.total)}`,
    `  failure rate: ${pct(stats.statusCounts.failed, stats.total)}`,
    `  agreement rate: ${agreementText(stats)}`,
  ]
}
