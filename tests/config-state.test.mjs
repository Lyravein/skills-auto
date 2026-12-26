import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"

import { DEFAULT_CONFIG, loadConfig } from "../lib/config.mjs"
import {
  sessionKey,
  stateFilePath,
  promptHash,
  readState,
  writeState,
  pruneState,
  resetSession,
} from "../lib/state.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function tempDir(prefix = "skills-auto-config-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function hash16(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex").slice(0, 16)
}

test("DEFAULT_CONFIG pins hardened defaults", () => {
  assert.equal(DEFAULT_CONFIG.threshold, 2.2)
  assert.equal(DEFAULT_CONFIG.margin, 1.3)
  assert.equal(DEFAULT_CONFIG.minLexicalMatches, 2)
  assert.equal(DEFAULT_CONFIG.maxSkills, 1)
  assert.equal(DEFAULT_CONFIG.maxInjectChars, 9500)
  assert.deepEqual(DEFAULT_CONFIG.disabledSkills, ["auto-skill-router"])
  assert.deepEqual(DEFAULT_CONFIG.extraSkillDirs, [])
  assert.equal(DEFAULT_CONFIG.stateMaxAgeDays, 7)
  assert.equal(DEFAULT_CONFIG.stateDir, "")
  assert.deepEqual(DEFAULT_CONFIG.llm, {
    enabled: false,
    baseUrl: "",
    model: "",
    apiKeyEnv: "SKILLS_AUTO_API_KEY",
    timeoutMs: 8000,
  })
  assert.deepEqual(DEFAULT_CONFIG.embedding, {
    enabled: false,
    provider: "ollama",
    cacheDir: "",
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen3-embedding:0.6b",
    highThreshold: 0.62,
    mediumThreshold: 0.5,
    margin: 0.06,
    mediumMargin: 0.03,
    keepAlive: "30m",
    timeoutMs: 2500,
    fallbackToLexical: true,
  })
  assert.deepEqual(DEFAULT_CONFIG.injection, {
    summary: { enabled: false, minBodyChars: 4000, maxChars: 1200 },
  })
})

test("loadConfig deep merges embedding and llm blocks", () => {
  const dir = tempDir()
  const prev = process.env.SKILLS_AUTO_CONFIG
  try {
    const good = path.join(dir, "config.json")
    fs.writeFileSync(good, JSON.stringify({ threshold: 3, embedding: { enabled: true } }))
    process.env.SKILLS_AUTO_CONFIG = good
    const fromFile = loadConfig()
    assert.equal(fromFile.threshold, 3)
    assert.equal(fromFile.embedding.enabled, true)
    assert.equal(fromFile.embedding.highThreshold, 0.62)
    assert.equal(fromFile.llm.apiKeyEnv, "SKILLS_AUTO_API_KEY")

    const bad = path.join(dir, "bad.json")
    fs.writeFileSync(bad, "{not valid json")
    process.env.SKILLS_AUTO_CONFIG = bad
    const withOverride = loadConfig({ embedding: { enabled: true } })
    assert.equal(withOverride.embedding.enabled, true)
    assert.equal(withOverride.embedding.highThreshold, 0.62)
    assert.equal(withOverride.threshold, 2.2)

    const llmOverride = loadConfig({ llm: { model: "m" } })
    assert.equal(llmOverride.llm.model, "m")
    assert.equal(llmOverride.llm.apiKeyEnv, "SKILLS_AUTO_API_KEY")
    assert.equal(llmOverride.llm.timeoutMs, 8000)

    const injectionOverride = loadConfig({ injection: { summary: { enabled: true, maxChars: 600 } } })
    assert.deepEqual(injectionOverride.injection.summary, { enabled: true, minBodyChars: 4000, maxChars: 600 })
  } finally {
    if (prev === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("config.example.json matches DEFAULT_CONFIG", () => {
  const example = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config.example.json"), "utf8"))
  assert.deepEqual(example, DEFAULT_CONFIG)
})

test("writeState and readState round trip", () => {
  const dir = tempDir()
  try {
    const file = path.join(dir, "session.json")
    const state = { injected: { a: 1 }, lastPromptHash: "h", updatedAt: 5 }
    writeState(file, state, { stateDir: dir })
    assert.deepEqual(readState(file), state)

    assert.deepEqual(readState(path.join(dir, "missing.json")), { injected: {} })

    fs.writeFileSync(file, "{broken")
    assert.deepEqual(readState(file), { injected: {} })

    fs.writeFileSync(file, JSON.stringify([1, 2]))
    assert.deepEqual(readState(file), { injected: {} })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("state helpers derive session keys, paths, and prompt hashes", () => {
  assert.equal(sessionKey({ sessionId: "abc" }), "abc")
  assert.equal(sessionKey({ cwd: "/tmp/x" }), `cwd:${hash16(path.resolve("/tmp/x"))}`)
  assert.equal(stateFilePath("/tmp/state", "abc"), path.join("/tmp/state", `${hash16("abc")}.json`))
  const expectedHash = crypto.createHash("sha256").update("hello").digest("hex")
  assert.equal(promptHash("  hello  "), expectedHash)
})

test("resetSession honors config.stateDir", () => {
  const dir = tempDir()
  const envDir = tempDir()
  const argDir = tempDir()
  try {
    const configFile = stateFilePath(dir, "s")
    fs.writeFileSync(configFile, JSON.stringify({ injected: {} }))
    resetSession({ sessionId: "s", cwd: "/tmp/x", config: { stateDir: dir }, env: {} })
    assert.equal(fs.existsSync(configFile), false)

    const configFile2 = stateFilePath(dir, "s")
    const envFile = stateFilePath(envDir, "s")
    fs.writeFileSync(configFile2, JSON.stringify({ injected: {} }))
    fs.writeFileSync(envFile, JSON.stringify({ injected: {} }))
    resetSession({
      sessionId: "s",
      cwd: "/tmp/x",
      config: { stateDir: dir },
      env: { SKILLS_AUTO_STATE_DIR: envDir },
    })
    assert.equal(fs.existsSync(envFile), false)
    assert.equal(fs.existsSync(configFile2), true)

    const argFile = stateFilePath(argDir, "s")
    const envFile2 = stateFilePath(envDir, "s")
    fs.writeFileSync(argFile, JSON.stringify({ injected: {} }))
    fs.writeFileSync(envFile2, JSON.stringify({ injected: {} }))
    resetSession({
      sessionId: "s",
      cwd: "/tmp/x",
      stateDir: argDir,
      env: { SKILLS_AUTO_STATE_DIR: envDir },
    })
    assert.equal(fs.existsSync(argFile), false)
    assert.equal(fs.existsSync(envFile2), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(envDir, { recursive: true, force: true })
    fs.rmSync(argDir, { recursive: true, force: true })
  }
})

test("pruneState removes stale state files", () => {
  const dir = tempDir()
  try {
    const stale = path.join(dir, "stale.json")
    const fresh = path.join(dir, "fresh.json")
    const other = path.join(dir, "notes.txt")
    fs.writeFileSync(stale, "{}")
    fs.writeFileSync(fresh, "{}")
    fs.writeFileSync(other, "keep")
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    fs.utimesSync(stale, old, old)
    fs.utimesSync(other, old, old)

    pruneState(dir, { maxAgeDays: 7 })
    assert.equal(fs.existsSync(stale), false)
    assert.equal(fs.existsSync(fresh), true)
    assert.equal(fs.existsSync(other), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("writeState sweeps stale state files in stateDir", () => {
  const dir = tempDir()
  try {
    const stale = path.join(dir, "old.json")
    fs.writeFileSync(stale, "{}")
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    fs.utimesSync(stale, old, old)

    const file = path.join(dir, "current.json")
    writeState(file, { injected: {} }, { stateDir: dir, stateMaxAgeDays: 7 })
    assert.equal(fs.existsSync(stale), false)
    assert.equal(fs.existsSync(file), true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
