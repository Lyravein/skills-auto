import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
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

const MULTI_PROMPT = "design banner social media website copy iklan promosi"

function writeConfig(root, body) {
  const file = path.join(root, "skills-auto-config.json")
  fs.writeFileSync(file, JSON.stringify(body, null, 2))
  return file
}

async function withFixtureEnv(root, configFile, fn) {
  const keys = ["HOME", "SKILLS_AUTO_CONFIG", "SKILLS_AUTO_STATE_DIR", "SKILLS_AUTO_CACHE_DIR"]
  const prev = {}
  for (const key of keys) prev[key] = process.env[key]
  process.env.HOME = root
  process.env.SKILLS_AUTO_CONFIG = configFile
  process.env.SKILLS_AUTO_STATE_DIR = path.join(root, "state")
  delete process.env.SKILLS_AUTO_CACHE_DIR
  try {
    return await fn()
  } finally {
    for (const key of keys) {
      if (prev[key] === undefined) delete process.env[key]
      else process.env[key] = prev[key]
    }
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function makeMultiFixture() {
  const root = makeFixture()
  const extraRoot = path.join(root, "extra-skills")
  const copyDir = path.join(extraRoot, "banner-copy")
  fs.mkdirSync(copyDir, { recursive: true })
  fs.writeFileSync(
    path.join(copyDir, "SKILL.md"),
    "---\nname: banner-copy\ndescription: Write concise banner copy and call to action headlines for campaigns.\ntriggers:\n  - tulis copy banner\n---\n\nWrite banner copy steps.\n",
  )
  const configFile = writeConfig(root, {
    extraSkillDirs: [extraRoot],
    maxSkills: 2,
    stateDir: path.join(root, "state"),
  })
  return { root, configFile }
}

test("opencode adapter attaches all known skills when maxSkills is 2", async () => {
  const { root, configFile } = makeMultiFixture()
  await withFixtureEnv(root, configFile, async () => {
    const { ctx, hooks } = setupContext(root, ["banner-design", "banner-copy"])
    await plugin.setup(ctx)
    const event = {
      sessionID: "oc-3",
      prompt: { text: MULTI_PROMPT },
    }
    await hooks.prompt(event)
    assert.deepEqual(event.prompt.skills, [{ id: "banner-design" }, { id: "banner-copy" }])
    assert.equal(event.prompt.text, MULTI_PROMPT)
  })
})

test("opencode adapter injects only unknown skills blocks when mixed", async () => {
  const { root, configFile } = makeMultiFixture()
  await withFixtureEnv(root, configFile, async () => {
    const { ctx, hooks } = setupContext(root, ["banner-design"])
    await plugin.setup(ctx)
    const event = {
      sessionID: "oc-4",
      prompt: { text: MULTI_PROMPT },
    }
    await hooks.prompt(event)
    assert.deepEqual(event.prompt.skills, [{ id: "banner-design" }])
    assert.match(event.prompt.text, /^<auto_selected_skill name="banner-copy"/)
    assert.ok(!event.prompt.text.includes('name="banner-design"'))
    assert.ok(event.prompt.text.endsWith(MULTI_PROMPT))
  })
})

test("opencode adapter prepends medium hint without attaching skill", async () => {
  const root = makeFixture()
  const promptText = "promosi instagram"
  const skillVector = [0.55, Math.sqrt(1 - 0.55 * 0.55)]
  const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => {
      raw += chunk
    })
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {}
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      const embeddings = inputs.map((text) => (text === promptText ? [1, 0] : skillVector))
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ embeddings }))
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const configFile = writeConfig(root, {
    stateDir: path.join(root, "state"),
    embedding: {
      enabled: true,
      baseUrl,
      model: "test-embed",
      cacheDir: path.join(root, "cache"),
    },
  })
  try {
    await withFixtureEnv(root, configFile, async () => {
      const { ctx, hooks } = setupContext(root, ["banner-design"])
      await plugin.setup(ctx)
      const event = {
        sessionID: "oc-5",
        prompt: { text: promptText },
      }
      await hooks.prompt(event)
      assert.equal(event.prompt.skills, undefined)
      assert.match(event.prompt.text, /^<suggested_skill name="banner-design"/)
      assert.ok(event.prompt.text.endsWith(promptText))
      assert.ok(fs.existsSync(path.join(root, "cache")))
    })
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
})

function writeSkill(root, id, description, body = `Body for ${id}`) {
  const dir = path.join(root, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, "SKILL.md"),
    `---\nname: ${id}\ndescription: ${description}\ntriggers:\n  - bikin banner\n---\n\n${body}\n`,
  )
}

test("opencode adapter ignores antigravity plugin and .gemini skills", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-oc-host-"))
  const pluginDir = path.join(root, ".gemini", "config", "plugins", "alpha")
  writeSkill(path.join(pluginDir, "skills"), "alpha-skill", "Alpha plugin skill for banners")
  fs.writeFileSync(path.join(pluginDir, "mcp.json"), "{}")
  writeSkill(path.join(root, ".gemini", "antigravity", "skills"), "gemini-skill", "Gemini global skill for banners")
  fs.mkdirSync(path.join(root, ".gemini", "config"), { recursive: true })
  fs.writeFileSync(
    path.join(root, ".gemini", "config", "config.json"),
    JSON.stringify({ plugins: { alpha: { enabled: false } } }),
  )
  const configFile = writeConfig(root, {
    stateDir: path.join(root, "state"),
    switcher: { enabled: true },
    llm: { enabled: false },
    embedding: { enabled: false },
  })
  await withFixtureEnv(root, configFile, async () => {
    const { ctx, hooks } = setupContext(root, [])
    await plugin.setup(ctx)
    const event = { sessionID: "oc-host-1", prompt: { text: "bikin banner promosi" } }
    await hooks.prompt(event)
    assert.equal(event.prompt.text, "bikin banner promosi")
    assert.equal(event.prompt.skills, undefined)
  })
})

test("opencode adapter warns once per setup when ctx.skill.list fails", async () => {
  const root = makeFixture()
  const configFile = writeConfig(root, {
    stateDir: path.join(root, "state"),
    llm: { enabled: false },
    embedding: { enabled: false },
  })
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => warns.push(args.join(" "))
  try {
    await withFixtureEnv(root, configFile, async () => {
      const makeCtx = (skill) => {
        const hooks = {}
        return {
          hooks,
          ctx: {
            location: { directory: root },
            ...(skill ? { skill } : {}),
            session: { hook: async (name, fn) => { hooks[name] = fn } },
          },
        }
      }
      const failing = { list: async () => { throw new Error("listing broke") } }
      const first = makeCtx(failing)
      await plugin.setup(first.ctx)
      const eventOne = { sessionID: "oc-warn-1", prompt: { text: "bikin banner promosi satu" } }
      await first.hooks.prompt(eventOne)
      assert.equal(warns.length, 1)
      assert.match(warns[0], /ctx\.skill\.list failed/)
      assert.doesNotMatch(warns[0], /listing broke/)
      assert.match(eventOne.prompt.text, /^<auto_selected_skill name="banner-design"/)

      const eventTwo = { sessionID: "oc-warn-2", prompt: { text: "bikin banner promosi dua" } }
      await first.hooks.prompt(eventTwo)
      assert.equal(warns.length, 1)

      const second = makeCtx(failing)
      await plugin.setup(second.ctx)
      const eventThree = { sessionID: "oc-warn-3", prompt: { text: "bikin banner promosi tiga" } }
      await second.hooks.prompt(eventThree)
      assert.equal(warns.length, 2)

      const noSkill = makeCtx(null)
      await plugin.setup(noSkill.ctx)
      const eventFour = { sessionID: "oc-warn-4", prompt: { text: "bikin banner promosi empat" } }
      await noSkill.hooks.prompt(eventFour)
      assert.equal(warns.length, 2)
      assert.match(eventFour.prompt.text, /^<auto_selected_skill name="banner-design"/)
    })
  } finally {
    console.warn = origWarn
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("opencode adapter prepends medium hint to text mutated while routing", async () => {
  const root = makeFixture()
  const promptText = "promosi instagram"
  const skillVector = [0.55, Math.sqrt(1 - 0.55 * 0.55)]
  const eventRef = { value: null }
  const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => {
      raw += chunk
    })
    req.on("end", () => {
      if (eventRef.value) eventRef.value.prompt.text = "MUTATED-DURING-EMBED"
      const body = raw ? JSON.parse(raw) : {}
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      const embeddings = inputs.map((text) => (text === promptText ? [1, 0] : skillVector))
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ embeddings }))
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const configFile = writeConfig(root, {
    stateDir: path.join(root, "state"),
    embedding: { enabled: true, baseUrl, model: "test-embed", cacheDir: path.join(root, "cache") },
  })
  try {
    await withFixtureEnv(root, configFile, async () => {
      const { ctx, hooks } = setupContext(root, ["banner-design"])
      await plugin.setup(ctx)
      const event = { sessionID: "oc-6", prompt: { text: promptText } }
      eventRef.value = event
      await hooks.prompt(event)
      assert.match(event.prompt.text, /^<suggested_skill name="banner-design"/)
      assert.ok(event.prompt.text.endsWith("MUTATED-DURING-EMBED"), event.prompt.text)
    })
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("opencode adapter prepends high injection to text mutated while listing skills", async () => {
  const root = makeFixture()
  const configFile = writeConfig(root, {
    stateDir: path.join(root, "state"),
    llm: { enabled: false },
    embedding: { enabled: false },
  })
  await withFixtureEnv(root, configFile, async () => {
    const hooks = {}
    const event = { sessionID: "oc-7", prompt: { text: "bikin banner promosi" } }
    const ctx = {
      location: { directory: root },
      skill: {
        list: async () => {
          event.prompt.text = "MUTATED-DURING-LIST"
          return { data: [] }
        },
      },
      session: { hook: async (name, fn) => { hooks[name] = fn } },
    }
    await plugin.setup(ctx)
    await hooks.prompt(event)
    assert.match(event.prompt.text, /^<auto_selected_skill name="banner-design"/)
    assert.ok(event.prompt.text.endsWith("MUTATED-DURING-LIST"), event.prompt.text)
  })
})
