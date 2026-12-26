import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { execFileSync } from "node:child_process"
import { DEFAULT_CONFIG, route } from "../bin/skills-route.mjs"
import { decision } from "../lib/trace.mjs"

function setup(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-test-"))
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
  const run = (prompt, config = {}) =>
    route({
      prompt,
      stateDir,
      sessionId: "private-session",
      cwd: stateDir,
      includeGlobal: false,
      extraSkillDirs: [path.resolve("eval/fixtures/skills")],
      config: { ...DEFAULT_CONFIG, ...config },
    })
  const status = () =>
    execFileSync(process.execPath, ["bin/skills-route.mjs", "status", "--last", "--state-dir", stateDir], {
      encoding: "utf8",
    })
  return { run, status, stateDir }
}
test("status distinguishes exact emission, repeated prompt and winner dedupe", async (t) => {
  const { run, status, stateDir } = setup(t)
  await run("/caveman private-text")
  assert.match(status(), /layer=exact confidence=high/)
  const dir = path.join(stateDir, "trace")
  const raw = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8")
  assert.doesNotMatch(raw, /private-text|private-session/)
  assert.equal(JSON.parse(raw).skillCount, 6)
  await run("/caveman private-text")
  assert.match(status(), /reason=repeated-prompt/)
  await run("/caveman different")
  assert.match(status(), /reason=dedupe/)
  assert.match(status(), /sessionSkills=caveman/)
})
test("status distinguishes no match and unavailable lexical tie-breaker", async (t) => {
  const { run, status } = setup(t)
  await run("zzzz xyzzzz")
  assert.match(status(), /reason=below-threshold/)
  await run("banner commit documentation refactor", { margin: 100, threshold: 0.01, minLexicalMatches: 1 })
  assert.match(status(), /reason=resolver-failed/)
})

test("telemetry passes through malformed embedding rankings", async () => {
  const value = { ok: true, ranked: {} }
  assert.equal(await decision({}).resolve("embedding", () => value), value)
})

test("status reads legacy decisions alongside microsecond decisions", async (t) => {
  const { run, stateDir, status } = setup(t)
  await run("/caveman")
  const dir = path.join(stateDir, "trace")
  const [name] = fs.readdirSync(dir)
  const ms = Number(name.slice(9, 22))
  const legacy = JSON.parse(fs.readFileSync(path.join(dir, name)))
  legacy.selected = ["legacy"]
  const file = timestamp => path.join(dir, `decision-${timestamp}-00000000-0000-4000-8000-000000000000.json`)
  fs.writeFileSync(file(ms), JSON.stringify(legacy))
  assert.match(status(), /selected=caveman/)
  fs.renameSync(file(ms), file(ms + 1))
  assert.match(status(), /selected=legacy/)
})

test("rapid decisions retain the latest 100 in order within a millisecond", (t) => {
  const { stateDir, status } = setup(t)
  const dir = path.join(stateDir, "trace")
  const epoch = 1800000000000
  t.mock.method(Date, "now", () => epoch)
  let tick = 0
  t.mock.method(performance, "now", () => epoch - performance.timeOrigin + tick++ / 1000)
  for (let i = 0; i < 104; i++) {
    const trace = decision({ prompt: "test" })
    trace.record.stateFile = path.join(stateDir, "0123456789abcdef.json")
    trace.finish({ layer: "exact", skills: [{ id: `pick${i}` }], injection: "" })
  }
  assert.match(status(), /selected=pick103/)
  assert.ok(fs.readdirSync(dir).every(name => name.startsWith(`decision-${epoch}`)))
  const kept = fs.readdirSync(dir).map(file => JSON.parse(fs.readFileSync(path.join(dir, file))).selected[0])
  assert.deepEqual(new Set(kept), new Set(Array.from({ length: 100 }, (_, i) => `pick${i + 4}`)))
})
test("blocked trace directory preserves injection", async (t) => {
  const { run, stateDir } = setup(t)
  fs.writeFileSync(path.join(stateDir, "trace"), "blocked")
  assert.equal((await run("/caveman")).confidence, "high")
})

test("retention preserves unrelated files and latest decisions", async (t) => {
  const { run, stateDir } = setup(t)
  const dir = path.join(stateDir, "trace")
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, "other.json"), "{}")
  for (let i = 0; i < 104; i++) await run("hello")
  assert.equal(fs.readdirSync(dir).length, 101)
  assert.ok(fs.existsSync(path.join(dir, "other.json")))
})
