import test from "node:test"
import assert from "node:assert/strict"

import {
  CHITCHAT_WORDS,
  tokenize,
  stem,
  buildIndex,
  scoreSkills,
  exactMatch,
  isChitchat,
} from "../lib/lexical.mjs"

function makeSkill(overrides = {}) {
  return {
    id: "skill",
    name: "skill",
    description: "",
    triggers: [],
    body: "",
    ...overrides,
  }
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1
}

test("tokenize keeps hyphen compounds and parts", () => {
  assert.deepEqual(tokenize("bikin banner promosi"), ["bikin", "banner", "promosi"])
  assert.deepEqual(tokenize("banner-design"), ["banner-design", "banner", "design"])
  assert.equal(stem("banners"), "banner")
})

for (const prompt of ["hitung 17 ditambah 25", "berapa 17 kali 25", "tanggal 2026-12-25", "harga Rp 17.250", "17.25.12"]) {
  test(`numeric overlap alone scores zero: ${prompt}`, () => {
    const index = buildIndex([makeSkill({ description: "17 presets 25 charts 2026-12-25 250 models" })])
    const [hit] = scoreSkills(prompt, index)
    assert.equal(hit.score, 0)
    assert.deepEqual(hit.matched, [])
  })
}

test("version context supports a matching keyword and exact triggers bypass lexical scoring", () => {
  const skill = makeSkill({ description: "postgres 17 model x25", triggers: ["17 25"] })
  const index = buildIndex([skill])
  assert.ok(scoreSkills("postgres 17", index)[0].score > 0)
  assert.ok(scoreSkills("model x25", index)[0].score > 0)
  assert.equal(scoreSkills("17 25", index)[0].score, 0)
  assert.equal(exactMatch([skill], "17 25").kind, "trigger")
})

test("canonical stems eliminate double counting", () => {
  const skill = makeSkill({ id: "banner-design", name: "banner-design", description: "banners" })
  const scored = scoreSkills("banners", buildIndex([skill]))
  assert.deepEqual(scored[0].matched, ["banner"])
  assert.equal(countOccurrences(scored[0].matched.join(","), "banner"), 1)
})

test("single incidental term match scores zero", () => {
  const skill = makeSkill({
    id: "banner-design",
    name: "banner-design",
    description: "Design banners for social media and print",
  })
  const index = buildIndex([skill])
  assert.equal(scoreSkills("design something else entirely", index)[0].score, 0)
  assert.ok(scoreSkills("design banner", index)[0].score > 0)
})

test("minLexicalMatches option overrides default", () => {
  const skill = makeSkill({
    id: "banner-design",
    name: "banner-design",
    description: "Design banners for social media and print",
  })
  const index = buildIndex([skill])
  assert.equal(scoreSkills("design something else entirely", index)[0].score, 0)
  const relaxed = scoreSkills("design something else entirely", index, { minLexicalMatches: 1 })
  assert.ok(relaxed[0].score > 0)
})

test("phrase bonuses require word boundaries", () => {
  const triggerSkill = makeSkill({
    id: "banner-design",
    name: "banner-design",
    description: "Design banners for social media",
    triggers: ["bikin banner"],
  })
  const triggerIndex = buildIndex([triggerSkill])
  const withTrigger = scoreSkills("tolong bikin banner", triggerIndex)[0].score
  const withoutTrigger = scoreSkills("tolong bikin banners", triggerIndex)[0].score
  assert.ok(Math.abs(withTrigger - withoutTrigger - 2.5) < 1e-5, `${withTrigger} - ${withoutTrigger}`)

  const nameSkill = makeSkill({
    id: "banner-design",
    name: "banner-design",
    description: "Design banners",
    triggers: [],
  })
  const nameIndex = buildIndex([nameSkill])
  const withName = scoreSkills("banner design", nameIndex)[0].score
  const withoutName = scoreSkills("banner designed", nameIndex)[0].score
  assert.ok(Math.abs(withName - withoutName - 4) < 1e-5, `${withName} - ${withoutName}`)
})

test("exactMatch handles slash ids and word boundaries", () => {
  const skill = makeSkill({
    id: "banner-design",
    name: "banner-design",
    triggers: ["bikin banner"],
  })
  const skills = [skill]
  assert.deepEqual(exactMatch(skills, "/banner-design promosi"), { skill, kind: "id" })
  assert.deepEqual(exactMatch(skills, "/BANNER-DESIGN promosi"), { skill, kind: "id" })
  assert.deepEqual(exactMatch(skills, "pakai skill banner-design ya"), { skill, kind: "id" })
  assert.equal(exactMatch(skills, "re-banner-designx"), null)
  assert.deepEqual(exactMatch(skills, "tolong bikin banner"), { skill, kind: "trigger" })
  assert.equal(exactMatch(skills, "bikin banners"), null)

  const named = makeSkill({ id: "banner-design-skill", name: "Banner Design", triggers: [] })
  assert.deepEqual(exactMatch([named], "please use Banner Design here"), { skill: named, kind: "name" })
})

test("single-word identifiers require an explicit slash prefix in exactMatch", () => {
  const skill = makeSkill({ id: "design", name: "design", triggers: ["design"] })
  const skills = [skill]
  assert.equal(exactMatch(skills, "design a database schema"), null)
  assert.deepEqual(exactMatch(skills, "use /design for this"), { skill, kind: "id" })
  assert.equal(exactMatch(skills, "/designs"), null)

  const hyphen = makeSkill({
    id: "banner-design",
    name: "banner-design",
    triggers: ["bikin banner"],
  })
  assert.deepEqual(exactMatch([hyphen], "banner-design blog"), { skill: hyphen, kind: "id" })
  assert.deepEqual(exactMatch([hyphen], "tolong bikin banner"), { skill: hyphen, kind: "trigger" })

  const caveman = makeSkill({ id: "caveman-skill", name: "caveman-skill", triggers: ["caveman"] })
  assert.equal(exactMatch([caveman], "answer in caveman style"), null)
})

test("isChitchat classifies ack prompts", () => {
  assert.ok(CHITCHAT_WORDS instanceof Set)
  assert.ok(CHITCHAT_WORDS.has("makasih"))
  assert.equal(isChitchat("ok thanks"), true)
  assert.equal(isChitchat("oke lanjut"), true)
  assert.equal(isChitchat("sip"), true)
  assert.equal(isChitchat("hello there"), true)
  assert.equal(isChitchat(""), true)
  assert.equal(isChitchat("bikin banner"), false)
  assert.equal(isChitchat("ok tapi bikin banner"), false)
})

test("scoreSkills preserves return shape and sort", () => {
  const alpha = makeSkill({ id: "alpha", name: "alpha", description: "design banners" })
  const beta = makeSkill({ id: "beta", name: "beta", description: "design banners" })
  const scored = scoreSkills("design banner", buildIndex([beta, alpha]))
  assert.equal(scored.length, 2)
  for (const item of scored) {
    assert.ok(item.skill && typeof item.skill.id === "string")
    assert.equal(typeof item.score, "number")
    assert.ok(Array.isArray(item.matched))
  }
  assert.deepEqual(scored.map((s) => s.skill.id), ["alpha", "beta"])
  assert.equal(scored[0].score, scored[1].score)
  assert.deepEqual([...scored[0].matched].sort(), ["banner", "design"])
})

test("single-word generic skill names cannot reach minLexicalMatches via the name bonus", () => {
  const skill = makeSkill({
    id: "status",
    name: "status",
    description: "Show whether Mem0 memory is working in this repository",
  })
  const index = buildIndex([skill])
  assert.equal(scoreSkills("cek status canary yang tadi", index)[0].score, 0)
  assert.ok(scoreSkills("status memory", index)[0].score > 0)
  assert.deepEqual(exactMatch([skill], "please use /status here"), { skill, kind: "id" })
})
