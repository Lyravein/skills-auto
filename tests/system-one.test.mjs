import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { DEFAULT_CONFIG, loadConfig } from "../lib/config.mjs"
import {
  buildSystemOneRequest,
  deriveProviderLabel,
  isSystemOneEndpoint,
  isSystemOneUrl,
  normalizeSystemOne,
  parseSystemOneResponse,
  runSystemOneShadow,
} from "../lib/system-one.mjs"
import { systemOneStats } from "../lib/trace-stats-system-one.mjs"
import { route } from "../bin/skills-route.mjs"
import { readState, sessionKey, stateFilePath } from "../lib/state.mjs"
import { stats } from "../lib/trace-stats.mjs"
import { status } from "../lib/trace.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const API_KEY_ENV = "SYSTEM_ONE_TEST_KEY"
const TEST_KEY = "sk-test-agent-secret-key-12345"
const ENDPOINT = "https://shadow.example.test:8443/custom/prefix"
const PROVIDER_LABEL = "shadow.example.test"
const MODEL = "shadow-model-v2"
const ENV = { [API_KEY_ENV]: TEST_KEY }
const CANDIDATES = [
  { id: "banner-design", name: "Banner Design", description: "Design social banners" },
  { id: "code-review", name: "Code Review", description: "Review code changes" },
]
const BASE = {
  enabled: true,
  endpoint: ENDPOINT,
  model: MODEL,
  apiKeyEnv: API_KEY_ENV,
  timeoutMs: 500,
  maxCandidates: 5,
}

function jsonResponse(body, init = {}) {
  return {
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => {
      if (init.invalidJson) throw new SyntaxError("bad json BODY_SECRET")
      return body
    },
  }
}

function validResponse(overrides = {}) {
  return {
    model: "ignored-response-model",
    answers: {
      skill: {
        type: "choice",
        choice: "banner-design",
        probabilities: { "banner-design": 0.87, none: 0.13 },
        confidence: 0.81,
        ...overrides.answer,
      },
    },
    ...overrides.top,
  }
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "system-one-test-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function cloneConfig(overrides = {}) {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG))
  for (const [key, value] of Object.entries(overrides)) {
    if (value && typeof value === "object" && !Array.isArray(value) && cfg[key] && typeof cfg[key] === "object") {
      cfg[key] = { ...cfg[key], ...value }
    } else {
      cfg[key] = value
    }
  }
  return cfg
}

function writeSkill(root, id, description, triggers, body = "SKILL_BODY_SECRET_NEVER_SENT") {
  const dir = path.join(root, id)
  fs.mkdirSync(dir, { recursive: true })
  const lines = triggers.map((trigger) => `  - ${trigger}`).join("\n")
  fs.writeFileSync(path.join(dir, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${description}\ntriggers:\n${lines}\n---\n\n${body}\n`)
}

function withApiKey(t, value) {
  const prev = process.env[API_KEY_ENV]
  if (value === undefined) delete process.env[API_KEY_ENV]
  else process.env[API_KEY_ENV] = value
  t.after(() => {
    if (prev === undefined) delete process.env[API_KEY_ENV]
    else process.env[API_KEY_ENV] = prev
  })
}

function mockGlobalFetch(t, handler) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  t.after(() => { globalThis.fetch = original })
}

function firstTraceRecord(stateDir) {
  const dir = path.join(stateDir, "trace")
  const file = path.join(dir, fs.readdirSync(dir)[0])
  return { raw: fs.readFileSync(file, "utf8"), record: JSON.parse(fs.readFileSync(file, "utf8")) }
}

function runNode(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: REPO_ROOT,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", reject)
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

test("default config has no provider, endpoint, or model defaults", () => {
  assert.deepEqual(DEFAULT_CONFIG.systemOne, {
    enabled: false,
    endpoint: "",
    model: "",
    apiKeyEnv: "",
    timeoutMs: 800,
    maxCandidates: 5,
  })
  assert.equal("provider" in DEFAULT_CONFIG.systemOne, false)
  assert.equal("baseUrl" in DEFAULT_CONFIG.systemOne, false)
})

test("normalizeSystemOne trims values, applies bounds, and rejects invalid config safely", () => {
  assert.deepEqual(normalizeSystemOne(undefined), DEFAULT_CONFIG.systemOne)
  assert.deepEqual(normalizeSystemOne({ enabled: true }), DEFAULT_CONFIG.systemOne)
  assert.deepEqual(normalizeSystemOne({
    enabled: "true",
    endpoint: ENDPOINT,
    model: MODEL,
    timeoutMs: 500,
    maxCandidates: 3,
  }), {
    ...DEFAULT_CONFIG.systemOne,
    endpoint: ENDPOINT,
    model: MODEL,
    timeoutMs: 500,
    maxCandidates: 3,
  })

  const valid = normalizeSystemOne({
    enabled: true,
    provider: "typesafe",
    baseUrl: "https://api.typesafe.ai",
    endpoint: `  ${ENDPOINT}  `,
    model: `  ${MODEL}  `,
    apiKeyEnv: `  ${API_KEY_ENV}  `,
    timeoutMs: 100,
    maxCandidates: 2,
  })
  assert.deepEqual(valid, {
    enabled: true,
    endpoint: ENDPOINT,
    model: MODEL,
    apiKeyEnv: API_KEY_ENV,
    timeoutMs: 100,
    maxCandidates: 2,
  })
  assert.equal("provider" in valid, false)

  const keyless = normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, apiKeyEnv: "" })
  assert.equal(keyless.enabled, true)
  assert.equal(keyless.apiKeyEnv, "")

  for (const endpoint of [
    "http://remote.example.test/v1/systemone",
    "https://user:pass@remote.example.test/v1/systemone",
    "https://remote.example.test/v1/systemone?x=1",
    "https://remote.example.test/v1/systemone#frag",
    "ftp://remote.example.test/v1/systemone",
    "   ",
  ]) {
    const cfg = normalizeSystemOne({ enabled: true, endpoint, model: MODEL, apiKeyEnv: "" })
    assert.equal(cfg.enabled, false, endpoint)
    assert.equal(cfg.endpoint, "", endpoint)
  }
  for (const model of ["", "   ", "bad model", "tab\tmodel", "x".repeat(129)]) {
    const cfg = normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model, apiKeyEnv: "" })
    assert.equal(cfg.enabled, false, JSON.stringify(model))
    assert.equal(cfg.model, "", JSON.stringify(model))
  }
  for (const apiKeyEnv of ["bad-env", "1KEY", "KEY-WITH-DASH", "KEY WITH SPACE", "x".repeat(65)]) {
    const cfg = normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, apiKeyEnv })
    assert.equal(cfg.enabled, false, apiKeyEnv)
    assert.equal(cfg.apiKeyEnv, "", apiKeyEnv)
  }

  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, timeoutMs: 99 }).timeoutMs, 800)
  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, timeoutMs: 5001 }).timeoutMs, 800)
  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, timeoutMs: 100.5 }).timeoutMs, 800)
  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, timeoutMs: "100" }).timeoutMs, 800)
  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, maxCandidates: 1 }).maxCandidates, 5)
  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, maxCandidates: 6 }).maxCandidates, 5)
  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, maxCandidates: 2.5 }).maxCandidates, 5)
  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: MODEL, maxCandidates: 5 }).maxCandidates, 5)
  assert.equal(normalizeSystemOne({ enabled: true, endpoint: ENDPOINT, model: "m".repeat(128) }).model.length, 128)
})

test("endpoint validation allows remote HTTPS, loopback HTTP, any path prefix, and rejects unsafe URLs", () => {
  assert.equal(isSystemOneUrl, isSystemOneEndpoint)
  for (const value of [
    "https://api.example.test/v1/systemone",
    "https://api.example.test/any/prefix?x=1".split("?")[0],
    "https://api.example.test:8443/custom/path",
    "http://localhost:11434/v1/systemone",
    "http://127.0.0.1:11434/custom",
    "http://[::1]:11434/custom",
    "https://[::1]/custom",
  ]) {
    assert.equal(isSystemOneEndpoint(value), true, value)
  }
  for (const value of [
    "http://api.example.test/v1/systemone",
    "https://user@api.example.test/v1/systemone",
    "https://user:pass@api.example.test/v1/systemone",
    "https://api.example.test/v1/systemone?a=1",
    "https://api.example.test/v1/systemone#frag",
    "https://api.example.test/v1/systemone#",
    "https://api.example.test/v1/systemone?",
    "ftp://api.example.test/v1/systemone",
    "not a url",
    "",
    "   ",
    null,
    123,
  ]) {
    assert.equal(isSystemOneEndpoint(value), false, String(value))
  }
  assert.equal(deriveProviderLabel("http://localhost:9999/custom"), "localhost")
  assert.equal(deriveProviderLabel("http://127.0.0.1:9999/custom"), "localhost")
  assert.equal(deriveProviderLabel("http://[::1]:9999/custom"), "localhost")
  assert.equal(deriveProviderLabel("https://API.Example.Test:8443/secret/path?x=1"), null)
  assert.equal(deriveProviderLabel("https://API.Example.Test:8443/secret/path"), "api.example.test")
  assert.equal(deriveProviderLabel("http://remote.example.test/path"), null)
})

test("buildSystemOneRequest caps prompt, candidates, and text; adds none; sends no skill body", () => {
  const candidates = [
    { id: "one", name: "N".repeat(120), description: "D".repeat(400), body: "BODY_SECRET" },
    { id: "two", name: "Two", description: "Second", filePath: "/secret/path", secret: "CANDIDATE_SECRET" },
    { id: "three", name: "Three", description: "Third" },
    { id: "four", name: "Four", description: "Fourth" },
    { id: "five", name: "Five", description: "Fifth" },
    { id: "six", name: "Six", description: "Sixth" },
    { id: "none", name: "Collision", description: "Should never override none" },
  ]
  const body = buildSystemOneRequest("P".repeat(900), candidates, { ...BASE, maxCandidates: 5 })
  assert.equal(body.model, MODEL)
  assert.equal(body.state.length, 500)
  assert.equal(body.questions.skill.type, "choice")
  assert.deepEqual(Object.keys(body.questions.skill.criteria),
    ["one", "two", "three", "four", "five", "none"])
  assert.equal(body.questions.skill.criteria.none, "No candidate skill clearly applies to the user request.")
  assert.ok(body.questions.skill.criteria.one.startsWith(`${"N".repeat(80)}: ${"D".repeat(240)}`.slice(0, 80)))
  assert.ok(body.questions.skill.criteria.one.length <= 80 + 2 + 240)
  const text = JSON.stringify(body)
  for (const secret of ["BODY_SECRET", "/secret/path", "CANDIDATE_SECRET", "Six"]) {
    assert.equal(text.includes(secret), false, secret)
  }
})

test("parseSystemOneResponse validates strict answer shape and probabilities", () => {
  const request = buildSystemOneRequest("prompt", CANDIDATES, BASE)
  const allowed = request.questions.skill.criteria
  assert.deepEqual(parseSystemOneResponse(validResponse(), allowed), {
    choice: "banner-design",
    topProb: 0.87,
    confidence: 0.81,
  })
  assert.equal(parseSystemOneResponse(JSON.stringify(validResponse()), allowed).choice, "banner-design")
  assert.equal(parseSystemOneResponse(validResponse({ answer: { choice: undefined } }), allowed), null)
  assert.equal(parseSystemOneResponse(validResponse({ answer: { choice: "unknown" } }), allowed), null)
  assert.equal(parseSystemOneResponse(validResponse({ answer: { choice: 42 } }), allowed), null)
  assert.equal(parseSystemOneResponse(validResponse({ answer: { type: "text" } }), allowed), null)
  for (const probabilities of [null, [], {}, "x", { a: -0.1 }, { a: 1.1 }, { a: Number.NaN }, { a: "0.5" }, { a: Infinity }]) {
    assert.equal(parseSystemOneResponse(
      validResponse({ answer: { probabilities } }),
      allowed,
    ), null, JSON.stringify(probabilities))
  }
  assert.equal(parseSystemOneResponse({ answers: { skill: { type: "choice", choice: "banner-design", probabilities: { x: 0.5, y: "bad" } } } }, allowed), null)
  assert.equal(parseSystemOneResponse("{bad json", allowed), null)
  assert.equal(parseSystemOneResponse(null, allowed), null)
  const noConfidence = parseSystemOneResponse(validResponse({ answer: { confidence: undefined } }), allowed)
  assert.equal(noConfidence.confidence, null)
  assert.equal(parseSystemOneResponse(validResponse({ answer: { confidence: 1.5 } }), allowed).confidence, null)
})

test("runSystemOneShadow is unavailable with zero network calls when disabled, incomplete, invalid, or missing key", async () => {
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    throw new Error("should not be called")
  }
  const configs = [
    { ...BASE, enabled: false },
    { ...BASE, endpoint: "" },
    { ...BASE, model: "" },
    { ...BASE, endpoint: "http://remote.example.test/v1/systemone" },
    { ...BASE, endpoint: "https://user:pass@remote.example.test/v1/systemone" },
    { ...BASE, endpoint: "https://remote.example.test/v1/systemone?x=1" },
    { ...BASE, model: "bad model" },
    { ...BASE, apiKeyEnv: "bad-env" },
    null,
  ]
  for (const config of configs) {
    const result = await runSystemOneShadow({
      prompt: "prompt",
      candidates: CANDIDATES,
      config,
      env: ENV,
      fetchImpl,
    })
    assert.deepEqual(result, {
      kind: "system-one",
      status: "unavailable",
      latency: 0,
      choice: null,
      topProb: null,
      confidence: null,
      provider: null,
      model: null,
    })
  }
  for (const env of [{}, { [API_KEY_ENV]: "" }, { [API_KEY_ENV]: "   " }, { [API_KEY_ENV]: null }]) {
    const result = await runSystemOneShadow({
      prompt: "prompt",
      candidates: CANDIDATES,
      config: BASE,
      env,
      fetchImpl,
    })
    assert.equal(result.status, "unavailable")
    assert.equal(result.provider, null)
    assert.equal(result.model, null)
  }
  assert.equal(calls, 0)
})

test("runSystemOneShadow sends one exact endpoint request with Bearer when configured", async () => {
  let calls = 0
  let seen = null
  const result = await runSystemOneShadow({
    prompt: "choose a skill",
    candidates: CANDIDATES,
    config: BASE,
    env: ENV,
    fetchImpl: async (url, init) => {
      calls += 1
      seen = { url, init, body: JSON.parse(init.body) }
      return jsonResponse(validResponse())
    },
  })
  assert.equal(calls, 1)
  assert.equal(seen.url, ENDPOINT)
  assert.equal(seen.init.method, "POST")
  assert.equal(seen.init.redirect, "error")
  assert.equal(seen.init.headers["Content-Type"], "application/json")
  assert.equal(seen.init.headers.Authorization, `Bearer ${TEST_KEY}`)
  assert.equal(seen.body.model, MODEL)
  assert.equal(seen.body.state, "choose a skill")
  assert.equal(result.status, "ok")
  assert.equal(result.choice, "banner-design")
  assert.equal(result.topProb, 0.87)
  assert.equal(result.confidence, 0.81)
  assert.equal(result.provider, PROVIDER_LABEL)
  assert.equal(result.model, MODEL)
  assert.equal(JSON.stringify(result).includes(TEST_KEY), false)
})

test("runSystemOneShadow keyless mode sends no Authorization header", async () => {
  let seen = null
  const result = await runSystemOneShadow({
    prompt: "choose a skill",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "" },
    env: { [API_KEY_ENV]: TEST_KEY },
    fetchImpl: async (url, init) => {
      seen = { url, init }
      return jsonResponse(validResponse())
    },
  })
  assert.equal(result.status, "ok")
  assert.equal(seen.url, ENDPOINT)
  assert.deepEqual(seen.init.headers, { "Content-Type": "application/json" })
  assert.equal("Authorization" in seen.init.headers, false)
})

test("runSystemOneShadow maps none and low-confidence answers to abstain", async () => {
  const none = await runSystemOneShadow({
    prompt: "prompt",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "" },
    env: {},
    fetchImpl: async () => jsonResponse(validResponse({
      answer: { choice: "none", probabilities: { none: 0.9 }, confidence: 0.99 },
    })),
  })
  assert.equal(none.status, "abstain")
  assert.equal(none.choice, "none")
  assert.equal(none.topProb, 0.9)

  const low = await runSystemOneShadow({
    prompt: "prompt",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "" },
    env: {},
    fetchImpl: async () => jsonResponse(validResponse({
      answer: { choice: "banner-design", confidence: 0.49 },
    })),
  })
  assert.equal(low.status, "abstain")
  assert.equal(low.choice, "banner-design")
  assert.equal(low.confidence, 0.49)

  const missing = await runSystemOneShadow({
    prompt: "prompt",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "" },
    env: {},
    fetchImpl: async () => jsonResponse(validResponse({ answer: { confidence: undefined } })),
  })
  assert.equal(missing.status, "abstain")
  assert.equal(missing.confidence, null)

  const boundary = await runSystemOneShadow({
    prompt: "prompt",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "" },
    env: {},
    fetchImpl: async () => jsonResponse(validResponse({ answer: { confidence: 0.5 } })),
  })
  assert.equal(boundary.status, "ok")
})

test("runSystemOneShadow fails closed on statuses, redirects, malformed bodies, unknown choices, and errors", async () => {
  const cases = [
    () => jsonResponse(validResponse(), { ok: false, status: 401 }),
    () => jsonResponse(validResponse(), { ok: false, status: 402 }),
    () => jsonResponse(validResponse(), { ok: false, status: 403 }),
    () => jsonResponse(validResponse(), { ok: false, status: 422 }),
    () => jsonResponse(validResponse(), { ok: false, status: 429 }),
    () => jsonResponse(validResponse(), { ok: false, status: 500 }),
    () => jsonResponse(validResponse(), { ok: false, status: 302 }),
    () => jsonResponse(validResponse(), { ok: true, status: 302 }),
    () => jsonResponse(validResponse(), { invalidJson: true }),
    () => jsonResponse(validResponse({ answer: { choice: "unknown-skill" } })),
    () => jsonResponse(validResponse({ answer: { probabilities: { "banner-design": "0.9" } } })),
    () => jsonResponse(null),
  ]
  for (const makeResponse of cases) {
    let calls = 0
    const result = await runSystemOneShadow({
      prompt: "prompt",
      candidates: CANDIDATES,
      config: { ...BASE, apiKeyEnv: "" },
      env: {},
      fetchImpl: async () => {
        calls += 1
        return makeResponse()
      },
    })
    assert.equal(calls, 1)
    assert.equal(result.status, "failed")
    assert.equal(result.choice, null)
    assert.equal(result.topProb, null)
    assert.equal(result.confidence, null)
    assert.equal(result.provider, PROVIDER_LABEL)
    assert.equal(result.model, MODEL)
    assert.equal(JSON.stringify(result).includes("BODY_SECRET"), false)
  }

  let redirectSeen = null
  const redirectResult = await runSystemOneShadow({
    prompt: "prompt",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "" },
    env: {},
    fetchImpl: async (_url, init) => {
      redirectSeen = init
      if (init.redirect !== "error") throw new Error("redirect not disabled")
      throw new Error(`redirect blocked ${init.headers.Authorization ?? ""} ${ENDPOINT} BODY_SECRET`)
    },
  })
  assert.equal(redirectSeen.redirect, "error")
  assert.equal(redirectResult.status, "failed")
  assert.equal(redirectResult.provider, PROVIDER_LABEL)
  assert.equal(JSON.stringify(redirectResult).includes(TEST_KEY), false)
  assert.equal(JSON.stringify(redirectResult).includes(ENDPOINT), false)
})

test("runSystemOneShadow timeout covers fetch and body read with no retries", async (t) => {
  let calls = 0
  const fetchTimeout = await runSystemOneShadow({
    prompt: "prompt",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "", timeoutMs: 100 },
    env: {},
    fetchImpl: async () => {
      calls += 1
      return new Promise(() => {})
    },
  })
  assert.equal(calls, 1)
  assert.equal(fetchTimeout.status, "failed")

  calls = 0
  const bodyTimeout = await runSystemOneShadow({
    prompt: "prompt",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "", timeoutMs: 100 },
    env: {},
    fetchImpl: async () => {
      calls += 1
      return {
        ok: true,
        status: 200,
        json: () => new Promise(() => {}),
      }
    },
  })
  assert.equal(calls, 1)
  assert.equal(bodyTimeout.status, "failed")
  assert.ok(bodyTimeout.latency >= 50)
})

test("runSystemOneShadow ignores poisoned response fields and response secrets", async () => {
  const result = await runSystemOneShadow({
    prompt: "prompt secret",
    candidates: CANDIDATES,
    config: { ...BASE, apiKeyEnv: "" },
    env: {},
    fetchImpl: async () => jsonResponse({
      ...validResponse(),
      secretTop: "POISON_TOP_SECRET",
      usage: { apiKey: TEST_KEY },
      answers: {
        skill: {
          ...validResponse().answers.skill,
          secretAnswer: "POISON_ANSWER_SECRET",
        },
      },
    }),
  })
  assert.equal(result.status, "ok")
  const text = JSON.stringify(result)
  for (const secret of ["POISON_TOP_SECRET", "POISON_ANSWER_SECRET", TEST_KEY, "ENDPOINT"]) {
    assert.equal(text.includes(secret), false, secret)
  }
  assert.deepEqual(Object.keys(result).sort(),
    ["choice", "confidence", "kind", "latency", "model", "provider", "status", "topProb"])
})

test("route shadow runs once for ambiguity, records agreement, and changes nothing", async (t) => {
  const root = tempDir(t)
  writeSkill(root, "alpha-skill", "alpha rocket launch checklist mission", ["alpha", "rocket", "launch"])
  writeSkill(root, "beta-skill", "alpha rocket launch checklist mission", ["alpha", "rocket", "launch"])
  writeSkill(root, "beta-skill", "alpha rocket launch checklist mission", ["alpha", "rocket", "launch"])
  writeSkill(root, "gamma-skill", "quarterly payroll reconciliation ledger", ["payroll", "ledger", "reconciliation"])
  withApiKey(t, TEST_KEY)

  let calls = 0
  let seen = null
  mockGlobalFetch(t, async (url, init) => {
    calls += 1
    seen = { url, init, body: JSON.parse(init.body) }
    return jsonResponse(validResponse({
      answer: {
        choice: "beta-skill",
        probabilities: { "beta-skill": 0.9, none: 0.1 },
        confidence: 0.9,
        secretAnswer: "POISON_RESPONSE_SECRET",
      },
      secretTop: "POISON_TOP_SECRET",
    }))
  })

  const baselineState = path.join(root, "baseline-state")
  const shadowState = path.join(root, "shadow-state")
  const sessionId = "system-one-shadow-compare"
  const common = {
    prompt: "alpha rocket launch checklist mission",
    cwd: root,
    home: root,
    sessionId,
    format: "json",
    includeGlobal: false,
    extraSkillDirs: [root],
  }
  const baselineCfg = cloneConfig({
    stateDir: baselineState,
    threshold: 0.5,
    margin: 1.3,
    llm: { enabled: false },
    embedding: { enabled: false },
  })
  const shadowCfg = cloneConfig({
    ...baselineCfg,
    stateDir: shadowState,
    systemOne: { ...BASE },
  })
  const baseline = await route({ ...common, config: baselineCfg })
  const shadowed = await route({ ...common, config: shadowCfg })

  assert.equal(calls, 1)
  assert.equal(seen.url, ENDPOINT)
  assert.equal(seen.init.method, "POST")
  assert.equal(seen.init.redirect, "error")
  assert.equal(seen.init.headers.Authorization, `Bearer ${TEST_KEY}`)
  assert.equal(seen.init.headers["Content-Type"], "application/json")
  assert.equal(seen.body.state, common.prompt)
  assert.equal(seen.body.model, MODEL)
  assert.deepEqual(Object.keys(seen.body.questions.skill.criteria).sort(),
    ["alpha-skill", "beta-skill", "none"])
  assert.equal(JSON.stringify(seen.body).includes("SKILL_BODY_SECRET_NEVER_SENT"), false)
  assert.equal(JSON.stringify(seen.body).includes(TEST_KEY), false)

  assert.deepEqual(shadowed.skills.map((s) => s.id), baseline.skills.map((s) => s.id))
  assert.equal(shadowed.skill, null)
  assert.equal(shadowed.confidence, baseline.confidence)
  assert.equal(shadowed.injection, baseline.injection)
  assert.equal(shadowed.injectionMode, baseline.injectionMode)
  assert.equal(shadowed.layer, baseline.layer)

  const baseKeys = Object.keys(readState(stateFilePath(baselineState, sessionKey({ sessionId, cwd: root }))).injected).sort()
  const shadowKeys = Object.keys(readState(stateFilePath(shadowState, sessionKey({ sessionId, cwd: root }))).injected).sort()
  assert.deepEqual(shadowKeys, baseKeys)

  const { raw, record } = firstTraceRecord(shadowState)
  const resolver = record.resolvers.find((entry) => entry.kind === "system-one")
  assert.ok(resolver)
  assert.equal(resolver.status, "ok")
  assert.equal(resolver.choice, "beta-skill")
  assert.equal(resolver.topProb, 0.9)
  assert.equal(resolver.confidence, 0.9)
  assert.equal(resolver.agreement, "disagree")
  assert.equal(resolver.provider, PROVIDER_LABEL)
  assert.equal(resolver.model, MODEL)
  assert.equal(Number.isFinite(resolver.latency), true)
  assert.equal(raw.includes("shadow.example.test"), true)
  for (const secret of ["POISON_RESPONSE_SECRET", "POISON_TOP_SECRET", common.prompt, TEST_KEY,
    ENDPOINT, "https://shadow", ":8443", "custom/prefix", "Bearer"]) {
    assert.equal(raw.includes(secret), false, secret)
  }

  const report = stats({ stateDir: shadowState, config: {} })
  assert.match(report, /System One \(shadow\):/)
  assert.match(report, /count: 1/)
  assert.match(report, /providers: shadow\.example\.test=1/)
  assert.match(report, /models: shadow-model-v2=1/)
  assert.match(report, /ok=1 abstain=0 unavailable=0 failed=0/)
  assert.match(report, /beta-skill=1/)
  assert.match(report, /agreement rate: 0\.0% \(0\/1\)/)
  for (const secret of ["POISON_RESPONSE_SECRET", "POISON_TOP_SECRET", TEST_KEY, ENDPOINT, ":8443", "custom/prefix"]) {
    assert.equal(report.includes(secret), false, secret)
  }
  const baselineReport = stats({ stateDir: baselineState, config: {} })
  assert.equal(baselineReport.includes("System One (shadow):"), false)

  const clearRoute = await route({
    ...common,
    prompt: "quarterly payroll reconciliation ledger",
    config: shadowCfg,
  })
  assert.equal(clearRoute.skill.id, "gamma-skill")
  const repeated = await route({
    ...common,
    prompt: "quarterly payroll reconciliation ledger",
    config: shadowCfg,
  })
  assert.equal(repeated.confidence, "none")
  const dedupePrompt = await route({
    ...common,
    prompt: "ledger reconciliation payroll quarterly",
    config: shadowCfg,
  })
  assert.equal(dedupePrompt.confidence, "none")
  assert.equal(calls, 1)
})

test("route shadow agreement treats low-confidence abstention as none", async (t) => {
  const root = tempDir(t)
  writeSkill(root, "alpha-skill", "alpha rocket launch checklist mission", ["alpha", "rocket", "launch"])
  writeSkill(root, "beta-skill", "alpha rocket launch checklist mission", ["alpha", "rocket", "launch"])
  withApiKey(t, TEST_KEY)

  mockGlobalFetch(t, async () => jsonResponse(validResponse({
    answer: {
      choice: "beta-skill",
      probabilities: { "beta-skill": 0.9, none: 0.1 },
      confidence: 0.49,
    },
  })))

  const prompt = "alpha rocket launch checklist mission"
  const shadowState = path.join(root, "shadow-state")
  const cfg = cloneConfig({
    stateDir: shadowState,
    threshold: 0.5,
    margin: 1.3,
    llm: { enabled: false },
    embedding: { enabled: false },
    systemOne: { ...BASE },
  })
  const result = await route({
    prompt,
    cwd: root,
    home: root,
    sessionId: "shadow-abstain-none",
    format: "json",
    includeGlobal: false,
    extraSkillDirs: [root],
    config: cfg,
  })
  assert.equal(result.skill, null)
  const resolver = firstTraceRecord(shadowState).record.resolvers.find((entry) => entry.kind === "system-one")
  assert.ok(resolver)
  assert.equal(resolver.status, "abstain")
  assert.equal(resolver.choice, "beta-skill")
  assert.equal(resolver.agreement, "agree")
  assert.equal(resolver.provider, PROVIDER_LABEL)
  assert.equal(resolver.model, MODEL)
})

test("route does not run shadow for exact matches, clear winners, disabled, or incomplete config", async (t) => {
  const root = tempDir(t)
  writeSkill(root, "alpha-skill", "alpha rocket launch checklist mission", ["alpha", "rocket", "launch"])
  writeSkill(root, "beta-skill", "alpha rocket launch checklist mission", ["alpha", "rocket", "launch"])
  writeSkill(root, "gamma-skill", "quarterly payroll reconciliation ledger", ["payroll", "ledger", "reconciliation"])
  withApiKey(t, TEST_KEY)
  let calls = 0
  mockGlobalFetch(t, async () => {
    calls += 1
    return jsonResponse(validResponse())
  })
  const baseCfg = {
    extraSkillDirs: [root],
    threshold: 0.5,
    margin: 1.3,
    llm: { enabled: false },
    embedding: { enabled: false },
  }
  const run = (sessionId, prompt, systemOne) => route({
    prompt,
    cwd: root,
    home: root,
    sessionId,
    format: "json",
    config: cloneConfig({
      ...baseCfg,
      stateDir: path.join(root, `state-${sessionId}`),
      systemOne,
    }),
    includeGlobal: false,
  })

  const exact = await run("exact-shadow", "alpha-skill", BASE)
  assert.equal(exact.confidence, "high")
  const clear = await run("clear-shadow", "quarterly payroll reconciliation ledger", BASE)
  assert.equal(clear.skill.id, "gamma-skill")
  assert.equal(clear.confidence, "high")
  const disabled = await run("disabled-shadow", "alpha rocket launch checklist mission", { ...BASE, enabled: false })
  assert.equal(disabled.skill, null)
  const missingModel = await run("missing-model-shadow", "alpha rocket launch checklist mission", { ...BASE, model: "" })
  assert.equal(missingModel.skill, null)
  const badEndpoint = await run("bad-endpoint-shadow", "alpha rocket launch checklist mission", {
    ...BASE,
    endpoint: "http://remote.example.test/v1/systemone",
  })
  assert.equal(badEndpoint.skill, null)
  assert.equal(calls, 0)

  withApiKey(t, undefined)
  const unavailable = await run("missing-key-shadow", "alpha rocket launch checklist mission", BASE)
  assert.equal(unavailable.skill, null)
  assert.equal(calls, 0)
  const resolver = firstTraceRecord(path.join(root, "state-missing-key-shadow"))
    .record.resolvers.find((entry) => entry.kind === "system-one")
  assert.ok(resolver)
  assert.equal(resolver.status, "unavailable")
  assert.equal(resolver.provider, null)
  assert.equal(resolver.model, null)
})

test("trace stats and status aggregate provider labels and models and keep legacy records readable", (t) => {
  const stateDir = tempDir(t)
  const dir = path.join(stateDir, "trace")
  fs.mkdirSync(dir, { recursive: true })
  const base = {
    timestamp: "2026-12-20T10:00:00.000Z",
    host: "opencode",
    source: "cli",
    session: "0123456789abcdef",
    promptHash: "a".repeat(64),
    reason: null,
    dedupe: false,
    layer: "lexical",
    confidence: "none",
    skillCount: 2,
    top: [],
    selected: [],
    injectionChars: 0,
    ms: { discovery: 1, indexing: 0, scoring: 1, resolver: 0, injection: 0, total: 2 },
  }
  const write = (records, name) => {
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ ...base, ...records }))
  }
  write({ resolvers: [] }, "decision-1700000000001-00000000-0000-4000-8000-000000000001.json")
  write({
    resolvers: [
      { kind: "llm", status: "unavailable", latency: 1 },
      {
        kind: "system-one",
        status: "ok",
        latency: 10,
        choice: "banner-design",
        topProb: 0.9,
        confidence: 0.8,
        agreement: "agree",
        provider: "provider.example.test",
        model: "model-a",
        prompt: "PROMPT_SECRET",
        url: "http://secret.local",
        apiKey: TEST_KEY,
      },
    ],
  }, "decision-1700000000002-00000000-0000-4000-8000-000000000002.json")
  write({
    resolvers: [
      {
        kind: "system-one",
        status: "abstain",
        latency: 30,
        choice: "none",
        topProb: 0.4,
        confidence: 0.3,
        agreement: "disagree",
        provider: "typesafe",
        model: "jev-1.16.0",
        fullUrl: "https://api.typesafe.ai/v1/systemone?x=1",
        apiKey: TEST_KEY,
      },
      { kind: "system-one", status: "abstain", latency: 20, choice: "none", topProb: 0.9, confidence: 0.9, agreement: "disagree" },
      {
        kind: "system-one",
        status: "failed",
        latency: 40,
        choice: null,
        topProb: null,
        confidence: null,
        agreement: null,
        provider: "https://hidden.example.test:7777/path",
        model: "x".repeat(100),
        rawBody: "RAW_RESPONSE_SECRET",
      },
      { kind: "system-one", status: "unavailable", latency: 0, choice: null, topProb: null, confidence: null, agreement: null },
    ],
  }, "decision-1700000000003-00000000-0000-4000-8000-000000000003.json")
  fs.writeFileSync(path.join(stateDir, "0123456789abcdef.json"), JSON.stringify({ injected: {} }))

  const report = stats({ stateDir, config: {} })
  assert.match(report, /System One \(shadow\):/)
  assert.match(report, /count: 5/)
  assert.match(report, /providers: unspecified=3 provider\.example\.test=1 typesafe=1/)
  assert.match(report, /models: unspecified=3 jev-1\.16\.0=1 model-a=1/)
  assert.match(report, /statuses: ok=1 abstain=2 unavailable=1 failed=1/)
  assert.match(report, /latency ms: n=5 p50=20\.00 p95=38\.00/)
  assert.match(report, /selections: none=2 banner-design=1/)
  assert.match(report, /abstention rate: 40\.0%/)
  assert.match(report, /failure rate: 20\.0%/)
  assert.match(report, /agreement rate: 33\.3% \(1\/3\)/)
  for (const secret of ["PROMPT_SECRET", "secret.local", TEST_KEY, "RAW_RESPONSE_SECRET",
    "hidden.example.test", "7777", "api.typesafe.ai", "x".repeat(70)]) {
    assert.equal(report.includes(secret), false, secret)
  }
  assert.match(report, /Resolvers:/)
  assert.match(report, /llm:unavailable: 1/)

  const s = systemOneStats([JSON.parse(fs.readFileSync(path.join(dir,
    "decision-1700000000003-00000000-0000-4000-8000-000000000003.json"), "utf8"))])
  assert.equal(s.total, 4)
  assert.deepEqual(s.providerCounts, { unspecified: 3, typesafe: 1 })
  assert.deepEqual(s.modelCounts, { unspecified: 3, "jev-1.16.0": 1 })

  const legacyStatus = status({ stateDir, host: "opencode", config: {} })
  assert.match(legacyStatus, /system-one=abstain/)
  assert.match(legacyStatus, /provider=typesafe model=jev-1\.16\.0/)
  for (const secret of ["PROMPT_SECRET", "secret.local", TEST_KEY, "RAW_RESPONSE_SECRET", "hidden.example.test"]) {
    assert.equal(legacyStatus.includes(secret), false, secret)
  }
  fs.unlinkSync(path.join(dir, "decision-1700000000003-00000000-0000-4000-8000-000000000003.json"))
  const latestStatus = status({ stateDir, host: "opencode", config: {} })
  assert.match(latestStatus, /system-one=ok/)
  assert.match(latestStatus, /provider=provider\.example\.test model=model-a/)
})

test("system-one implementation has no hardcoded provider defaults or branches", () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, "lib", "system-one.mjs"), "utf8")
  assert.equal(/typesafe|nace|openrouter|opencode|ollama|jev|drex/i.test(source), false)
  const config = fs.readFileSync(path.join(REPO_ROOT, "config.example.json"), "utf8")
  assert.equal(/"provider"/.test(JSON.parse(config).systemOne), false)
  assert.deepEqual(JSON.parse(config).systemOne, DEFAULT_CONFIG.systemOne)
})

test("eval mock mode runs offline and reports metrics without provider pricing", async () => {
  const mock = await runNode(["eval/run-system-one-eval.mjs", "--mock"])
  assert.equal(mock.code, 0, mock.stderr)
  assert.match(mock.stdout, /Mode: mock \(no network calls\)/)
  assert.match(mock.stdout, /System One shadow eval \(12 cases\)/)
  assert.match(mock.stdout, /baseline label agreement: 12\/12/)
  assert.match(mock.stdout, /abstention rate:/)
  assert.match(mock.stdout, /failure rate:/)
  assert.match(mock.stdout, /latency ms: n=12/)
  assert.equal(/\$\d|\$0\.|per 1M|jev|typesafe/i.test(mock.stdout), false)
})

test("eval live mode exits clearly when endpoint/model or key env are missing", async (t) => {
  const dir = tempDir(t)
  const writeConfig = (name, systemOne) => {
    const file = path.join(dir, name)
    fs.writeFileSync(file, JSON.stringify({ systemOne }))
    return file
  }
  const missingEndpoint = await runNode(["eval/run-system-one-eval.mjs"], {
    env: { SKILLS_AUTO_CONFIG: writeConfig("missing-endpoint.json", { endpoint: "", model: "custom-model" }) },
  })
  assert.notEqual(missingEndpoint.code, 0)
  assert.match(missingEndpoint.stderr, /systemOne\.endpoint and systemOne\.model/)
  assert.equal(/typesafe|nace|openrouter|opencode|ollama|jev|drex/i.test(missingEndpoint.stderr), false)

  const missingModel = await runNode(["eval/run-system-one-eval.mjs"], {
    env: { SKILLS_AUTO_CONFIG: writeConfig("missing-model.json", { endpoint: "http://127.0.0.1:9/custom", model: "" }) },
  })
  assert.notEqual(missingModel.code, 0)
  assert.match(missingModel.stderr, /systemOne\.endpoint and systemOne\.model/)
  assert.equal(/typesafe|nace|openrouter|opencode|ollama|jev|drex/i.test(missingModel.stderr), false)

  const keyName = "SYSTEM_ONE_EVAL_MISSING_KEY_TEST"
  delete process.env[keyName]
  const missingKey = await runNode(["eval/run-system-one-eval.mjs"], {
    env: {
      SKILLS_AUTO_CONFIG: writeConfig("missing-key.json", {
        endpoint: "http://127.0.0.1:9/custom",
        model: "custom-model",
        apiKeyEnv: keyName,
      }),
    },
  })
  assert.notEqual(missingKey.code, 0)
  assert.match(missingKey.stderr, new RegExp(`environment variable ${keyName}`))
  assert.equal(/paste|sk-|typesafe|nace|openrouter|opencode|ollama|jev|drex/i.test(missingKey.stderr), false)
})

test("eval live mode uses local endpoint, model, and keyless config exactly", async (t) => {
  let requests = 0
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => { body += chunk })
    req.on("end", () => {
      requests += 1
      const parsed = JSON.parse(body)
      const ids = Object.keys(parsed.questions.skill.criteria).filter((id) => id !== "none")
      seen.push({ url: req.url, headers: req.headers, body: parsed })
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({
        answers: {
          skill: {
            type: "choice",
            choice: ids[0] ?? "none",
            probabilities: ids[0] ? { [ids[0]]: 0.9, none: 0.1 } : { none: 0.9 },
            confidence: 0.9,
          },
        },
        usage: { input_tokens: 7, output_tokens: 2 },
      }))
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const port = server.address().port
  const endpoint = `http://127.0.0.1:${port}/custom/systemone`
  const cfgFile = path.join(tempDir(t), "config.json")
  fs.writeFileSync(cfgFile, JSON.stringify({
    systemOne: { enabled: true, endpoint, model: "custom-eval-model", apiKeyEnv: "" },
  }))
  const result = await runNode(["eval/run-system-one-eval.mjs"], {
    env: { SKILLS_AUTO_CONFIG: cfgFile },
  })
  assert.equal(result.code, 0, result.stderr)
  assert.match(result.stdout, /Mode: live \(provider=localhost, model=custom-eval-model\)/)
  assert.match(result.stdout, /tokens: input=84 output=24/)
  assert.equal(requests, 12)
  assert.ok(seen.every((entry) => entry.url === "/custom/systemone"))
  assert.ok(seen.every((entry) => entry.body.model === "custom-eval-model"))
  assert.ok(seen.every((entry) => !("authorization" in entry.headers)))
  assert.equal(/typesafe|nace|openrouter|opencode|ollama|jev|drex|\$\d/i.test(result.stdout), false)
})
