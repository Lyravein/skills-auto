import test from "node:test"
import assert from "node:assert/strict"

import { buildInjection } from "../lib/injection.mjs"

const BODY_MARKER = "BODY_MARKER_UNIQUE"

function switchSkill(overrides = {}) {
  return {
    name: "alpha-skill",
    id: "alpha-skill",
    filePath: "/x/SKILL.md",
    body: BODY_MARKER,
    plugin: { name: "alpha", enabled: false, mode: "enable-subagent" },
    ...overrides,
  }
}

test("disabled enable-subagent emits auto_switch_plugin not skill body", () => {
  const out = buildInjection(switchSkill())
  assert.ok(out.includes('<auto_switch_plugin plugin="alpha"'), out)
  assert.ok(out.includes('id="alpha-skill"'))
  assert.ok(out.includes('mode="enable-subagent"'))
  assert.ok(out.includes('confidence="high"'))
  assert.ok(out.includes('This skill belongs to the disabled Antigravity plugin "alpha". To use it:'))
  assert.ok(out.includes("1. Run: agy plugin enable alpha (BypassSandbox)"))
  assert.ok(out.includes('2. Delegate the task to a fresh "self" subagent; it loads the plugin skill after activation.'))
  assert.ok(out.includes("Do not apply the skill body before the plugin is enabled."))
  assert.ok(out.includes("</auto_switch_plugin>"))
  assert.equal(out.includes(BODY_MARKER), false)
})

test("disabled enable-subagent medium confidence emits non-actionable hint", () => {
  const out = buildInjection(switchSkill(), { confidence: "medium" })
  assert.ok(out.includes("<suggested_skill"), out)
  assert.ok(out.includes('plugin="alpha"'), out)
  assert.ok(out.includes('id="alpha-skill"'), out)
  assert.ok(out.includes('path="/x/SKILL.md"'), out)
  assert.ok(out.includes('mode="enable-subagent"'), out)
  assert.ok(out.includes('confidence="medium"'), out)
  assert.ok(out.includes("</suggested_skill>"), out)
  assert.ok(out.includes("Ignore this hint if it is not relevant"), out)
  assert.ok(out.includes("do not enable the plugin based on this hint alone"), out)
  assert.equal(out.includes("<auto_switch_plugin"), false)
  assert.equal(out.includes("agy plugin enable"), false)
  assert.equal(out.includes("BypassSandbox"), false)
  assert.equal(out.replaceAll('mode="enable-subagent"', "").includes("subagent"), false)
  assert.equal(out.includes("Delegate"), false)
  assert.equal(out.includes(BODY_MARKER), false)

  const evil = switchSkill({ plugin: { name: 'evil"name', enabled: false, mode: "enable-subagent" } })
  assert.equal(buildInjection(evil, { confidence: "medium" }), "")
})

test("disabled direct-read injects full body at high confidence", () => {
  const skill = switchSkill({ plugin: { name: "beta", enabled: false, mode: "direct-read" } })
  const out = buildInjection(skill)
  assert.ok(out.includes("<auto_selected_skill"))
  assert.ok(out.includes(BODY_MARKER))
  assert.equal(out.includes("<auto_switch_plugin"), false)
})

test("disabled direct-read emits two-line hint at medium confidence", () => {
  const skill = switchSkill({ plugin: { name: "beta", enabled: false, mode: "direct-read" } })
  const out = buildInjection(skill, { confidence: "medium" })
  assert.ok(out.includes("<suggested_skill"))
  assert.ok(out.includes("otherwise ignore this hint.</suggested_skill>"))
  assert.equal(out.includes(BODY_MARKER), false)
  assert.equal(out.includes("<auto_switch_plugin"), false)
})

test("enabled enable-subagent injects full body", () => {
  const skill = switchSkill({ plugin: { name: "alpha", enabled: true, mode: "enable-subagent" } })
  const out = buildInjection(skill)
  assert.ok(out.includes("<auto_selected_skill"))
  assert.ok(out.includes(BODY_MARKER))
  assert.equal(out.includes("<auto_switch_plugin"), false)
})

test("auto_switch_plugin escapes attribute values", () => {
  const skill = switchSkill({
    name: 'sk"<ill',
    id: "id<>",
    filePath: '/tmp/a"b<"c>/SKILL.md',
  })
  const out = buildInjection(skill)
  assert.ok(out.includes('skill="sk&quot;&lt;ill"'), out)
  assert.ok(out.includes('id="id&lt;&gt;"'))
  assert.ok(out.includes('path="/tmp/a&quot;b&lt;&quot;c&gt;/SKILL.md"'))
  assert.ok(out.includes("</auto_switch_plugin>"))

  const evilQuote = switchSkill({ plugin: { name: 'evil"name', enabled: false, mode: "enable-subagent" } })
  assert.equal(buildInjection(evilQuote), "")
  const evilSpace = switchSkill({ plugin: { name: "evil name", enabled: false, mode: "enable-subagent" } })
  assert.equal(buildInjection(evilSpace), "")
  assert.equal(buildInjection(evilSpace).includes("<auto_switch_plugin"), false)
})

test("auto_switch_plugin is skipped whole when maxChars is too small", () => {
  const out = buildInjection(switchSkill(), { maxChars: 40 })
  assert.equal(out, "")
  assert.equal(out.includes("<auto_switch_plugin"), false)
  assert.equal(buildInjection(switchSkill(), { confidence: "medium", maxChars: 40 }), "")
})