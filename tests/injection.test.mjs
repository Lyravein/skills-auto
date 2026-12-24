import test from "node:test"
import assert from "node:assert/strict"

import { escapeXmlAttr, buildInjection, formatOutput } from "../lib/injection.mjs"

const INTRO =
  "The skills-auto router selected this skill for the current request. Apply its instructions to this task. Read referenced files (references/, scripts/, assets/) from the skill directory when the skill tells you to."
const HINT_TAIL =
  "Possible match for the current request. Read this skill file only if it is relevant; otherwise ignore this hint.</suggested_skill>"

function count(text, needle) {
  return text.split(needle).length - 1
}

test("escapeXmlAttr escapes the four XML attribute characters", () => {
  assert.equal(escapeXmlAttr('a & b "c" <d>'), "a &amp; b &quot;c&quot; &lt;d&gt;")
})

test("high tier full block keeps existing format and escapes attributes", () => {
  const skill = { id: "q", name: 'a"b<c>', filePath: "/tmp/x&y/SKILL.md", body: "Body" }
  const out = buildInjection(skill)
  assert.ok(
    out.includes('<auto_selected_skill name="a&quot;b&lt;c&gt;" id="q" path="/tmp/x&amp;y/SKILL.md">'),
    out,
  )
  assert.ok(out.includes(INTRO))
  assert.ok(out.includes("Body"))
  assert.ok(out.endsWith("</auto_selected_skill>"))
})

test("tight maxChars with quoted skill name keeps a valid closing tag", () => {
  const skill = { id: "big", name: 'big "quoted" skill', filePath: "/tmp/big q/SKILL.md", body: "x".repeat(5000) }
  const out = buildInjection(skill, { maxChars: 700 })
  assert.ok(out.length <= 700, `length ${out.length}`)
  assert.ok(out.endsWith("</auto_selected_skill>"))
  assert.match(out, /Truncated to fit the context limit/)
  assert.match(out, /\/tmp\/big q\/SKILL\.md/)
  assert.equal(count(out, "<auto_selected_skill"), count(out, "</auto_selected_skill>"))
})

test("drops skills that cannot fit without partial block", () => {
  const big = { id: "big", name: 'big "quoted" skill', filePath: "/tmp/big q/SKILL.md", body: "x".repeat(5000) }
  assert.equal(buildInjection(big, { maxChars: 200 }), "")

  const small = { id: "small", name: "small", filePath: "/tmp/small/SKILL.md", body: "Body" }
  const out = buildInjection([small, big], { maxChars: 800 })
  assert.equal(count(out, "<auto_selected_skill"), 1)
  assert.equal(count(out, "</auto_selected_skill>"), 1)
  assert.ok(out.includes('name="small"'))
  assert.ok(out.includes("</auto_selected_skill>"))
  assert.ok(!out.includes("/tmp/big q/SKILL.md"))
  assert.ok(out.length <= 800)
})

test("medium tier returns a two-line hint with no body", () => {
  const skill = { id: "banner-design", name: "banner-design", filePath: "/tmp/banner/SKILL.md", body: "Body" }
  const out = buildInjection(skill, { confidence: "medium" })
  const lines = out.split("\n")
  assert.equal(lines.length, 2)
  assert.equal(lines[0], '<suggested_skill name="banner-design" id="banner-design" path="/tmp/banner/SKILL.md">')
  assert.equal(lines[1], HINT_TAIL)
  assert.ok(!out.includes("Body"))

  const quoted = buildInjection(
    { id: "q", name: 'a"b<c>', filePath: "/tmp/x&y/SKILL.md", body: "Body" },
    { confidence: "medium" },
  )
  assert.ok(quoted.startsWith('<suggested_skill name="a&quot;b&lt;c&gt;" id="q" path="/tmp/x&amp;y/SKILL.md">\n'))

  const second = { id: "caveman", name: "caveman", filePath: "/tmp/caveman/SKILL.md", body: "Body" }
  const joined = buildInjection([skill, second], { confidence: "medium" })
  assert.equal(joined.split("\n\n").length, 2)
  assert.ok(joined.endsWith("</suggested_skill>"))
})

test("medium hints respect maxChars", () => {
  const skill = { id: "banner-design", name: "banner-design", filePath: "/tmp/banner/SKILL.md", body: "Body" }
  assert.equal(buildInjection(skill, { confidence: "medium", maxChars: 100 }), "")
  assert.equal(buildInjection(skill, { confidence: "none" }), "")
  assert.equal(buildInjection([], { confidence: "medium" }), "")
  assert.equal(buildInjection(null), "")
})

test("formatOutput emits each client shape", () => {
  const skills = [{ id: "x" }, { id: "y" }]
  const claude = JSON.parse(formatOutput("claude", { skills, injection: "INJ" }))
  assert.deepEqual(claude, {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "INJ" },
  })

  const portable = JSON.parse(formatOutput("portable", { skills, injection: "INJ" }))
  assert.deepEqual(portable, { additional_context: "INJ" })

  const ag = JSON.parse(formatOutput("antigravity", { skills, injection: "INJ" }))
  assert.deepEqual(ag, {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: "INJ",
          metadata: { source: "skills-auto", skills: ["x", "y"] },
        },
      },
    ],
  })

  const opencode = JSON.parse(formatOutput("opencode", { skills, injection: "INJ" }))
  assert.deepEqual(opencode, { skill: "x", skills: ["x", "y"], injection: "INJ" })

  const scores = [{ skill: { id: "x" }, score: 3.5 }]
  const json = JSON.parse(formatOutput("json", { skills, injection: "INJ", scores }))
  assert.deepEqual(json, { skill: "x", skills: ["x", "y"], injection: "INJ", scores: [{ id: "x", score: 3.5 }] })

  assert.equal(formatOutput("text", { skills, injection: "INJ" }), "INJ")
  assert.equal(formatOutput("claude", {}), "")
  assert.equal(formatOutput("portable", {}), "")
  assert.equal(formatOutput("antigravity", {}), "{}")
  assert.equal(formatOutput("opencode", {}), JSON.stringify({ skill: null, skills: [], injection: "" }))
  assert.equal(formatOutput("json", {}), '{"skill":null,"skills":[],"injection":"","scores":[]}')
  assert.deepEqual(Object.keys(JSON.parse(formatOutput("json", {}))), ["skill", "skills", "injection", "scores"])
})