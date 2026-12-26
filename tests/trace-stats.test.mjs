import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { percentile, stats } from "../lib/trace-stats.mjs"
import { MAX_TRACE_RECORDS, listTraceFiles, resolveTraceDir, safeId } from "../lib/trace.mjs"

const BIN = fileURLToPath(new URL("../bin/skills-route.mjs", import.meta.url))
const HASH_A = "a".repeat(64)
const HASH_B = "b".repeat(64)
const HASH_C = "c".repeat(64)
const SESSION_1 = "0123456789abcdef"
const SESSION_2 = "fedcba9876543210"

function traceDirFixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-stats-test-"))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const dir = path.join(stateDir, "trace")
  fs.mkdirSync(dir, { recursive: true })
  let seq = 0
  const write = (record, { raw = false, name } = {}) => {
    seq += 1
    const file = name || `decision-${1700000000000 + seq}-00000000-0000-4000-8000-00000000000${seq % 10}.json`
    const target = path.join(dir, file)
    fs.writeFileSync(target, raw ? record : JSON.stringify(record))
    return target
  }
  return { stateDir, dir, write }
}

function record(overrides = {}) {
  return {
    timestamp: "2026-12-20T10:00:00.000Z",
    host: "opencode",
    source: "cli",
    session: SESSION_1,
    promptHash: HASH_A,
    reason: null,
    dedupe: false,
    layer: "lexical",
    confidence: "high",
    selected: ["caveman"],
    injectionChars: 100,
    ms: { discovery: 1, index: 2, scoring: 3, resolver: 0, injection: 4, total: 10 },
    resolvers: [],
    ...overrides,
  }
}

test("missing or empty trace directory returns clean output without NaN or Infinity", (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-stats-empty-"))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  for (const dir of [stateDir, path.join(stateDir, "trace")]) {
    if (dir !== stateDir) fs.mkdirSync(dir, { recursive: true })
    const out = stats({ stateDir, config: {} })
    assert.match(out, /readable=0 skipped=0 files=0/)
    assert.match(out, /no readable records found/)
    assert.match(out, /rate=n\/a/)
    assert.doesNotMatch(out, /NaN|Infinity/)
    assert.match(out, /Warnings:/)
  }
})

test("missing trace directory under a non-existent state dir does not crash", () => {
  const stateDir = path.join(os.tmpdir(), `trace-stats-missing-${process.pid}-${Date.now()}`)
  const out = stats({ stateDir, config: {} })
  assert.match(out, /readable=0 skipped=0 files=0/)
  assert.doesNotMatch(out, /NaN|Infinity/)
  assert.equal(fs.existsSync(stateDir), false)
})

test("malformed JSON and incomplete records are skipped and counted", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write("{not json", { raw: true })
  write({ host: "opencode" })
  write(record({ session: "not-a-hash" }))
  write(record({ promptHash: "short" }))
  write(record({ timestamp: "not-a-date" }))
  write(record({ host: "bogus-host" }))
  write(record({ selected: "caveman" }))
  write(record({ ms: null }))
  write(record({ layer: 5 }))
  write(record())
  const out = stats({ stateDir, config: {} })
  assert.match(out, /readable=1 skipped=9 files=10/)
  assert.match(out, /skipped: 9 malformed or incomplete files ignored/)
})

test("host filter includes only matching records and excludes the rest", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ host: "antigravity" }))
  write(record({ host: "antigravity", promptHash: HASH_B }))
  write(record({ host: "opencode" }))
  const all = stats({ stateDir, config: {} })
  assert.match(all, /host=all readable=3/)
  const anti = stats({ host: "antigravity", stateDir, config: {} })
  assert.match(anti, /host=antigravity readable=2 skipped=0/)
  const open = stats({ host: "opencode", stateDir, config: {} })
  assert.match(open, /host=opencode readable=1 skipped=0/)
  const none = stats({ host: "claude", stateDir, config: {} })
  assert.match(none, /host=claude readable=0 skipped=0/)
  assert.doesNotMatch(none, /NaN|Infinity/)
  assert.match(none, /note: no readable records found/)
})

test("breakdowns report counts and rates for host, source, reason, layer, confidence, delivery", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ host: "opencode", source: "cli", reason: null, layer: "exact", confidence: "high", delivery: "text" }))
  write(record({ host: "claude", source: "stdin", reason: "ambiguous", layer: "lexical", confidence: "none", delivery: "hint" }))
  write(record({ host: "default", source: "plugin", reason: "below-threshold", layer: "skip", confidence: "medium", delivery: "native" }))
  write(record({ host: "portable", source: "core", reason: "", layer: "embedding", confidence: "high" }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /Host:\n  claude: 1 \(25\.0%\)\n  default: 1 \(25\.0%\)\n  opencode: 1 \(25\.0%\)\n  portable: 1 \(25\.0%\)/)
  assert.match(out, /Source:\n  cli: 1 \(25\.0%\)\n  core: 1 \(25\.0%\)\n  plugin: 1 \(25\.0%\)\n  stdin: 1 \(25\.0%\)/)
  assert.match(out, /stdin: 1 \(25\.0%\)/)
  assert.match(out, /plugin: 1 \(25\.0%\)/)
  assert.match(out, /core: 1 \(25\.0%\)/)
  assert.match(out, /Reason:\n  none: 2 \(50\.0%\)\n  ambiguous: 1 \(25\.0%\)\n  below-threshold: 1 \(25\.0%\)/)
  assert.match(out, /Layer:\n  embedding: 1 \(25\.0%\)\n  exact: 1 \(25\.0%\)\n  lexical: 1 \(25\.0%\)\n  skip: 1 \(25\.0%\)/)
  assert.match(out, /Confidence:\n  high: 2 \(50\.0%\)\n  medium: 1 \(25\.0%\)\n  none: 1 \(25\.0%\)/)
  assert.match(out, /Delivery:\n  hint: 1 \(25\.0%\)\n  native: 1 \(25\.0%\)\n  text: 1 \(25\.0%\)/)
  assert.match(out, /delivery missing on 1 of 4 records/)
})

test("injection mode and summary source breakdowns aggregate; old records map to unspecified", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ injectionMode: "full" }))
  write(record({ injectionMode: "summary", summarySource: "frontmatter", promptHash: HASH_B }))
  write(record({ injectionMode: "summary", summarySource: "extracted", promptHash: HASH_C }))
  write(record({ summarySource: "secret-source", injectionMode: "secret-mode" }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /Injection mode:\n  summary: 2 \(50\.0%\)\n  full: 1 \(25\.0%\)\n  other: 1 \(25\.0%\)/)
  assert.match(out, /Summary source:\n  extracted: 1 \(25\.0%\)\n  frontmatter: 1 \(25\.0%\)\n  other: 1 \(25\.0%\)/)
  assert.equal(out.includes("secret-source"), false)
  assert.equal(out.includes("secret-mode"), false)
  assert.equal(out.includes("unspecified"), false)
})

test("records without injectionMode are accepted and shown as unspecified only when mixed", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record())
  const legacyOnly = stats({ stateDir, config: {} })
  assert.match(legacyOnly, /readable=1 skipped=0/)
  assert.match(legacyOnly, /Injection mode:\n  unspecified: 1 \(100\.0%\)/)

  write(record({ injectionMode: "hint", promptHash: HASH_B }))
  const mixed = stats({ stateDir, config: {} })
  assert.match(mixed, /readable=2 skipped=0/)
  assert.match(mixed, /Injection mode:\n  hint: 1 \(50\.0%\)\n  unspecified: 1 \(50\.0%\)/)
})

test("unknown category values map to other and are never printed", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({
    host: "opencode", source: "mysterySource", reason: "secret-reason", layer: "weird-layer",
    confidence: "secret-confidence", delivery: "secret-delivery",
  }))
  const out = stats({ stateDir, config: {} })
  assert.doesNotMatch(out, /secret|mystery|weird-layer/)
  assert.match(out, /other: 1/)
})

test("selection and outcome counters cover selected, unselected, dedupe, repeated-prompt, ambiguous, resolver-failed, error, no-match", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ selected: ["caveman"], reason: null }))
  write(record({ selected: [], reason: "below-threshold" }))
  write(record({ selected: [], reason: "no-skills" }))
  write(record({ selected: [], reason: "dedupe", dedupe: true }))
  write(record({ selected: [], reason: "repeated-prompt", dedupe: true }))
  write(record({ selected: [], reason: "ambiguous" }))
  write(record({ selected: [], reason: "resolver-failed" }))
  write(record({ selected: [], reason: "error", layer: "error" }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /selected: 1 \(12\.5%\)/)
  assert.match(out, /unselected: 7 \(87\.5%\)/)
  assert.match(out, /dedupe: 1 \(12\.5%\)/)
  assert.match(out, /repeated-prompt: 1 \(12\.5%\)/)
  assert.match(out, /suppressed: 2 \(25\.0%\)/)
  assert.match(out, /ambiguous: 1 \(12\.5%\)/)
  assert.match(out, /resolver-failed: 1 \(12\.5%\)/)
  assert.match(out, /error: 1 \(12\.5%\)/)
  assert.match(out, /no-match: 2 \(25\.0%\)/)
})

test("unique prompt and session-plus-prompt groups keep repeated records distinct from unique opportunities", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ session: SESSION_1, promptHash: HASH_A }))
  write(record({ session: SESSION_1, promptHash: HASH_A }))
  write(record({ session: SESSION_1, promptHash: HASH_B }))
  write(record({ session: SESSION_2, promptHash: HASH_B }))
  write(record({ session: SESSION_2, promptHash: HASH_C }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /Unique groups:\n  prompts: 3\n  sessionPrompts: 4\n  sessions: 2/)
  assert.doesNotMatch(out, new RegExp(HASH_A))
  assert.doesNotMatch(out, new RegExp(SESSION_1))
})

test("resolver kind and status aggregation includes every observed status", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  const resolver = (kind, status) => ({ kind, status, latency: 1 })
  write(record({
    resolvers: [
      resolver("embedding", "ok"),
      resolver("embedding", "abstain"),
      resolver("embedding", "unavailable"),
      resolver("embedding", "failed"),
      resolver("embedding", "timeout"),
      resolver("embedding", "network"),
      resolver("embedding", "http-503"),
      resolver("embedding", "bad-response"),
      resolver("embedding", "dimension-mismatch"),
      resolver("llm", "ok"),
      resolver("llm", "abstain"),
      resolver("llm", "failed"),
    ],
  }))
  const out = stats({ stateDir, config: {} })
  for (const line of [
    "embedding:ok: 1", "embedding:abstain: 1", "embedding:unavailable: 1", "embedding:failed: 1",
    "embedding:timeout: 1", "embedding:network: 1", "embedding:http-503: 1", "embedding:bad-response: 1",
    "embedding:dimension-mismatch: 1", "llm:ok: 1", "llm:abstain: 1", "llm:failed: 1",
  ]) {
    assert.ok(out.includes(line), `missing resolver line ${line}`)
  }
})

test("percentile handles empty, single, even, and many records", () => {
  assert.equal(percentile([], 50), null)
  assert.equal(percentile([42], 50), 42)
  assert.equal(percentile([42], 95), 42)
  assert.equal(percentile([10, 20], 50), 15)
  assert.equal(percentile([10, 20, 30, 40], 50), 25)
  assert.equal(percentile([10, 20, 30, 40], 95), 38.5)
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50), 5.5)
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 100), 10)
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0), 1)
})

test("injection and delivered character summaries report total, median, p95, max", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  for (const [injectionChars, deliveredChars] of [[10, 20], [30, 40], [50, 60], [90, 100]]) {
    write(record({ injectionChars, delivery: "text", deliveredChars }))
  }
  write(record({ injectionChars: 0 }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /injectionChars: n=5 total=180\.0 median=30\.0 p95=82\.00 max=90\.00/)
  assert.match(out, /deliveredChars: n=4 total=220\.0 median=50\.0 p95=94\.00 max=100\.00/)
})

test("latency summaries ignore missing and non-finite values", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ ms: { discovery: 1, index: 2, scoring: 3, resolver: 4, injection: 5, total: 15 } }))
  write(record({ ms: { discovery: -1, index: NaN, scoring: "x", resolver: 4, injection: 5, total: 25 } }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /total: n=2 p50=20\.00 p95=24\.50 max=25\.00/)
  assert.match(out, /discovery: n=1 p50=1\.00/)
  assert.match(out, /index: n=1 p50=2\.00/)
  assert.doesNotMatch(out, /NaN|Infinity/)
})

test("top selected skills sort by count then id ascending on ties", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ selected: ["zeta", "alpha"] }))
  write(record({ selected: ["beta", "alpha"] }))
  write(record({ selected: ["beta"] }))
  write(record({ selected: ["zeta"] }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /Top selected skills:\n  alpha: 2\n  beta: 2\n  zeta: 2|Top selected skills:\n  beta: 2\n  alpha: 2/)
  const top = out.slice(out.indexOf("Top selected skills:"))
  assert.match(top, /  alpha: 2\n  beta: 2\n  zeta: 2/)
})

test("top selected skills respects topN and sanitizes unsafe ids", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ selected: ["bad id with spaces", "ok", "safe.one"] }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /\[redacted\]: 1/)
  assert.match(out, /safe\.one: 1/)
  assert.doesNotMatch(out, /bad id with spaces/)
  const limited = stats({ stateDir, config: {}, topN: 1 })
  const section = limited.slice(limited.indexOf("Top selected skills:"), limited.indexOf("Warnings:"))
  assert.equal(section.split("\n").filter((l) => l.startsWith("  ") && l.includes(":")).length, 1)
})

test("privacy: poisoned fields never leak into stats output", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  const promptHash = "d".repeat(64)
  const session = "abcdef0123456789"
  write(record({
    promptHash,
    session,
    selected: ["../escape", "caveman"],
    prompt: "RAW PROMPT LEAK",
    endpoint: "https://private.example.invalid/api",
    apiKey: "sk-secret-key-12345",
    authorization: "Bearer secret-token",
    sessionId: "raw-session-id-leak",
    transcript: "MODEL RESPONSE LEAK",
    skillBody: "SKILL BODY LEAK",
    extraSecretField: "secret-like-extra-value",
    summary: "SUMMARY TEXT LEAK",
    summaryText: "SUMMARY TEXT LEAK",
    error: "TypeError: exception message leak",
    delivery: "text",
    deliveredChars: 50,
  }))
  const out = stats({ stateDir, config: {} })
  for (const secret of [
    promptHash, session, "RAW PROMPT LEAK", "private.example.invalid", "sk-secret-key-12345",
    "Bearer secret-token", "raw-session-id-leak", "MODEL RESPONSE LEAK", "SKILL BODY LEAK",
    "secret-like-extra-value", "SUMMARY TEXT LEAK", "exception message leak", "../escape",
  ]) {
    assert.equal(out.includes(secret), false, `leaked ${secret}`)
  }
  assert.match(out, /\[redacted\]: 1/)
})

test("warnings flag small sample, short span, skipped records, retention cap and missing delivery", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ timestamp: "2026-12-20T10:00:00.000Z" }))
  write(record({ timestamp: "2026-12-20T11:00:00.000Z" }))
  write(record({ timestamp: "2026-12-20T12:00:00.000Z", delivery: "text", deliveredChars: 12 }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /small sample: 3 readable records/)
  assert.match(out, /short span: 2h \(< 24h\)/)
  assert.match(out, /delivery missing on 2 of 3 records/)
  assert.match(out, /Warnings:/)
  assert.equal(out.includes("retention cap reached"), false)
})

test("retention cap warning fires at MAX_TRACE_RECORDS and long spans clear span warning", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  for (let i = 0; i < MAX_TRACE_RECORDS; i++) {
    write(record({ timestamp: "2026-12-01T00:00:00.000Z", delivery: "text", deliveredChars: 10 }))
    write(record({ timestamp: "2026-12-20T00:00:00.000Z", delivery: "text", deliveredChars: 10 }))
  }
  const files = listTraceFiles(path.join(stateDir, "trace"))
  assert.ok(files.length >= MAX_TRACE_RECORDS)
  const out = stats({ stateDir, config: {} })
  assert.match(out, /retention cap reached/)
  assert.match(out, /cap=100/)
  assert.equal(out.includes("short span"), false)
})

test("percentile is deterministic on pre-sorted input and does not mutate", () => {
  const values = [1, 2, 3, 4, 5]
  const copy = [...values]
  assert.equal(percentile(values, 50), 3)
  assert.deepEqual(values, copy)
})

test("resolveTraceDir precedence and listTraceFiles filter", (t) => {
  const { stateDir, dir, write } = traceDirFixture(t)
  const prev = process.env.SKILLS_AUTO_TRACE_DIR
  delete process.env.SKILLS_AUTO_TRACE_DIR
  try {
    assert.equal(resolveTraceDir({ stateDir, config: { stateDir: "/config" } }).dir, path.join(stateDir, "trace"))
    assert.equal(resolveTraceDir({ config: { stateDir: "/config" } }).dir, "/config/trace")
    process.env.SKILLS_AUTO_TRACE_DIR = "/override"
    assert.equal(resolveTraceDir({ stateDir, config: {} }).dir, "/override")
  } finally {
    if (prev === undefined) delete process.env.SKILLS_AUTO_TRACE_DIR
    else process.env.SKILLS_AUTO_TRACE_DIR = prev
  }
  write("{bad", { raw: true, name: "other.json" })
  write(record())
  assert.equal(listTraceFiles(dir).length, 1)
  assert.equal(safeId("bad id"), "[redacted]")
  assert.equal(safeId("good-id.1"), "good-id.1")
})

test("CLI stats rejects missing host and state-dir values and invalid host with exit code 2", (t) => {
  const { stateDir } = traceDirFixture(t)
  for (const args of [["stats", "--host"], ["stats", "--host", "bogus"], ["stats", "--state-dir"]]) {
    const res = spawnSync(process.execPath, [BIN, ...args], {
      encoding: "utf8",
      env: { HOME: stateDir, SKILLS_AUTO_STATE_DIR: stateDir },
    })
    assert.equal(res.status, 2, args.join(" "))
    assert.doesNotMatch(res.stderr, /TypeError|\n\s+at /)
  }
})

test("CLI stats accepts claude and portable host filters", (t) => {
  const { stateDir } = traceDirFixture(t)
  for (const host of ["claude", "portable", "opencode", "antigravity", "default"]) {
    const res = spawnSync(process.execPath, [BIN, "stats", "--host", host, "--state-dir", stateDir], {
      encoding: "utf8",
      env: { HOME: stateDir, SKILLS_AUTO_STATE_DIR: stateDir },
    })
    assert.equal(res.status, 0, `${host}: ${res.stderr}`)
    assert.match(res.stdout, new RegExp(`host=${host} readable=0`))
  }
})

test("CLI stats honors --state-dir and SKILLS_AUTO_TRACE_DIR", (t) => {
  const { stateDir, write } = traceDirFixture(t)
  write(record({ host: "opencode" }))
  const byState = spawnSync(process.execPath, [BIN, "stats", "--state-dir", stateDir], {
    encoding: "utf8",
    env: { HOME: stateDir, SKILLS_AUTO_TRACE_DIR: "" },
  })
  assert.equal(byState.status, 0, byState.stderr)
  assert.match(byState.stdout, /readable=1 skipped=0/)
  const alt = fs.mkdtempSync(path.join(os.tmpdir(), "trace-stats-alt-"))
  t.after(() => fs.rmSync(alt, { recursive: true, force: true }))
  fs.writeFileSync(path.join(alt, "decision-1700000000001-00000000-0000-4000-8000-000000000001.json"),
    JSON.stringify(record({ host: "claude", source: "stdin" })))
  const byEnv = spawnSync(process.execPath, [BIN, "stats"], {
    encoding: "utf8",
    env: { HOME: stateDir, SKILLS_AUTO_STATE_DIR: stateDir, SKILLS_AUTO_TRACE_DIR: alt },
  })
  assert.equal(byEnv.status, 0, byEnv.stderr)
  assert.match(byEnv.stdout, /readable=1 skipped=0/)
  assert.match(byEnv.stdout, /claude: 1/)
})

test("CLI stats is read-only and does not create, modify, or prune trace files", (t) => {
  const { stateDir, dir, write } = traceDirFixture(t)
  write(record({ host: "opencode" }))
  write(record({ host: "opencode", promptHash: HASH_B }))
  const before = fs.readdirSync(dir).sort().map((name) => ({
    name,
    content: fs.readFileSync(path.join(dir, name), "utf8"),
    mtime: fs.statSync(path.join(dir, name)).mtimeMs,
  }))
  const res = spawnSync(process.execPath, [BIN, "stats", "--state-dir", stateDir], {
    encoding: "utf8",
    env: { HOME: stateDir, SKILLS_AUTO_STATE_DIR: stateDir },
  })
  assert.equal(res.status, 0, res.stderr)
  const after = fs.readdirSync(dir).sort().map((name) => ({
    name,
    content: fs.readFileSync(path.join(dir, name), "utf8"),
    mtime: fs.statSync(path.join(dir, name)).mtimeMs,
  }))
  assert.deepEqual(after, before)
  const emptyState = fs.mkdtempSync(path.join(os.tmpdir(), "trace-stats-ro-"))
  t.after(() => fs.rmSync(emptyState, { recursive: true, force: true }))
  const emptyRun = spawnSync(process.execPath, [BIN, "stats", "--state-dir", emptyState], {
    encoding: "utf8",
    env: { HOME: emptyState, SKILLS_AUTO_TRACE_DIR: "" },
  })
  assert.equal(emptyRun.status, 0)
  assert.equal(fs.existsSync(path.join(emptyState, "trace")), false)
})
