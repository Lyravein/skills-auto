import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const BIN = fileURLToPath(new URL("../bin/skills-route.mjs", import.meta.url))

import {
  route,
  routeFromStdin,
  discoverSkills,
  loadConfig,
  formatOutput,
  buildInjection,
  resetSession,
} from "../bin/skills-route.mjs"

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-test-"))
  const skillsDir = path.join(root, "skills")
  const writeSkill = (id, frontmatter, body = `Body for ${id}`) => {
    const dir = path.join(skillsDir, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`)
  }
  writeSkill(
    "banner-design",
    "name: banner-design\ndescription: Design banners for social media, ads, website heroes, and print.\ntriggers:\n  - bikin banner\n  - social media banner",
    "Follow the banner design steps.\n",
  )
  writeSkill(
    "caveman",
    "name: caveman\ndescription: Terse caveman voice: answer first, fluff gone, every technical fact kept.",
    "Speak like a caveman.\n",
  )
  writeSkill(
    "hidden",
    "name: hidden\ndescription: A skill that must not auto invoke.\ndisable-model-invocation: true",
    "Never auto selected.\n",
  )
  return { root, skillsDir }
}

function testConfig(extraSkillDirs) {
  return {
    threshold: 1.5,
    margin: 1.3,
    maxSkills: 1,
    maxInjectChars: 9500,
    disabledSkills: ["auto-skill-router"],
    extraSkillDirs,
    llm: { enabled: false },
  }
}

test("discoverSkills finds SKILL.md folders and honors disable-model-invocation", () => {
  const { root, skillsDir } = makeFixture()
  const skills = discoverSkills({
    cwd: root,
    includeGlobal: false,
    extraSkillDirs: [skillsDir],
    config: testConfig([skillsDir]),
  })
  const ids = skills.map((s) => s.id).sort()
  assert.deepEqual(ids, ["banner-design", "caveman"])
  const banner = skills.find((s) => s.id === "banner-design")
  assert.equal(banner.triggers.length, 2)
  assert.equal(banner.description, "Design banners for social media, ads, website heroes, and print.")
  fs.rmSync(root, { recursive: true, force: true })
})

test("route picks the matching skill and builds injection", async () => {
  const { root, skillsDir } = makeFixture()
  const stateDir = path.join(root, "state")
  const result = await route({
    prompt: "bikin banner promosi untuk instagram",
    cwd: root,
    sessionId: "s1",
    format: "json",
    config: testConfig([skillsDir]),
    includeGlobal: false,
    stateDir,
  })
  assert.equal(result.skill?.id, "banner-design")
  assert.match(result.injection, /<auto_selected_skill name="banner-design"/)
  assert.match(result.injection, /Follow the banner design steps\./)
  const parsed = JSON.parse(result.output)
  assert.equal(parsed.skill, "banner-design")
  assert.deepEqual(parsed.skills, ["banner-design"])
  fs.rmSync(root, { recursive: true, force: true })
})

test("route returns nothing when no skill clears the threshold", async () => {
  const { root, skillsDir } = makeFixture()
  const result = await route({
    prompt: "hello there, how are you",
    cwd: root,
    sessionId: "s2",
    format: "json",
    config: testConfig([skillsDir]),
    includeGlobal: false,
    stateDir: path.join(root, "state"),
  })
  assert.equal(result.skill, null)
  assert.equal(result.injection, "")
  assert.equal(result.output, JSON.stringify({ skill: null, skills: [], injection: "", scores: [] }))
  fs.rmSync(root, { recursive: true, force: true })
})

test("route dedupes the same skill within a session", async () => {
  const { root, skillsDir } = makeFixture()
  const stateDir = path.join(root, "state")
  const opts = {
    prompt: "bikin banner promosi untuk instagram",
    cwd: root,
    sessionId: "s3",
    format: "json",
    config: testConfig([skillsDir]),
    includeGlobal: false,
    stateDir,
  }
  const first = await route(opts)
  assert.equal(first.skill?.id, "banner-design")
  const second = await route(opts)
  assert.equal(second.skill, null)
  fs.rmSync(root, { recursive: true, force: true })
})

test("resetSession clears dedupe state", async () => {
  const { root, skillsDir } = makeFixture()
  const stateDir = path.join(root, "state")
  const opts = {
    prompt: "bikin banner promosi untuk instagram",
    cwd: root,
    sessionId: "s4",
    format: "json",
    config: testConfig([skillsDir]),
    includeGlobal: false,
    stateDir,
  }
  await route(opts)
  resetSession({ sessionId: "s4", cwd: root, stateDir })
  const again = await route(opts)
  assert.equal(again.skill?.id, "banner-design")
  fs.rmSync(root, { recursive: true, force: true })
})

test("formatOutput emits each client shape", () => {
  const skills = [{ id: "x", name: "x", filePath: "/tmp/x/SKILL.md" }]
  const claude = JSON.parse(formatOutput("claude", { skills, injection: "INJ" }))
  assert.equal(claude.hookSpecificOutput.hookEventName, "UserPromptSubmit")
  assert.equal(claude.hookSpecificOutput.additionalContext, "INJ")

  const portable = JSON.parse(formatOutput("portable", { skills, injection: "INJ" }))
  assert.equal(portable.additional_context, "INJ")

  const ag = JSON.parse(formatOutput("antigravity", { skills, injection: "INJ" }))
  assert.equal(ag.injectSteps[0].systemMessage.systemMessage, "INJ")
  assert.equal(Object.hasOwn(ag.injectSteps[0].systemMessage, "metadata"), false)

  assert.equal(formatOutput("claude", { skills: [], injection: "" }), "")
  assert.equal(formatOutput("portable", { skills: [], injection: "" }), "")
  assert.equal(formatOutput("antigravity", { skills: [], injection: "" }), "{}")
})

test("buildInjection truncates oversized skills with a pointer", () => {
  const skill = {
    id: "big",
    name: "big",
    filePath: "/tmp/big/SKILL.md",
    body: "x".repeat(5000),
  }
  const out = buildInjection(skill, { maxChars: 1200 })
  assert.ok(out.length <= 1200)
  assert.match(out, /Truncated to fit the context limit/)
  assert.match(out, /\/tmp\/big\/SKILL\.md/)
})

test("routeFromStdin handles UserPromptSubmit and SessionStart", async () => {
  const { root, skillsDir } = makeFixture()
  const configPath = path.join(root, "config.json")
  fs.writeFileSync(
    configPath,
    JSON.stringify({ ...testConfig([skillsDir]), stateDir: path.join(root, "state") }),
  )
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  process.env.SKILLS_AUTO_CONFIG = configPath

  const capture = async (input) => {
    const chunks = []
    const origWrite = process.stdout.write.bind(process.stdout)
    const origRead = fs.readFileSync
    fs.readFileSync = (fd, ...rest) => (fd === 0 ? JSON.stringify(input) : origRead(fd, ...rest))
    process.stdout.write = (chunk) => {
      chunks.push(String(chunk))
      return true
    }
    try {
      await routeFromStdin({ format: "claude", home: root })
    } finally {
      process.stdout.write = origWrite
      fs.readFileSync = origRead
    }
    return chunks.join("")
  }

  try {
    const out = await capture({
      hook_event_name: "UserPromptSubmit",
      session_id: "stdin-1",
      cwd: root,
      prompt: "bikin banner promosi untuk instagram",
    })
    const parsed = JSON.parse(out)
    assert.equal(parsed.hookSpecificOutput.hookEventName, "UserPromptSubmit")
    assert.match(parsed.hookSpecificOutput.additionalContext, /banner-design/)

    const resetOut = await capture({ hook_event_name: "SessionStart", session_id: "stdin-1", cwd: root })
    assert.equal(resetOut, "")

    const second = await capture({
      hook_event_name: "UserPromptSubmit",
      session_id: "stdin-1",
      cwd: root,
      prompt: "bikin banner promosi untuk instagram",
    })
    assert.match(second, /banner-design/)
  } finally {
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("loadConfig merges file values over defaults", () => {
  const cfg = loadConfig({ threshold: 2.5 })
  assert.equal(cfg.threshold, 2.5)
  assert.equal(cfg.maxSkills, 1)
  assert.equal(typeof cfg.llm.enabled, "boolean")
})

test("CLI rejects missing option values before dispatch", (t) => {
  const { root } = makeFixture()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const args of [["status", "--last", "--state-dir"], ["doctor", "--host"], ["list", "--cwd"],
    ["reset", "--session"], ["route", "--format"], ["route", "--prompt"], ["route", "--max-chars"]]) {
    const res = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", input: "",
      env: { HOME: root, SKILLS_AUTO_STATE_DIR: root } })
    assert.equal(res.status, 2, args.join(" "))
    assert.match(res.stderr, new RegExp(`${args.at(-1)} requires a value`))
    assert.doesNotMatch(res.stderr, /TypeError|\n\s+at /)
  }
})

test("only status accepts claude and portable host filters", (t) => {
  const { root } = makeFixture()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const host of ["claude", "portable"]) {
    for (const command of ["status", "doctor", "list", "route"]) {
      const args = command === "status" ? [command, "--last"] : [command]
      const res = spawnSync(process.execPath, [BIN, ...args, "--host", host], { encoding: "utf8", input: "",
        env: { HOME: root, SKILLS_AUTO_STATE_DIR: root } })
      assert.equal(res.status, command === "status" ? 0 : 2, `${command} ${host}`)
    }
  }
})

test("CLI --host validation rejects missing and invalid values with exit code 2", () => {
  const { root, skillsDir } = makeFixture()
  try {
    const configPath = path.join(root, "config.json")
    fs.writeFileSync(configPath, JSON.stringify({ extraSkillDirs: [skillsDir], llm: { enabled: false } }))
    const env = { ...process.env, SKILLS_AUTO_CONFIG: configPath, HOME: root }
    for (const args of [["list", "--host"], ["list", "--host", "bogus"]]) {
      const res = spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" })
      assert.equal(res.status, 2, args.join(" "))
      assert.match(res.stderr, /--host/)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("CLI --host opencode works on list and route", () => {
  const { root, skillsDir } = makeFixture()
  try {
    const configPath = path.join(root, "config.json")
    fs.writeFileSync(configPath, JSON.stringify({ extraSkillDirs: [skillsDir], llm: { enabled: false } }))
    const env = { ...process.env, SKILLS_AUTO_CONFIG: configPath, HOME: root }
    const list = spawnSync(process.execPath, [BIN, "list", "--host", "opencode", "--cwd", root, "--no-global"], {
      env,
      encoding: "utf8",
    })
    assert.equal(list.status, 0, list.stderr)
    assert.ok(list.stdout.includes("banner-design"), list.stdout)
    const routed = spawnSync(
      process.execPath,
      [
        BIN,
        "route",
        "--host",
        "opencode",
        "--prompt",
        "bikin banner promosi",
        "--format",
        "json",
        "--cwd",
        root,
        "--no-global",
        "--state-dir",
        path.join(root, "cli-host-state"),
      ],
      { env, encoding: "utf8" },
    )
    assert.equal(routed.status, 0, routed.stderr)
    const parsed = JSON.parse(routed.stdout)
    assert.equal(parsed.skill, "banner-design")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
