import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { parseFrontmatter } from "../bin/skills-route.mjs"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const EVAL_SCRIPT = path.join(ROOT, "eval", "run-eval.mjs")
const FIXTURES_DIR = path.join(ROOT, "eval", "fixtures", "skills")
const EM_DASH = String.fromCharCode(0x2014)

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function walkFiles(target, out = []) {
  const stat = fs.statSync(target)
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(target)) {
      if (name === "node_modules" || name === ".git") continue
      walkFiles(path.join(target, name), out)
    }
  } else if (stat.isFile()) {
    out.push(target)
  }
  return out
}

function closedPort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

test("eval prompt set is well formed", () => {
  const prompts = readJson(path.join(ROOT, "eval", "prompts.json"))
  assert.equal(prompts.length, 28)

  const ids = new Set(prompts.map((entry) => entry.id))
  assert.equal(ids.size, 28, "prompt ids must be unique")

  const langCounts = { id: 0, en: 0, mixed: 0, null: 0 }
  for (const entry of prompts) {
    assert.ok(Object.hasOwn(langCounts, entry.lang), `unexpected lang ${entry.lang}`)
    langCounts[entry.lang] += 1
    assert.equal(typeof entry.prompt, "string")
    assert.ok(entry.prompt.length > 0)
  }
  assert.deepEqual(langCounts, { id: 11, en: 9, mixed: 4, null: 4 })

  const fixtureIds = new Set(fs.readdirSync(FIXTURES_DIR))
  const expectedCounts = new Map()
  for (const entry of prompts) {
    if (entry.lang === "null") {
      assert.equal(entry.expected, null, `${entry.id} must expect null`)
      continue
    }
    assert.ok(fixtureIds.has(entry.expected), `${entry.id} expects unknown skill ${entry.expected}`)
    expectedCounts.set(entry.expected, (expectedCounts.get(entry.expected) ?? 0) + 1)
  }
  for (const skillId of fixtureIds) {
    assert.ok((expectedCounts.get(skillId) ?? 0) >= 2, `${skillId} needs at least 2 labeled prompts`)
  }
})

test("fixtures include an oversized skill", () => {
  const files = fs.readdirSync(FIXTURES_DIR).map((id) => path.join(FIXTURES_DIR, id, "SKILL.md"))
  const lengths = files.map((file) => parseFrontmatter(fs.readFileSync(file, "utf8")).body.length)
  const longest = Math.max(...lengths)
  assert.ok(longest > 9500, `expected a fixture body above 9500 chars, longest is ${longest}`)
})

test("run-eval reports lexical metrics", () => {
  const stdout = execFileSync(process.execPath, [EVAL_SCRIPT, "--json", "--mode", "lexical"], {
    cwd: ROOT,
    encoding: "utf8",
  })
  const report = JSON.parse(stdout)
  assert.ok(report.lexical.precision >= 0.75, `precision ${report.lexical.precision}`)
  assert.ok(report.lexical.recall >= 0.6, `recall ${report.lexical.recall}`)
  assert.ok(report.lexical.falsePositiveRate <= 0.25, `falsePositiveRate ${report.lexical.falsePositiveRate}`)
  assert.equal(typeof report.lexical.avgLatencyMs, "number")
  assert.ok(report.lexical.avgLatencyMs >= 0)
})

test("run-eval reports skipped ollama when no server is running", async () => {
  const port = await closedPort()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-eval-test-"))
  try {
    const configPath = path.join(tmp, "config.json")
    fs.writeFileSync(
      configPath,
      JSON.stringify({ embedding: { enabled: true, baseUrl: `http://127.0.0.1:${port}`, timeoutMs: 300 } }),
    )
    const env = { ...process.env, SKILLS_AUTO_CONFIG: configPath }

    const json = JSON.parse(
      execFileSync(process.execPath, [EVAL_SCRIPT, "--json"], { cwd: ROOT, encoding: "utf8", env }),
    )
    assert.equal(json.ollama.skipped, true)

    const human = execFileSync(process.execPath, [EVAL_SCRIPT], { cwd: ROOT, encoding: "utf8", env })
    assert.match(human, /ollama: skipped \(unavailable\)/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("unknown flag exits with code 2", () => {
  const result = spawnSync(process.execPath, [EVAL_SCRIPT, "--nope"], { cwd: ROOT, encoding: "utf8" })
  assert.equal(result.status, 2)
})

test("no em dashes in generated docs and source", () => {
  const targets = ["docs", "README.md", "lib", "bin", "adapters", "eval", "tests"]
  const offenders = []
  for (const target of targets) {
    const full = path.join(ROOT, target)
    if (!fs.existsSync(full)) continue
    for (const file of walkFiles(full)) {
      if (!/\.(md|mjs|js|json|txt)$/.test(file)) continue
      if (fs.readFileSync(file, "utf8").includes(EM_DASH)) offenders.push(path.relative(ROOT, file))
    }
  }
  assert.deepEqual(offenders, [], `em dashes found in ${offenders.join(", ")}`)
})

test("lib modules stay under 300 lines", () => {
  const libDir = path.join(ROOT, "lib")
  const modules = fs.readdirSync(libDir).filter((name) => name.endsWith(".mjs"))
  assert.ok(modules.length >= 7)
  for (const name of modules) {
    const lines = fs.readFileSync(path.join(libDir, name), "utf8").split(/\r?\n/).length
    assert.ok(lines < 300, `${name} has ${lines} lines`)
  }
  assert.ok(fs.readFileSync(path.join(libDir, "setup.mjs"), "utf8").split(/\r?\n/).length < 250)
})

test("ARCHITECTURE.md lists every lib module", () => {
  const content = fs.readFileSync(path.join(ROOT, "docs", "ARCHITECTURE.md"), "utf8")
  for (const name of [
    "config.mjs",
    "state.mjs",
    "discovery.mjs",
    "lexical.mjs",
    "injection.mjs",
    "embedding.mjs",
    "llm.mjs",
    "setup.mjs",
    "plugins.mjs",
    "usage.mjs",
    "session-start.mjs",
  ]) {
    assert.ok(content.includes(name), `ARCHITECTURE.md is missing ${name}`)
  }
})

test("switcher lib modules stay under their line budgets", () => {
  const budgets = { "plugins.mjs": 280, "usage.mjs": 220, "session-start.mjs": 180 }
  for (const [name, budget] of Object.entries(budgets)) {
    const lines = fs.readFileSync(path.join(ROOT, "lib", name), "utf8").split(/\r?\n/).length
    assert.ok(lines < budget, `${name} has ${lines} lines, budget is < ${budget}`)
  }
})

test("switcher modules never use shell true or sha1", () => {
  const banned = ["shell: true", "shell:true", 'createHash("sha1")']
  const offenders = []
  for (const dir of ["lib", "bin"]) {
    for (const file of walkFiles(path.join(ROOT, dir))) {
      if (!file.endsWith(".mjs")) continue
      const content = fs.readFileSync(file, "utf8")
      for (const needle of banned) {
        if (content.includes(needle)) offenders.push(`${path.relative(ROOT, file)}: ${needle}`)
      }
    }
  }
  assert.deepEqual(offenders, [], `banned patterns found: ${offenders.join(", ")}`)
})

test("antigravity hooks register SessionStart PreInvocation and Stop", () => {
  const hooks = readJson(path.join(ROOT, "adapters", "antigravity-native", "hooks.json"))
  const config = hooks["skills-auto"]
  assert.equal(config.enabled, true)
  for (const event of ["SessionStart", "PreInvocation", "Stop"]) {
    const entries = config[event]
    assert.ok(Array.isArray(entries) && entries.length >= 1, `missing hook ${event}`)
    const entry = entries.find(
      (item) => item.type === "command" && item.command === "node ./route.mjs",
    )
    assert.ok(entry, `${event} must call node ./route.mjs`)
    assert.equal(entry.timeout, 10)
  }
})

test("antigravity switch skills exist with valid frontmatter", () => {
  const skillsDir = path.join(ROOT, "adapters", "antigravity-native", "skills")
  const use = parseFrontmatter(fs.readFileSync(path.join(skillsDir, "switch-use", "SKILL.md"), "utf8"))
  const reset = parseFrontmatter(
    fs.readFileSync(path.join(skillsDir, "switch-reset", "SKILL.md"), "utf8"),
  )
  assert.equal(use.data.name, "switch-use")
  assert.equal(reset.data.name, "switch-reset")
  assert.ok(use.body.includes("agy plugin enable"), "switch-use must document agy plugin enable")
  assert.ok(use.body.includes("BypassSandbox"), "switch-use must mention BypassSandbox")
  assert.ok(reset.body.includes("agy plugin disable"), "switch-reset must document agy plugin disable")
  assert.ok(reset.body.includes("trackedOnDemand"), "switch-reset must mention trackedOnDemand")
  assert.ok(reset.body.includes("keep"), "switch-reset must mention keep")
})

test("README documents switcher keys and scan", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8")
  for (const needle of [
    "switcher.enabled",
    "autoDisable",
    "idleMinutes",
    "emitCatalog",
    "skills-route scan",
    "npm run scan",
  ]) {
    assert.ok(readme.includes(needle), `README.md is missing ${needle}`)
  }
})
