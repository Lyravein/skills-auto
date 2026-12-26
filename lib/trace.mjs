import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { randomUUID } from "node:crypto"
import { promptHash, readState } from "./state.mjs"

const filePattern = /^decision-\d{13}(?:\d{3})?-[0-9a-f-]{36}\.json$/
export const MAX_TRACE_RECORDS = 100
export function resolveTraceDir({ stateDir, config } = {}) {
  const root = stateDir || process.env.SKILLS_AUTO_STATE_DIR || config?.stateDir || path.join(os.tmpdir(), "skills-auto")
  return { root, dir: process.env.SKILLS_AUTO_TRACE_DIR || path.join(root, "trace") }
}
export const listTraceFiles = (dir) => fs.readdirSync(dir).filter((name) => filePattern.test(name)).sort().reverse()
export const safeId = (id) => /^[\w.-]{1,100}$/.test(id) ? id : "[redacted]"
const top = (entries) => entries.slice(0, 5).map(({ skill, score }) => ({ id: safeId(skill.id), score: score ?? null }))

function store(dir, record) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  // Epoch microseconds sort across hook processes and share the legacy millisecond prefix.
  const micros = Math.floor((performance.timeOrigin + performance.now()) * 1000)
  const name = `decision-${micros}-${randomUUID()}.json`
  fs.writeFileSync(path.join(dir, name), JSON.stringify(record), { flag: "wx", mode: 0o600 })
  for (const old of listTraceFiles(dir).slice(MAX_TRACE_RECORDS)) {
    try {
      fs.unlinkSync(path.join(dir, old))
    } catch { /* concurrent pruning */ }
  }
}

// Build an allowlisted record. Never serialize a route result, request or exception.
export function decision(options) {
  const started = performance.now()
  const ms = { discovery: 0, index: 0, scoring: 0, resolver: 0, injection: 0 }
  const record = { skillCount: null, ms, resolvers: [] }
  function measure(key, fn) {
    const start = performance.now()
    try {
      return fn()
    } finally {
      ms[key] += performance.now() - start
    }
  }
  async function resolve(kind, fn) {
    const start = performance.now()
    let status = "error"
    try {
      const value = await fn()
      if (kind === "embedding") {
        status = value.ok ? "ok" : value.reason
        if (value.ok && Array.isArray(value.ranked)) record.embeddingTop = top(value.ranked)
      } else if (value === "unavailable") status = "unavailable"
      else status = value === undefined ? "failed" : value ? "ok" : "abstain"
      return value
    } finally {
      const latency = performance.now() - start
      ms.resolver += latency
      record.resolvers.push({ kind, status, latency })
    }
  }
  function finish(result, error) {
    if (options.trace === false || process.env.SKILLS_AUTO_TRACE === "0") return
    try {
      const { host, format, source } = options
      const label = host || format
      const reason = error ? "error" : record.reason || null
      Object.assign(record, {
        timestamp: new Date().toISOString(),
        host: ["opencode", "antigravity", "claude", "portable"].includes(label) ? label : "default",
        source: ["cli", "stdin", "plugin"].includes(source) ? source : "core",
        promptHash: promptHash(options.prompt),
        reason,
        dedupe: ["repeated-prompt", "dedupe"].includes(reason),
        layer: record.llmPicked ? "llm" : result?.layer ?? "error",
        confidence: result?.confidence ?? "none",
        selected: (result?.skills ?? []).map((s) => safeId(s.id)),
        top: record.exact ? [{ id: safeId(record.exact), score: null }] : top(result?.scores ?? []),
        injectionChars: result?.injection.length ?? 0,
      })
      if (["full", "summary", "hint", "switch", "none"].includes(result?.injectionMode)) {
        record.injectionMode = result.injectionMode
      }
      if (["frontmatter", "extracted"].includes(result?.summarySource)) {
        record.summarySource = result.summarySource
      }
      delete record.exact
      ms.total = performance.now() - started
      if (error) {
        record.error = error instanceof TypeError ? "TypeError" : error instanceof SyntaxError ? "SyntaxError" : "Error"
      }
      const dir = resolveTraceDir({ stateDir: path.dirname(record.stateFile) }).dir
      record.session = path.basename(record.stateFile, ".json")
      delete record.stateFile
      const save = (delivery, chars, native = [], existing = [], listFailed = false) => {
        try {
          if (delivery) {
            record.delivery = ["hint", "text", "native", "mixed", "failed", "systemMessage", "none"].includes(delivery)
              ? delivery
              : "unknown"
            record.deliveredChars = Number(chars)
            record.native = native.map(safeId)
            record.existing = existing.map(safeId)
            record.listFailed = Boolean(listFailed)
          }
          store(dir, record)
        } catch { /* telemetry is optional */ }
      }
      if (!error && options.onDelivery) options.onDelivery(save)
      else save()
    } catch { /* even malformed diagnostic metadata must fail open */ }
  }
  return { record, measure, resolve, finish }
}

export function status({ host, stateDir, config }) {
  const { root, dir } = resolveTraceDir({ stateDir, config })
  try {
    for (const file of listTraceFiles(dir)) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"))
        if (host && r.host !== host) continue
        if (!/^[a-f0-9]{16}$/.test(r.session)) continue
        const state = readState(path.join(root, `${r.session}.json`))
        const scores = (entries) => entries.map((e) => `${e.id}:${e.score?.toFixed(4) ?? "exact"}`).join(" ") || "-"
        return [
          `${r.timestamp} host=${r.host} layer=${r.layer} confidence=${r.confidence} source=${r.source} skills=${
            r.skillCount ?? "unscanned"
          }`,
          `top=${scores(r.top)} selected=${r.selected.join(",") || "-"}`,
          r.embeddingTop && r.layer !== "embedding" ? `embeddingTop=${scores(r.embeddingTop)}` : "",
          `reason=${r.reason || "-"} dedupe=${r.dedupe} injection=${r.injectionChars} chars error=${r.error || "-"}`,
          r.delivery
            ? `delivery=${r.delivery} chars=${r.deliveredChars} native=${r.native.join(",") || "-"} existing=${
              r.existing.join(",") || "-"
            } listFailed=${r.listFailed}`
            : "",
          `session=${r.session} sessionSkills=${Object.keys(state.injected).map(safeId).join(",") || "-"}`,
          ...r.resolvers.map((v) => `${v.kind}=${v.status} ${v.latency.toFixed(2)}ms`),
        ].filter(Boolean).join("\n")
      } catch { /* ignore incomplete records */ }
    }
  } catch { /* no readable history */ }
  return "No readable decision. Check trace storage with doctor and send a fresh prompt."
}
