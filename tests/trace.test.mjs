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
  assert.match(status(), /reason=ambiguous[\s\S]*llm=unavailable/)
})

test("Antigravity remembers lexical ambiguity before discovery until task change or reset", async (t) => {
  const { stateDir } = setup(t)
  const prompt = "banner commit documentation refactor"
  const invoke = (text, reset = false) => route({
    host: "antigravity", stateDir, cwd: stateDir, includeGlobal: false, prompt: text, reset,
    extraSkillDirs: [path.resolve("eval/fixtures/skills")],
    config: { ...DEFAULT_CONFIG, margin: 100, threshold: 0.01, minLexicalMatches: 1,
      embedding: { ...DEFAULT_CONFIG.embedding, enabled: true, baseUrl: "http://127.0.0.1:1", cacheDir: stateDir } },
  })
  assert.equal((await invoke(prompt)).injection, "")
  assert.equal((await invoke(prompt)).injection, "")
  await invoke(prompt, true)
  await invoke(prompt)
  await invoke(`${prompt} again`)
  assert.equal((await invoke("/caveman")).skill?.id, "caveman")
  const dir = path.join(stateDir, "trace")
  const records = fs.readdirSync(dir).sort().map(file => JSON.parse(fs.readFileSync(path.join(dir, file))))
  assert.deepEqual(records.map(r => r.reason), ["ambiguous", "repeated-prompt", "reset", "ambiguous", "ambiguous", null])
  assert.deepEqual(records[0].resolvers.map(r => r.kind), ["embedding", "llm"])
  assert.equal(records[1].skillCount, null)
  assert.deepEqual(records[1].resolvers, [])
})

test("incomplete lexical resolver configuration is unavailable without a request", async (t) => {
  const { run, status, stateDir } = setup(t)
  const request = t.mock.method(globalThis, "fetch", async () => { throw new Error("private-error") })
  for (const settings of [
    { model: "mock" }, { baseUrl: "http://localhost" },
    { baseUrl: "https://private.invalid", model: "mock", apiKeyEnv: "MISSING_TEST_RESOLVER_KEY" },
  ]) {
    const result = await run("banner commit documentation refactor", {
      margin: 100, threshold: 0.01, minLexicalMatches: 1, llm: { enabled: true, ...settings },
    })
    assert.equal(result.injection, "")
    assert.match(status(), /reason=ambiguous[\s\S]*llm=unavailable/)
  }
  assert.equal(request.mock.callCount(), 0)
  await run("banner commit documentation refactor", {
    margin: 100, threshold: 0.01, minLexicalMatches: 1,
    llm: { enabled: true, baseUrl: "http://localhost", model: "mock" },
  })
  assert.match(status(), /reason=resolver-failed[\s\S]*llm=failed/)
  const dir = path.join(stateDir, "trace")
  for (const file of fs.readdirSync(dir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, file), "utf8"), /https?:|MISSING_TEST|private-|banner commit|apiKey|authorization/i)
  }
})

test("Antigravity retries an unreachable LLM and remembers explicit abstention", async (t) => {
  const { stateDir, status } = setup(t)
  const invoke = () => route({
    host: "antigravity", stateDir, cwd: stateDir, includeGlobal: false,
    extraSkillDirs: [path.resolve("eval/fixtures/skills")],
    prompt: "banner commit documentation refactor",
    config: { ...DEFAULT_CONFIG, margin: 100, threshold: 0.01, minLexicalMatches: 1,
      llm: { enabled: true, model: "mock", baseUrl: "http://127.0.0.1:1" } },
  })
  for (let i = 0; i < 2; i++) {
    await invoke()
    assert.match(status(), /reason=resolver-failed[\s\S]*llm=failed/)
  }
  t.mock.method(globalThis, "fetch", async () => Response.json({ choices: [{ message: { content: '{"skill":null}' } }] }))
  await invoke()
  assert.match(status(), /reason=ambiguous[\s\S]*llm=abstain/)
  await invoke()
  assert.match(status(), /reason=repeated-prompt/)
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
test("native Antigravity skips repeated misses before discovery and routes a changed task", (t) => {
  const { stateDir } = setup(t)
  const config = path.join(stateDir, "config.json")
  fs.writeFileSync(config, JSON.stringify({ extraSkillDirs: [path.resolve("eval/fixtures/skills")] }))
  const invoke = (lastUserInput) => JSON.parse(execFileSync(process.execPath, ["adapters/antigravity-native/route.mjs"], {
    env: { HOME: stateDir, SKILLS_AUTO_CONFIG: config, SKILLS_AUTO_STATE_DIR: stateDir },
    input: JSON.stringify({ hookEventName: "PreInvocation", conversationId: "test", lastUserInput, cwd: stateDir }),
  }))
  assert.deepEqual(invoke("zzzz xyzzzz"), {})
  assert.deepEqual(invoke("zzzz xyzzzz"), {})
  const dir = path.join(stateDir, "trace")
  const records = fs.readdirSync(dir).map(file => JSON.parse(fs.readFileSync(path.join(dir, file))))
  const repeated = records.find(r => r.reason === "repeated-prompt")
  assert.ok(repeated)
  assert.equal(repeated.skillCount, null)
  assert.deepEqual(repeated.resolvers, [])
  assert.ok(invoke("/caveman").injectSteps)
  assert.deepEqual(invoke("/caveman"), {})
  assert.deepEqual(invoke("zzzz xyzzzz"), {})
  assert.equal(fs.readdirSync(dir).filter(file => JSON.parse(fs.readFileSync(path.join(dir, file))).skillCount === 6).length, 3)
})

test("Antigravity retries after an unavailable resolver", async (t) => {
  const { stateDir } = setup(t)
  const options = { stateDir, cwd: stateDir, host: "antigravity", prompt: "zzzz xyzzzz", includeGlobal: false,
    extraSkillDirs: [path.resolve("eval/fixtures/skills")] }
  const failure = await route({ ...options, config: { embedding: { enabled: true, baseUrl: "http://127.0.0.1:1", fallbackToLexical: false } } })
  assert.equal(failure.layer, "embedding")
  assert.equal((await route({ ...options, config: DEFAULT_CONFIG })).layer, "lexical")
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
