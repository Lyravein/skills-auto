import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_CONFIG, route } from "../bin/skills-route.mjs"
import {
  CACHE_VERSION,
  cacheFilePath,
  cacheFingerprint,
  loadDiscoveryCache,
  saveDiscoveryCache,
  scanSkillFiles,
} from "../lib/discovery-cache.mjs"
import { discoverSkills } from "../lib/discovery.mjs"
import { buildIndex, scoreSkills } from "../lib/lexical.mjs"
import { stats } from "../lib/trace-stats.mjs"
import { listTraceFiles } from "../lib/trace.mjs"

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-discovery-cache-"))
  const cwd = path.join(root, "project")
  const home = path.join(root, "home")
  const skills = path.join(root, "skills")
  const cacheDir = path.join(root, "cache")
  fs.mkdirSync(cwd, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  const config = {
    ...DEFAULT_CONFIG,
    extraSkillDirs: [skills],
    stateDir: path.join(root, "state"),
    cache: { enabled: true, dir: cacheDir },
    switcher: { ...DEFAULT_CONFIG.switcher },
    embedding: { ...DEFAULT_CONFIG.embedding, enabled: false },
    llm: { ...DEFAULT_CONFIG.llm, enabled: false },
  }
  const writeSkill = (id, { name = id, description = `Manage ${id} workflows and operations`, triggers = [], body = `Body for ${id}` } = {}) => {
    const file = path.join(skills, id, "SKILL.md")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}${triggers.length ? `\ntriggers:\n${triggers.map((trigger) => `  - ${trigger}`).join("\n")}` : ""}\n---\n\n${body}\n`)
    return file
  }
  return { root, cwd, home, skills, cacheDir, config, writeSkill }
}

function options(f, extra = {}) {
  return { cwd: f.cwd, home: f.home, includeGlobal: false, config: f.config, format: "text", ...extra }
}

function ids(result) {
  return result.skills.map((skill) => skill.id)
}

function cleanup(f) {
  fs.rmSync(f.root, { recursive: true, force: true })
}

test("cache miss has the uncached metadata and lexical index", (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  f.writeSkill("workflow", { description: "Manage robust release workflows", triggers: ["ship release"] })
  const o = options(f)
  const uncached = discoverSkills(o)
  const index = buildIndex(uncached)
  const lookup = loadDiscoveryCache(o)
  assert.equal(lookup.status, "miss")
  assert.deepEqual(lookup.files, scanSkillFiles(o))
  assert.equal(saveDiscoveryCache({ ...lookup, skills: uncached, index }) !== null, true)
  const hit = loadDiscoveryCache(o)
  assert.equal(hit.status, "hit")
  assert.deepEqual(hit.skills, uncached.map(({ body, ...meta }) => meta))
  const hitScores = scoreSkills("release workflow", hit.index).map(({ skill, score, matched }) => ({ id: skill.id, score, matched }))
  const directScores = scoreSkills("release workflow", index).map(({ skill, score, matched }) => ({ id: skill.id, score, matched }))
  assert.deepEqual(hitScores, directScores)
})

test("cache hit preserves candidates, ranking, confidence, and injection", async (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  f.writeSkill("release-workflow", { description: "Manage software release planning and version publishing workflows", triggers: ["ship release and publish version"], body: "Release checklist body" })
  f.writeSkill("design-workflow", { description: "Manage visual design workflows", triggers: ["design assets"], body: "Design checklist body" })
  const first = await route(options(f, { prompt: "help me manage software release version publishing workflows", sessionId: "miss-session", trace: false }))
  const second = await route(options(f, { prompt: "help me manage software release version publishing workflows", sessionId: "hit-session", trace: false }))
  assert.deepEqual(ids(first), ids(second))
  assert.deepEqual(
    first.scores.map(({ skill, score, matched }) => ({ id: skill.id, score, matched })),
    second.scores.map(({ skill, score, matched }) => ({ id: skill.id, score, matched })),
  )
  assert.equal(first.confidence, second.confidence)
  assert.equal(first.injection, second.injection)
  assert.equal(first.layer, "lexical")
  assert.ok(first.scores.length > 0)
  assert.equal(loadDiscoveryCache(options(f)).status, "hit")
})

test("cache JSON excludes skill bodies", (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  const secretBody = "BODY_SENTINEL_must_not_be_persisted"
  f.writeSkill("private-skill", { description: "Manage private project workflows", body: secretBody })
  const o = options(f)
  const lookup = loadDiscoveryCache(o)
  const skills = discoverSkills(o)
  const index = buildIndex(skills)
  const file = saveDiscoveryCache({ ...lookup, skills, index })
  const json = fs.readFileSync(file, "utf8")
  assert.equal(json.includes(secretBody), false)
  assert.equal(json.includes('"body"'), false)
})

test("added skills appear and removed skills stop routing", async (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  const firstFile = f.writeSkill("first-skill", { description: "Handle zephyr quartz dispatch tasks", triggers: ["zephyr quartz dispatch sequence"] })
  const first = await route(options(f, { prompt: "please handle zephyr quartz dispatch sequence now", sessionId: "first", trace: false }))
  assert.deepEqual(ids(first), ["first-skill"])
  f.writeSkill("second-skill", { description: "Handle nebula cobalt rendering tasks", triggers: ["nebula cobalt rendering sequence"] })
  const added = await route(options(f, { prompt: "please handle nebula cobalt rendering sequence now", sessionId: "added", trace: false }))
  assert.deepEqual(ids(added), ["second-skill"])
  fs.rmSync(firstFile)
  const removed = await route(options(f, { prompt: "please handle zephyr quartz dispatch sequence now", sessionId: "removed", trace: false }))
  assert.equal(ids(removed).includes("first-skill"), false)
})

test("description and trigger edits reroute, and a hit reads the current body", async (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  const file = f.writeSkill("mutable-skill", { description: "Manage alpha project tasks", triggers: ["alpha task with rare wording"] , body: "ORIGINAL body content" })
  assert.deepEqual(ids(await route(options(f, { prompt: "please do alpha task with rare wording now", sessionId: "alpha", trace: false }))), ["mutable-skill"])
  f.writeSkill("mutable-skill", { description: "Manage beta project tasks", triggers: ["beta task with rare wording"], body: "ORIGINAL body content" })
  assert.deepEqual(ids(await route(options(f, { prompt: "please do beta task with rare wording now", sessionId: "beta", trace: false }))), ["mutable-skill"])

  // Prime the cache with the current file signature and old body-free metadata.
  const oldLengthBody = "ORIGINAL body content"
  const newLengthBody = "UPDATED! body content"
  assert.equal(newLengthBody.length, oldLengthBody.length)
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(oldLengthBody, newLengthBody))
  const held = loadDiscoveryCache(options(f))
  const metadata = discoverSkills(options(f))
  const oldIndex = buildIndex(metadata)
  saveDiscoveryCache({ ...held, files: scanSkillFiles(options(f)), skills: metadata, index: oldIndex })
  const freshBody = await route(options(f, { prompt: "please do beta task with rare wording now", sessionId: "body-update", trace: false }))
  assert.equal(freshBody.injection.includes(newLengthBody), true)
})

test("same-size edits change nanosecond file signatures", (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  const file = f.writeSkill("same-size", { description: "Manage same size tasks", body: "AAAA" })
  const oldTime = new Date("2020-01-01T00:00:00.000Z")
  fs.utimesSync(file, oldTime, oldTime)
  const o = options(f)
  const select = (files) => files.find((entry) => entry.filePath === file)
  const before = select(scanSkillFiles(o))
  const initialSkills = discoverSkills(o)
  const initialLookup = loadDiscoveryCache(o)
  saveDiscoveryCache({ ...initialLookup, skills: initialSkills, index: buildIndex(initialSkills) })
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("AAAA", "BBBB"))
  const newTime = new Date("2021-01-01T00:00:00.000Z")
  fs.utimesSync(file, newTime, newTime)
  const after = select(scanSkillFiles(o))
  assert.equal(before.size, after.size)
  assert.ok(before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs)
  assert.equal(loadDiscoveryCache(o).status, "rebuild")
})

test("plugin enabled state changes plugin skill discovery", (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  const pluginRoot = path.join(f.home, ".gemini", "config", "plugins", "demo")
  const pluginSkills = path.join(pluginRoot, "skills", "plugin-work")
  fs.mkdirSync(pluginSkills, { recursive: true })
  fs.writeFileSync(path.join(pluginSkills, "SKILL.md"), "---\nname: plugin-work\ndescription: Manage plugin work tasks\n---\n\nPlugin body\n")
  const configFile = path.join(f.home, ".gemini", "config", "config.json")
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.writeFileSync(configFile, JSON.stringify({ plugins: { demo: { enabled: false } } }))
  f.config.switcher = { ...f.config.switcher, enabled: false }
  const pluginOptions = options(f, { includeGlobal: true })
  assert.deepEqual(discoverSkills(pluginOptions).map((skill) => skill.id), [])
  let lookup = loadDiscoveryCache(pluginOptions)
  const found = discoverSkills(pluginOptions)
  saveDiscoveryCache({ ...lookup, skills: found, index: buildIndex(found) })
  fs.writeFileSync(configFile, JSON.stringify({ plugins: { demo: { enabled: true } } }))
  assert.deepEqual(discoverSkills(pluginOptions).map((skill) => skill.id), ["plugin-work"])
  lookup = loadDiscoveryCache(pluginOptions)
  assert.equal(lookup.status, "miss")
  assert.notEqual(lookup.fingerprint, cacheFingerprint({ ...pluginOptions, plugins: [{ name: "demo", enabled: false, mode: "direct-read" }] }))
})

test("cwd, host, and discovery settings have separate fingerprints", (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  f.writeSkill("scope-skill", { description: "Manage scoped project workflows" })
  const base = options(f)
  const fingerprint = cacheFingerprint(base)
  const otherCwd = { ...base, cwd: path.join(f.root, "other") }
  const otherHost = { ...base, host: "opencode" }
  const otherConfig = { ...base, config: { ...f.config, disabledSkills: [...f.config.disabledSkills, "scope-skill"] } }
  for (const variant of [otherCwd, otherHost, otherConfig]) {
    assert.notEqual(cacheFingerprint(variant), fingerprint)
    assert.notEqual(loadDiscoveryCache(variant).status, "hit")
  }
})

test("symlink target changes rebuild file signatures", (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  const one = path.join(f.root, "target-one")
  const two = path.join(f.root, "target-two")
  for (const [dir, description] of [[one, "Manage target one tasks"], [two, "Manage target two tasks"]]) {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: linked\ndescription: ${description}\n---\n\nLinked body\n`)
  }
  const link = path.join(f.skills, "linked")
  fs.mkdirSync(f.skills, { recursive: true })
  fs.symlinkSync(one, link, "dir")
  const o = options(f)
  let lookup = loadDiscoveryCache(o)
  const skills = discoverSkills(o)
  saveDiscoveryCache({ ...lookup, skills, index: buildIndex(skills) })
  fs.rmSync(link)
  fs.symlinkSync(two, link, "dir")
  lookup = loadDiscoveryCache(o)
  assert.equal(lookup.status, "rebuild")
  const linkedFiles = (files) => files.find((entry) => entry.filePath.includes(`${path.sep}linked${path.sep}`))
  assert.equal(lookup.status, "rebuild")
  assert.notEqual(linkedFiles(scanSkillFiles(o)).realPath, fs.realpathSync(path.join(one, "SKILL.md")))
})

test("corrupt, wrong-version, and mismatched-fingerprint cache files rebuild", (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  f.writeSkill("recover", { description: "Manage recovery tasks" })
  const o = options(f)
  let lookup = loadDiscoveryCache(o)
  const skills = discoverSkills(o)
  const index = buildIndex(skills)
  saveDiscoveryCache({ ...lookup, skills, index })
  const file = cacheFilePath(f.cacheDir, lookup.fingerprint)
  for (const contents of ["{bad", JSON.stringify({ version: CACHE_VERSION + 1 }), JSON.stringify({ version: CACHE_VERSION, fingerprint: "wrong" })]) {
    fs.writeFileSync(file, contents)
    lookup = loadDiscoveryCache(o)
    assert.equal(lookup.status, "invalid")
    saveDiscoveryCache({ ...lookup, skills: discoverSkills(o), index: buildIndex(discoverSkills(o)) })
    assert.equal(loadDiscoveryCache(o).status, "hit")
  }
})

test("cache write failure does not fail routing", async (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  f.writeSkill("write-failure", { description: "Manage cache failure workflows", triggers: ["cache failure in unique scenario"] })
  const notDirectory = path.join(f.root, "not-a-directory")
  fs.writeFileSync(notDirectory, "file")
  const result = await route(options(f, { config: { ...f.config, cache: { enabled: true, dir: path.join(notDirectory, "cache") } }, prompt: "please route cache failure in unique scenario now", sessionId: "write-failure", trace: false }))
  assert.deepEqual(ids(result), ["write-failure"])
})

test("concurrent cache saves leave valid JSON", (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  f.writeSkill("concurrent", { description: "Manage concurrent cache operations" })
  const o = options(f)
  const lookup = loadDiscoveryCache(o)
  const skills = discoverSkills(o)
  const index = buildIndex(skills)
  const saves = Array.from({ length: 16 }, () => saveDiscoveryCache({ ...lookup, skills, index }))
  assert.ok(saves.every(Boolean))
  assert.doesNotThrow(() => JSON.parse(fs.readFileSync(cacheFilePath(f.cacheDir, lookup.fingerprint), "utf8")))
  assert.equal(loadDiscoveryCache(o).status, "hit")
})

test("config and environment can disable cache and force fresh discovery", async (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  f.writeSkill("fresh-scan", { description: "Manage fresh scan workflows", triggers: ["fresh scan with unique request"] })
  const enabled = options(f)
  let lookup = loadDiscoveryCache(enabled)
  saveDiscoveryCache({ ...lookup, skills: discoverSkills(enabled), index: buildIndex(discoverSkills(enabled)) })
  const disabledByConfig = await route(options(f, { config: { ...f.config, cache: { ...f.config.cache, enabled: false } }, prompt: "please do fresh scan with unique request now", sessionId: "config-off", trace: false }))
  assert.deepEqual(ids(disabledByConfig), ["fresh-scan"])
  const previous = process.env.SKILLS_AUTO_DISCOVERY_CACHE
  try {
    process.env.SKILLS_AUTO_DISCOVERY_CACHE = "0"
    const disabledByEnv = await route(options(f, { prompt: "please do fresh scan with unique request now", sessionId: "env-off", trace: false }))
    assert.deepEqual(ids(disabledByEnv), ["fresh-scan"])
  } finally {
    if (previous === undefined) delete process.env.SKILLS_AUTO_DISCOVERY_CACHE
    else process.env.SKILLS_AUTO_DISCOVERY_CACHE = previous
  }
})

test("trace cache status is bounded and legacy trace records remain readable", async (t) => {
  const f = fixture()
  t.after(() => cleanup(f))
  f.writeSkill("trace-skill", { description: "Manage trace cache workflows", triggers: ["trace workflow in unique case"] })
  const traceRoot = path.join(f.root, "state")
  const cfg = { ...f.config, stateDir: traceRoot }
  await route(options(f, { config: cfg, prompt: "please do trace workflow in unique case now", sessionId: "trace-hit", trace: true }))
  await route(options(f, { config: cfg, prompt: "please do trace workflow in unique case now", sessionId: "trace-miss", trace: true }))
  const traceDir = path.join(traceRoot, "trace")
  const traceFiles = listTraceFiles(traceDir)
  const records = traceFiles.map((name) => JSON.parse(fs.readFileSync(path.join(traceDir, name), "utf8")))
  assert.ok(records.some((record) => record.cache === "miss"))
  const hit = records.find((record) => record.cache === "hit")
  assert.ok(hit)
  assert.equal(JSON.stringify(hit).includes(f.cacheDir), false)
  assert.ok(stats({ stateDir: traceRoot }).includes("hit: 1"))

  const legacy = records[0]
  delete legacy.cache
  fs.writeFileSync(path.join(traceDir, traceFiles[0]), JSON.stringify(legacy))
  assert.ok(stats({ stateDir: traceRoot }).includes("readable=2"))
})
