import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { pathToFileURL } from "node:url"
import { llmRoute } from "../lib/llm.mjs"

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-local-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  fs.mkdirSync(path.join(home, ".opencode"))
  const config = path.join(home, "config.json")
  const run = () => execFileSync(process.execPath, [path.resolve("bin/skills-route.mjs"), "doctor", "--host", "opencode"], {
    cwd: home, encoding: "utf8", env: { HOME: home, SKILLS_AUTO_CONFIG: config, SKILLS_AUTO_STATE_DIR: home },
  })
  return { home, config, run, local: path.join(home, ".opencode/opencode.json") }
}

test("doctor recognizes this checkout by absolute path and file URL only for the matching root", (t) => {
  const { home, local, run } = fixture(t)
  for (const entry of [path.resolve("."), pathToFileURL(path.resolve(".")).href]) {
    fs.writeFileSync(local, JSON.stringify({ plugins: [entry] }))
    assert.match(run(), /CONFIGURED opencode package/)
  }
  fs.writeFileSync(local, JSON.stringify({ plugins: [path.join(home, "skills-auto")] }))
  assert.match(run(), /MISSING opencode/)
})

test("local JSONC cannot mask a valid global OpenCode symlink", (t) => {
  const { home, local, run } = fixture(t)
  fs.writeFileSync(local, '{ // project settings\n "plugins": [] }')
  assert.match(run(), /FAILED opencode/)
  const plugins = path.join(home, ".config/opencode/plugins")
  fs.mkdirSync(plugins, { recursive: true })
  fs.symlinkSync(path.resolve("adapters/opencode/skills-auto.js"), path.join(plugins, "skills-auto.js"))
  assert.match(run(), /CONFIGURED opencode symlink/)
})

test("doctor and LLM agree on endpoints that work without a key", async (t) => {
  const { config, run } = fixture(t)
  for (const host of ["localhost", "127.0.0.1", "[::1]", "localhost.example.org"]) {
    const local = host !== "localhost.example.org"
    const llm = { enabled: true, model: "mock", baseUrl: `http://${host}:8080` }
    fs.writeFileSync(config, JSON.stringify({ llm }))
    assert.match(run(), local ? /CONFIGURED LLM/ : /FAILED LLM/)
    const fetchImpl = async () => Response.json({ choices: [{ message: { content: '{"skill":null}' } }] })
    assert.equal(await llmRoute({ llm, env: {}, fetchImpl }), local ? null : "unavailable", host)
  }
})

test("doctor checks isolated routing, distinguishes missing plugin and redacts malformed config", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const config = path.join(home, "config.json")
  fs.writeFileSync(config, '{"secret":"fake-private-value"')
  const result = execFileSync(process.execPath, ["bin/skills-route.mjs", "doctor", "--host", "opencode"], {
    encoding: "utf8",
    env: { HOME: home, PATH: process.env.PATH, SKILLS_AUTO_CONFIG: config, SKILLS_AUTO_STATE_DIR: home },
  })
  assert.match(result, /FAILED config/)
  assert.match(result, /MISSING opencode/)
  assert.match(result, /PROVEN synthetic exact/)
  assert.match(result, /PROVEN synthetic natural/)
  assert.doesNotMatch(result, /fake-private-value|\/caveman|antigravity/)
  assert.equal(fs.existsSync(path.join(home, "trace")), false)
})

test("package declarations are configured, never live proof", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-package-"))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = path.join(home, ".config/opencode")
  fs.mkdirSync(dir, { recursive: true })
  for (const key of ["plugin", "plugins"]) {
    fs.writeFileSync(path.join(dir, "opencode.json"), JSON.stringify({ [key]: ["skills-auto@0.1.0"] }))
    const result = execFileSync(process.execPath, ["bin/skills-route.mjs", "doctor", "--host", "opencode"], {
      encoding: "utf8",
      env: { HOME: home, PATH: process.env.PATH, SKILLS_AUTO_CONFIG: path.join(home, "missing") },
    })
    assert.match(result, /CONFIGURED opencode package/)
  }
})
