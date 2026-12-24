import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import plugin from "../adapters/opencode/skills-auto.js"

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-oc-"))
  const skillDir = path.join(root, ".opencode", "skills", "banner-design")
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    "---\nname: banner-design\ndescription: Design banners for social media, ads, website heroes, and print.\ntriggers:\n  - bikin banner\n---\n\nFollow the banner design steps.\n",
  )
  return root
}

function setupContext(root, knownIds) {
  const hooks = {}
  const ctx = {
    location: { directory: root },
    skill: { list: async () => ({ location: root, data: knownIds.map((id) => ({ id })) }) },
    session: {
      hook: async (name, fn) => {
        hooks[name] = fn
      },
    },
  }
  return { ctx, hooks }
}

test("opencode adapter attaches a skill OpenCode already knows", async () => {
  const root = makeFixture()
  const prevHome = process.env.HOME
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  const prevState = process.env.SKILLS_AUTO_STATE_DIR
  process.env.HOME = root
  process.env.SKILLS_AUTO_CONFIG = path.join(root, "missing-config.json")
  process.env.SKILLS_AUTO_STATE_DIR = path.join(root, "state")
  try {
    const { ctx, hooks } = setupContext(root, ["banner-design"])
    await plugin.setup(ctx)
    assert.equal(typeof hooks.prompt, "function")
    const event = {
      sessionID: "oc-1",
      prompt: { text: "bikin banner promosi untuk instagram" },
    }
    await hooks.prompt(event)
    assert.deepEqual(event.prompt.skills, [{ id: "banner-design" }])
    assert.equal(event.prompt.text, "bikin banner promosi untuk instagram")
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    if (prevState === undefined) delete process.env.SKILLS_AUTO_STATE_DIR
    else process.env.SKILLS_AUTO_STATE_DIR = prevState
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("opencode adapter injects skill text when OpenCode does not know it", async () => {
  const root = makeFixture()
  const prevHome = process.env.HOME
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  const prevState = process.env.SKILLS_AUTO_STATE_DIR
  process.env.HOME = root
  process.env.SKILLS_AUTO_CONFIG = path.join(root, "missing-config.json")
  process.env.SKILLS_AUTO_STATE_DIR = path.join(root, "state")
  try {
    const { ctx, hooks } = setupContext(root, [])
    await plugin.setup(ctx)
    const event = {
      sessionID: "oc-2",
      prompt: { text: "bikin banner promosi untuk instagram" },
    }
    await hooks.prompt(event)
    assert.equal(event.prompt.skills, undefined)
    assert.match(event.prompt.text, /^<auto_selected_skill name="banner-design"/)
    assert.match(event.prompt.text, /bikin banner promosi untuk instagram$/)
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    if (prevState === undefined) delete process.env.SKILLS_AUTO_STATE_DIR
    else process.env.SKILLS_AUTO_STATE_DIR = prevState
    fs.rmSync(root, { recursive: true, force: true })
  }
})
