import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_CONFIG, loadConfig } from "../lib/config.mjs"
import { parseSkillFile, parseFrontmatter } from "../lib/discovery.mjs"
import { extractSummary } from "../lib/summary.mjs"
import { buildInjection, buildInjectionPlan } from "../lib/injection.mjs"
import { stats } from "../lib/trace-stats.mjs"
import { route } from "../bin/skills-route.mjs"

const BODY_MARKER = "BODY_MARKER_UNIQUE"
const LONG_BODY = `${"Detailed instruction line. ".repeat(220)}`

function tempDir(prefix = "skills-auto-summary-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeSkill(root, id, frontmatter, body) {
  const dir = path.join(root, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`)
  return path.join(dir, "SKILL.md")
}

function skill(overrides = {}) {
  return {
    id: "long-skill",
    name: "long-skill",
    description: "Alpha beta gamma delta description",
    filePath: "/x/long-skill/SKILL.md",
    body: LONG_BODY,
    ...overrides,
  }
}

function summaryOption(overrides = {}) {
  return { enabled: true, minBodyChars: 4000, maxChars: 1200, ...overrides }
}

test("summary injection is disabled by default and keeps full body behavior", async (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeSkill(root, "long-skill", "name: long-skill\ndescription: Alpha beta gamma delta description", LONG_BODY)
  const config = loadConfig({
    extraSkillDirs: [root],
    stateDir: path.join(root, "state"),
    threshold: 0.2,
    margin: 5,
    llm: { enabled: false },
    embedding: { enabled: false },
  })
  const result = await route({
    prompt: "alpha beta gamma",
    cwd: root,
    sessionId: "summary-off",
    format: "json",
    config,
    includeGlobal: false,
  })
  assert.equal(result.skill?.id, "long-skill")
  assert.equal(result.confidence, "high")
  assert.ok(result.injection.includes("<auto_selected_skill "))
  assert.ok(!result.injection.includes("<auto_selected_skill_summary"))
  assert.equal(result.injectionMode, "full")
  assert.equal(result.summarySource, null)
})

test("long high-confidence lexical match uses summary block when enabled", async (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = writeSkill(
    root,
    "long-skill",
    "name: long-skill\ndescription: Alpha beta gamma delta description",
    LONG_BODY,
  )
  const config = loadConfig({
    extraSkillDirs: [root],
    stateDir: path.join(root, "state"),
    threshold: 0.2,
    margin: 5,
    llm: { enabled: false },
    embedding: { enabled: false },
    injection: { summary: summaryOption() },
  })
  const result = await route({
    prompt: "alpha beta gamma",
    cwd: root,
    sessionId: "summary-on",
    format: "json",
    config,
    includeGlobal: false,
  })
  assert.equal(result.layer, "lexical")
  assert.ok(result.injection.startsWith(`<auto_selected_skill_summary name="long-skill" id="long-skill" path="${file}"`))
  assert.ok(result.injection.includes('confidence="high"'))
  assert.ok(result.injection.includes('source="extracted"'))
  assert.ok(result.injection.includes("summary, NOT the complete skill"))
  assert.ok(result.injection.includes("before any mandatory, risky, destructive, external, or detail-sensitive steps"))
  assert.ok(result.injection.includes("whenever this summary does not cover the task"))
  assert.equal(result.injection.includes("before applying it"), false)
  assert.ok(result.injection.includes(file))
  assert.ok(!result.injection.includes(BODY_MARKER))
  assert.ok(result.injection.endsWith("</auto_selected_skill_summary>"))
  assert.equal(result.injectionMode, "summary")
  assert.equal(result.summarySource, "extracted")
})

test("short bodies stay on the full tier even when summary is enabled", () => {
  const plan = buildInjectionPlan([skill({ body: "Short body only." })], {
    confidence: "high",
    summary: summaryOption(),
  })
  assert.equal(plan.mode, "full")
  assert.equal(plan.summarySource, null)
  assert.ok(plan.text.includes("Short body only."))
})

test("exact matches always use the full body", async (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  writeSkill(root, "long-skill", "name: long-skill\ndescription: Alpha beta gamma delta description", LONG_BODY)
  const config = loadConfig({
    extraSkillDirs: [root],
    stateDir: path.join(root, "state"),
    llm: { enabled: false },
    embedding: { enabled: false },
    injection: { summary: summaryOption() },
  })
  const result = await route({
    prompt: "/long-skill please",
    cwd: root,
    sessionId: "summary-exact",
    format: "json",
    config,
    includeGlobal: false,
  })
  assert.equal(result.layer, "exact")
  assert.ok(result.injection.includes("<auto_selected_skill "))
  assert.ok(result.injection.includes("Detailed instruction line."))
  assert.equal(result.injectionMode, "full")
})

test("medium confidence keeps the two-line hint and never uses summary", () => {
  const plan = buildInjectionPlan([skill()], { confidence: "medium", summary: summaryOption() })
  assert.equal(plan.mode, "hint")
  assert.equal(plan.summarySource, null)
  assert.equal(plan.text.split("\n").length, 2)
  assert.ok(plan.text.includes("<suggested_skill"))
})

test("disabled enable-subagent switch output is unchanged by summary option", () => {
  const target = skill({
    plugin: { name: "alpha", enabled: false, mode: "enable-subagent" },
    body: BODY_MARKER,
  })
  const high = buildInjectionPlan([target], { confidence: "high", summary: summaryOption() })
  assert.equal(high.mode, "switch")
  assert.ok(high.text.includes("<auto_switch_plugin"))
  assert.equal(high.text.includes(BODY_MARKER), false)
  const medium = buildInjectionPlan([target], { confidence: "medium", summary: summaryOption() })
  assert.equal(medium.mode, "hint")
  assert.ok(medium.text.includes("do not enable the plugin"))
})

test("frontmatter summary is preferred over description and body", () => {
  const dir = tempDir()
  try {
    const file = writeSkill(
      dir,
      "front-skill",
      "name: front-skill\ndescription: Description fallback.\nsummary:   Frontmatter summary text.  ",
      "First body paragraph.",
    )
    const parsed = parseSkillFile(file, "front-skill")
    assert.equal(parsed.summary, "Frontmatter summary text.")
    const result = extractSummary(parsed, { maxChars: 1200 })
    assert.equal(result.source, "frontmatter")
    assert.equal(result.text, "Frontmatter summary text.")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("blank or non-string frontmatter summary falls back to extracted description", () => {
  const dir = tempDir()
  try {
    const blank = writeSkill(dir, "blank", "name: blank\ndescription: Desc here.\nsummary: \"   \"", "Body.")
    assert.equal(parseSkillFile(blank, "blank").summary, "")
    const result = extractSummary(parseSkillFile(blank, "blank"))
    assert.equal(result.source, "extracted")
    assert.equal(result.text, "Desc here.")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("extraction skips headings and fenced code before using first paragraph, then headings", () => {
  const withParagraph = skill({
    summary: "",
    description: "",
    body: "# Title\n\n```js\nconst ignored = 1\n```\n\nFirst real paragraph here.\n\nSecond paragraph.",
  })
  const first = extractSummary(withParagraph)
  assert.equal(first.source, "extracted")
  assert.equal(first.text, "First real paragraph here.")

  const headingsOnly = skill({
    summary: "",
    description: "",
    body: "# Main Title\n\n## Step One\n\n```sh\ncommand\n```\n\n### Deep\n",
  })
  const second = extractSummary(headingsOnly)
  assert.equal(second.source, "extracted")
  assert.ok(second.text.includes("Main Title"))
  assert.ok(second.text.includes("Step One"))
  assert.equal(second.text.includes("Deep"), false)

  const empty = extractSummary(skill({ summary: "", description: "", body: "```\nonly code\n```" }))
  assert.deepEqual(empty, { text: "", source: "none" })
})

test("maxChars caps summary text with a sentence or word boundary and ellipsis", () => {
  const skillValue = skill({
    summary: "First sentence is here. Second sentence is much longer than the first one and keeps going and going.",
    description: "",
    body: "",
  })
  for (const maxChars of [10, 40, 60, 1200]) {
    const result = extractSummary(skillValue, { maxChars })
    assert.ok(result.text.length <= maxChars, `${maxChars}: ${result.text.length}`)
    if (result.text.length < "First sentence is here. Second sentence is much longer than the first one and keeps going and going.".length) {
      assert.ok(result.text.endsWith("..."), result.text)
    }
  }
  const sentence = extractSummary(skillValue, { maxChars: 40 })
  assert.equal(sentence.text, "First sentence is here...")
  const word = extractSummary(skill({ summary: "abcdefghij klmnopqrst uvwxyz" }), { maxChars: 25 })
  assert.ok(word.text.length <= 25)
  assert.ok(word.text.endsWith("..."))

  const invalid = extractSummary(skill({ summary: "Some summary." }), { maxChars: Number.NaN })
  assert.equal(invalid.text, "Some summary.")
})

test("summary block stays within summary.maxChars and outer maxChars and escapes XML", () => {
  const longSummary = "A & B <tag> \"quoted\" summary sentence. ".repeat(200)
  const plan = buildInjectionPlan([skill({ summary: longSummary })], {
    confidence: "high",
    summary: summaryOption({ maxChars: 200 }),
  })
  assert.equal(plan.mode, "summary")
  assert.ok(plan.text.length <= 900, `block length ${plan.text.length}`)
  assert.ok(plan.text.includes("A &amp; B &lt;tag&gt;"))
  assert.equal(plan.text.includes("A & B"), false)
  assert.equal(plan.text.includes("<tag>"), false)
  assert.ok(plan.text.endsWith("</auto_selected_skill_summary>"))

  const tiny = buildInjectionPlan([skill({ summary: longSummary })], {
    confidence: "high",
    maxChars: 150,
    summary: summaryOption(),
  })
  assert.equal(tiny.mode, "none")
  assert.equal(tiny.text, "")
})

test("summary block shrinks when XML escaping expands past the budget", () => {
  const escapedHeavy = "&".repeat(60)
  const summaryOpts = summaryOption({ maxChars: 60 })
  const rawPlan = buildInjectionPlan([skill({ summary: escapedHeavy })], {
    confidence: "high",
    summary: summaryOpts,
  })
  assert.ok(rawPlan.text.includes("&amp;"))
  const budget = rawPlan.text.length - 3
  const plan = buildInjectionPlan([skill({ summary: escapedHeavy })], {
    confidence: "high",
    maxChars: budget,
    summary: summaryOpts,
  })
  assert.equal(plan.mode, "summary")
  assert.ok(plan.text.length <= budget, `block length ${plan.text.length} > ${budget}`)
  assert.ok(plan.text.startsWith("<auto_selected_skill_summary"))
  assert.ok(plan.text.endsWith("</auto_selected_skill_summary>"))
})

test("buildInjection forwards summary option and respects layer === exact", () => {
  const target = skill({ summary: "Summary sentence for testing." })
  const withSummary = buildInjection([target], { confidence: "high", summary: summaryOption() })
  assert.ok(withSummary.startsWith("<auto_selected_skill_summary"))
  assert.ok(withSummary.includes("Summary sentence for testing."))

  const exactLayer = buildInjection([target], {
    confidence: "high",
    summary: summaryOption(),
    layer: "exact",
  })
  assert.ok(exactLayer.startsWith("<auto_selected_skill "))
  assert.equal(exactLayer.includes("<auto_selected_skill_summary"), false)
  assert.ok(exactLayer.includes(LONG_BODY))

  const nonExactLayer = buildInjection([target], {
    confidence: "high",
    summary: summaryOption(),
    layer: "lexical",
  })
  assert.ok(nonExactLayer.startsWith("<auto_selected_skill_summary"))
})

test("invalid injection.summary config values fall back to defaults", () => {
  assert.deepEqual(DEFAULT_CONFIG.injection, {
    summary: { enabled: false, minBodyChars: 4000, maxChars: 1200 },
  })
  const fromInvalid = loadConfig({
    injection: { summary: { enabled: "yes", minBodyChars: -5, maxChars: 50 } },
  })
  assert.deepEqual(fromInvalid.injection.summary, { enabled: false, minBodyChars: 4000, maxChars: 1200 })
  const fromNan = loadConfig({ injection: { summary: { minBodyChars: Number.NaN, maxChars: 999999 } } })
  assert.equal(fromNan.injection.summary.minBodyChars, 4000)
  assert.equal(fromNan.injection.summary.maxChars, 1200)
  const nonObject = loadConfig({ injection: "bad" })
  assert.deepEqual(nonObject.injection.summary, { enabled: false, minBodyChars: 4000, maxChars: 1200 })
  const merged = loadConfig({ injection: { summary: { enabled: true } } })
  assert.equal(merged.injection.summary.enabled, true)
  assert.equal(merged.injection.summary.minBodyChars, 4000)
  assert.equal(merged.injection.summary.maxChars, 1200)
})

test("trace records injection mode and summary source but never summary text", async (t) => {
  const root = tempDir()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const secretSummary = "SECRET_SUMMARY_TEXT_SHOULD_NOT_LEAK"
  writeSkill(
    root,
    "long-skill",
    `name: long-skill\ndescription: Alpha beta gamma delta description\nsummary: ${secretSummary}`,
    LONG_BODY,
  )
  const stateDir = path.join(root, "state")
  const config = loadConfig({
    extraSkillDirs: [root],
    stateDir,
    threshold: 0.2,
    margin: 5,
    llm: { enabled: false },
    embedding: { enabled: false },
    injection: { summary: summaryOption() },
  })
  const result = await route({
    prompt: "alpha beta gamma",
    cwd: root,
    sessionId: "summary-trace",
    format: "json",
    config,
    includeGlobal: false,
  })
  assert.equal(result.injectionMode, "summary")
  assert.equal(result.summarySource, "frontmatter")
  const traceDir = path.join(stateDir, "trace")
  const file = path.join(traceDir, fs.readdirSync(traceDir)[0])
  const raw = fs.readFileSync(file, "utf8")
  assert.equal(raw.includes(secretSummary), false)
  assert.equal(raw.includes("alpha beta gamma"), false)
  const record = JSON.parse(raw)
  assert.equal(record.injectionMode, "summary")
  assert.equal(record.summarySource, "frontmatter")

  const report = stats({ stateDir, config: {} })
  assert.match(report, /Injection mode:\n  summary: 1 \(100\.0%\)/)
  assert.match(report, /Summary source:\n  frontmatter: 1 \(100\.0%\)/)
  assert.equal(report.includes(secretSummary), false)

  const legacyDir = tempDir("skills-auto-legacy-")
  t.after(() => fs.rmSync(legacyDir, { recursive: true, force: true }))
  const legacyTrace = path.join(legacyDir, "trace")
  fs.mkdirSync(legacyTrace, { recursive: true })
  fs.writeFileSync(
    path.join(legacyTrace, "decision-1700000000001-00000000-0000-4000-8000-000000000001.json"),
    JSON.stringify({
      timestamp: "2026-12-20T10:00:00.000Z",
      host: "opencode",
      source: "cli",
      session: "0123456789abcdef",
      promptHash: "a".repeat(64),
      reason: null,
      dedupe: false,
      layer: "lexical",
      confidence: "high",
      selected: ["caveman"],
      injectionChars: 10,
      ms: { total: 1 },
      resolvers: [],
    }),
  )
  const legacy = stats({ stateDir: legacyDir, config: {} })
  assert.match(legacy, /readable=1 skipped=0/)
  assert.match(legacy, /Injection mode:\n  unspecified: 1 \(100\.0%\)/)
  assert.equal(legacy.includes("Summary source:"), false)
})

test("legacy records without injectionMode map to unspecified only when mixed with new records", (t) => {
  const stateDir = tempDir()
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }))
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
    confidence: "high",
    selected: ["caveman"],
    injectionChars: 10,
    ms: { total: 1 },
    resolvers: [],
  }
  fs.writeFileSync(path.join(dir, "decision-1700000000001-00000000-0000-4000-8000-000000000001.json"),
    JSON.stringify(base))
  fs.writeFileSync(path.join(dir, "decision-1700000000002-00000000-0000-4000-8000-000000000002.json"),
    JSON.stringify({ ...base, injectionMode: "full" }))
  const out = stats({ stateDir, config: {} })
  assert.match(out, /Injection mode:\n  full: 1 \(50\.0%\)\n  unspecified: 1 \(50\.0%\)|Injection mode:\n  unspecified: 1 \(50\.0%\)\n  full: 1 \(50\.0%\)/)
})

test("parseFrontmatter keeps non-summary keys unaffected by summary parsing", () => {
  const parsed = parseFrontmatter("---\nname: x\nsummary: One line\n---\nBody")
  assert.equal(parsed.data.summary, "One line")
  assert.equal(parsed.body, "Body")
})
