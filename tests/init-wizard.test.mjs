import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { runInitWizard, parseInitArgs } from "../lib/init-wizard.mjs"
import { buildInitPlan } from "../lib/init-plan.mjs"
import { DEFAULT_CONFIG } from "../lib/config.mjs"

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-init-test-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { dir, home: path.join(dir, "home"), configPath: path.join(dir, "config.json"), state: path.join(dir, "state") }
}

function output() {
  return { text: "", write(value) { this.text += value } }
}

function run(box, rawArgs = [], extra = {}) {
  return runInitWizard({ rawArgs: ["--home", box.home, "--config", box.configPath, ...rawArgs], output: output(), whichFn: () => null, ...extra })
}

test("dry-run and confirmation cancel do not write files", async (t) => {
  const box = sandbox(t)
  const dry = await run(box, ["--host", "opencode", "--dry-run"])
  assert.equal(dry.wrote, false)
  assert.equal(fs.existsSync(box.configPath), false)
  const cancel = await run(box, ["--host", "opencode"], { input: "n\n", doctorFn: async () => "" })
  assert.equal(cancel.wrote, false)
  assert.equal(fs.existsSync(box.configPath), false)
})

test("no detected host exits cleanly without writing", async (t) => {
  const box = sandbox(t)
  const result = await run(box)
  assert.equal(result.exitCode, 0)
  assert.equal(fs.existsSync(box.configPath), false)
})

test("lexical-only config keeps optional routes off and cache on", async (t) => {
  const box = sandbox(t)
  const result = await run(box, ["--host", "claude", "--lexical-only", "--yes"])
  assert.equal(result.ok, true)
  const cfg = JSON.parse(fs.readFileSync(box.configPath, "utf8"))
  assert.equal(cfg.embedding.enabled, false)
  assert.equal(cfg.llm.enabled, false)
  assert.equal(cfg.systemOne.enabled, false)
  assert.equal(cfg.injection.summary.enabled, false)
  assert.equal(cfg.switcher.enabled, false)
  assert.equal(cfg.switcher.autoDisable, "manual")
  assert.equal(cfg.cache.enabled, true)
})

test("embedding unavailable degrades to lexical without network", async (t) => {
  const box = sandbox(t)
  const result = await run(box, ["--host", "claude", "--embedding", "--yes"], {
    setupFn: async () => ({ ok: false }),
  })
  assert.equal(result.ok, true)
  assert.equal(JSON.parse(fs.readFileSync(box.configPath, "utf8")).embedding.enabled, false)
})

test("optional endpoint and env settings are stored without raw secrets", async (t) => {
  const box = sandbox(t)
  await run(box, ["--host", "portable", "--yes", "--llm-base-url", "http://127.0.0.1:8080/v1", "--llm-model", "model-x", "--llm-api-key-env", "MY_LLM_KEY", "--system-one-endpoint", "http://127.0.0.1:11434/v1/systemone", "--system-one-model", "system-model", "--system-one-api-key-env", "MY_SYSTEM_KEY"])
  const text = fs.readFileSync(box.configPath, "utf8")
  const cfg = JSON.parse(text)
  assert.deepEqual([cfg.llm.baseUrl, cfg.llm.model, cfg.llm.apiKeyEnv, cfg.llm.enabled], ["http://127.0.0.1:8080/v1", "model-x", "MY_LLM_KEY", true])
  assert.deepEqual([cfg.systemOne.endpoint, cfg.systemOne.model, cfg.systemOne.apiKeyEnv, cfg.systemOne.enabled], ["http://127.0.0.1:11434/v1/systemone", "system-model", "MY_SYSTEM_KEY", true])
  assert.equal(Object.hasOwn(cfg.systemOne, "provider"), false)
  assert.equal(text.includes("raw-secret"), false)
  const empty = buildInitPlan({ hosts: [], routing: { systemOneEndpoint: "", systemOneModel: "" }, configPath: path.join(box.dir, "empty.json"), home: box.home, pkgRoot: process.cwd() })
  assert.equal(empty.config.systemOne.enabled, false)
  assert.equal(empty.config.systemOne.endpoint, "")
  const emptyLlm = buildInitPlan({ hosts: [], routing: { llmBaseUrl: "", llmModel: "" }, configPath: path.join(box.dir, "empty-llm.json"), home: box.home, pkgRoot: process.cwd() })
  assert.equal(emptyLlm.config.llm.enabled, false)
  const leaked = buildInitPlan({ hosts: [], routing: { systemOneApiKeyEnv: "actual-secret-value" }, configPath: path.join(box.dir, "secret.json"), home: box.home, pkgRoot: process.cwd() })
  assert.equal(leaked.ok, false)
})

test("existing fields survive, updates backup, and repeated run is noop", async (t) => {
  const box = sandbox(t)
  fs.writeFileSync(box.configPath, JSON.stringify({ threshold: 9, disabledSkills: ["x"], extraSkillDirs: ["/skills"], switcher: { keep: ["keep-me"] }, custom: { value: 1 } }))
  const first = await run(box, ["--host", "claude", "--summary", "--yes"], { now: () => 123 })
  assert.equal(first.ok, true)
  assert.equal(fs.existsSync(`${box.configPath}.bak.123`), true)
  const cfg = JSON.parse(fs.readFileSync(box.configPath, "utf8"))
  assert.deepEqual([cfg.threshold, cfg.disabledSkills, cfg.extraSkillDirs, cfg.switcher.keep, cfg.custom], [9, ["x"], ["/skills"], ["keep-me"], { value: 1 }])
  const again = await run(box, ["--host", "claude", "--summary", "--yes"])
  assert.equal(again.plan.configAction, "noop")
})

test("interactive defaults preserve existing summary and switcher settings", async (t) => {
  const box = sandbox(t)
  fs.writeFileSync(box.configPath, JSON.stringify({
    injection: { summary: { enabled: true } },
    switcher: { enabled: true, autoDisable: "idle" },
  }))
  const result = await run(box, ["--host", "claude"], { input: `${"\n".repeat(10)}y\n` })
  assert.equal(result.ok, true)
  const cfg = JSON.parse(fs.readFileSync(box.configPath, "utf8"))
  assert.equal(cfg.injection.summary.enabled, true)
  assert.equal(cfg.switcher.enabled, true)
  assert.equal(cfg.switcher.autoDisable, "idle")
})

test("creation preview masks nested secrets and single-token URL userinfo", (t) => {
  const box = sandbox(t)
  DEFAULT_CONFIG.previewRegression = {
    nested: { apiSecret: "nested-secret-value" },
    endpoint: "https://token@example.com/v1",
  }
  try {
    const plan = buildInitPlan({ hosts: [], configPath: box.configPath, home: box.home, pkgRoot: process.cwd() })
    assert.equal(plan.ok, true)
    assert.ok(plan.diff.some((line) => line.includes("[URL credentials redacted]")))
    assert.equal(plan.diff.join("\n").includes("nested-secret-value"), false)
    assert.equal(plan.diff.join("\n").includes("token@example.com"), false)
  } finally {
    delete DEFAULT_CONFIG.previewRegression
  }
})

test("invalid config refuses and symlink conflicts are safe", async (t) => {
  const box = sandbox(t)
  fs.writeFileSync(box.configPath, "not json")
  assert.equal((await run(box, ["--host", "claude", "--yes"])).ok, false)
  const link = path.join(box.home, ".config/opencode/plugins/skills-auto.js")
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync("/wrong/target", link)
  const noConfirm = await run(box, ["--host", "opencode", "--yes"])
  assert.equal(noConfirm.ok, false)
  assert.equal(fs.readlinkSync(link), "/wrong/target")
  const fileLink = path.join(box.home, ".gemini/config/plugins/skills-auto")
  fs.mkdirSync(path.dirname(fileLink), { recursive: true })
  fs.writeFileSync(fileLink, "keep")
  assert.equal((await run(box, ["--host", "antigravity", "--yes", "--force-symlink"])).ok, false)
  assert.equal(fs.readFileSync(fileLink, "utf8"), "keep")
})

test("correct symlink is a noop and confirmed wrong symlink is backed up", async (t) => {
  const box = sandbox(t)
  const link = path.join(box.home, ".config/opencode/plugins/skills-auto.js")
  const target = path.resolve("adapters/opencode/skills-auto.js")
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(target, link)
  const noop = await run(box, ["--host", "opencode", "--dry-run"])
  assert.equal(noop.plan.symlinks[0].kind, "noop")
  fs.unlinkSync(link)
  fs.symlinkSync("/wrong", link)
  const fixed = await run(box, ["--host", "opencode", "--force-symlink", "--yes"], { now: () => 456, doctorFn: async () => "PROVEN" })
  assert.equal(fixed.ok, true)
  assert.equal(fs.readlinkSync(link), target)
  assert.equal(fs.readlinkSync(`${link}.bak.456`), "/wrong")
})

test("mid-flight failure reports already applied config and backup rollback steps", async (t) => {
  const box = sandbox(t)
  fs.writeFileSync(box.configPath, JSON.stringify({ threshold: 7 }))
  const blocked = path.join(box.home, ".config/opencode/plugins")
  fs.mkdirSync(path.dirname(blocked), { recursive: true })
  fs.writeFileSync(blocked, "not a directory")
  const result = await run(box, ["--host", "opencode", "--summary", "--yes"], { now: () => 789, doctorFn: async () => "PROVEN" })
  assert.equal(result.ok, false)
  assert.ok(result.result.applied.some((entry) => entry.type === "config"))
  assert.equal(fs.existsSync(`${box.configPath}.bak.789`), true)
  assert.ok(result.result.rollbackInstructions.some((line) => line.startsWith("cp ")))
})

test("parser rejects unknown flags and missing values with exit 2", async (t) => {
  assert.equal(parseInitArgs(["--wat"]).ok, false)
  assert.equal(parseInitArgs(["--host"]).ok, false)
  const box = sandbox(t)
  assert.equal((await run(box, ["--mystery"])).exitCode, 2)
  assert.equal((await run(box, ["--host"])).exitCode, 2)
})

test("doctor checks only selected supported hosts and failures are not success", async (t) => {
  const box = sandbox(t)
  const called = []
  const result = await run(box, ["--host", "opencode,portable", "--yes"], {
    doctorFn: async ({ host }) => { called.push(host); return "FAILED synthetic" },
  })
  assert.deepEqual(called, ["opencode"])
  assert.equal(result.ok, false)
})

test("setup command retains its existing setup-only option contract", async () => {
  const { spawnSync } = await import("node:child_process")
  const entry = path.resolve("bin/skills-route.mjs")
  const result = spawnSync(process.execPath, [entry, "setup", "--unknown"], { encoding: "utf8" })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /unknown option "--unknown" for setup/)
})
