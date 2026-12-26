import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { execFileSync, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import * as core from "../bin/skills-route.mjs"
import { sessionKey, stateFilePath } from "../lib/state.mjs"

const BIN_PATH = fileURLToPath(new URL("../bin/skills-route.mjs", import.meta.url))

// Prompt vector whose cosine with [1, 0, 0, 0] is 0.55 and with [0, 1, 0, 0] is 0.10.
const MEDIUM_PROMPT_VECTOR = [0.55, 0.1, Math.sqrt(1 - 0.55 * 0.55 - 0.1 * 0.1), 0]

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-routing-"))
  const skillsDir = path.join(root, "skills")
  const writeSkill = (id, frontmatter, body) => {
    const dir = path.join(skillsDir, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`)
  }
  writeSkill(
    "banner-design",
    "name: banner-design\ndescription: Design banners for social media and print\ntriggers:\n  - bikin banner",
    "Follow the banner design steps.",
  )
  writeSkill(
    "banner-copy",
    "name: banner-copy\ndescription: Write short promotional copy for social media ads\ntriggers:\n  - tulis caption",
    "Write short caption copy.",
  )
  return { root, skillsDir }
}

function cleanup(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup only.
  }
}

function routingConfig(root, overrides = {}) {
  return core.loadConfig({
    extraSkillDirs: [path.join(root, "skills")],
    stateDir: path.join(root, "state"),
    ...overrides,
    llm: { enabled: false, ...(overrides.llm ?? {}) },
    embedding: { enabled: false, ...(overrides.embedding ?? {}) },
  })
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    connection: "close",
  })
  res.end(payload)
}

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const requests = []
    const server = http.createServer((req, res) => {
      const chunks = []
      req.on("data", (chunk) => chunks.push(chunk))
      req.on("end", () => {
        let body = null
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        } catch {
          body = null
        }
        requests.push({ method: req.method, url: req.url, headers: req.headers, body })
        try {
          handler(body, req, res)
        } catch {
          if (!res.headersSent) sendJson(res, 500, {})
          else res.end()
        }
      })
    })
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      resolve({ server, port, url: `http://127.0.0.1:${port}`, requests })
    })
  })
}

async function closeServer(server) {
  if (!server) return
  if (typeof server.closeAllConnections === "function") server.closeAllConnections()
  await new Promise((resolve) => server.close(() => resolve()))
}

function embedHandlerFor(promptVector) {
  return (body, req, res) => {
    const inputs = Array.isArray(body?.input) ? body.input : [body?.input]
    const embeddings = inputs.map((text) => {
      const value = String(text)
      if (value.startsWith("banner-design\n")) return [1, 0, 0, 0]
      if (value.startsWith("banner-copy\n")) return [0, 1, 0, 0]
      return promptVector
    })
    sendJson(res, 200, { model: body?.model, embeddings })
  }
}

test("public exports preserved and thresholds pinned", () => {
  const expected = {
    DEFAULT_CONFIG: "object",
    tokenize: "function",
    stem: "function",
    parseFrontmatter: "function",
    parseSkillFile: "function",
    discoverSkills: "function",
    buildIndex: "function",
    scoreSkills: "function",
    buildInjection: "function",
    resetSession: "function",
    loadConfig: "function",
    formatOutput: "function",
    route: "function",
    routeFromStdin: "function",
  }
  for (const [name, type] of Object.entries(expected)) {
    assert.equal(typeof core[name], type, `export ${name}`)
  }
  assert.equal(core.DEFAULT_CONFIG.threshold, 2.2)
  assert.equal(core.DEFAULT_CONFIG.margin, 1.3)
  assert.equal(core.DEFAULT_CONFIG.minLexicalMatches, 2)
})

test("exact match prompt injects high confidence without threshold", async () => {
  const { root } = makeFixture()
  try {
    const config = routingConfig(root, { threshold: 999 })
    const result = await core.route({
      prompt: "pakai /banner-design untuk ini",
      cwd: root,
      sessionId: "exact-1",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.skill?.id, "banner-design")
    assert.equal(result.confidence, "high")
    assert.equal(result.layer, "exact")
    assert.ok(result.injection.startsWith('<auto_selected_skill name="banner-design"'))
  } finally {
    cleanup(root)
  }
})

test("empty prompt returns none", async () => {
  const { root } = makeFixture()
  try {
    const config = routingConfig(root)
    const result = await core.route({
      prompt: "   ",
      cwd: root,
      sessionId: "empty-1",
      config,
      includeGlobal: false,
    })
    assert.equal(result.skill, null)
    assert.equal(result.injection, "")
    assert.equal(result.confidence, "none")
    assert.equal(result.layer, "skip")
    assert.deepEqual(result.skills, [])
  } finally {
    cleanup(root)
  }
})

test("chitchat prompt injects nothing", async () => {
  const { root } = makeFixture()
  let running = null
  try {
    running = await startServer(embedHandlerFor([1, 0, 0, 0]))
    const config = routingConfig(root, {
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    for (const prompt of ["ok thanks", "lanjut"]) {
      const result = await core.route({
        prompt,
        cwd: root,
        sessionId: `chit-${prompt}`,
        config,
        includeGlobal: false,
      })
      assert.equal(result.confidence, "none", prompt)
      assert.equal(result.layer, "skip", prompt)
      assert.equal(result.injection, "", prompt)
    }
    assert.equal(running.requests.length, 0)
  } finally {
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("single incidental word does not inject", async () => {
  const { root } = makeFixture()
  try {
    const config = routingConfig(root)
    const result = await core.route({
      prompt: "design a database schema migration",
      cwd: root,
      sessionId: "incidental-1",
      config,
      includeGlobal: false,
    })
    assert.equal(result.skill, null)
    assert.equal(result.injection, "")
  } finally {
    cleanup(root)
  }
})

test("ambiguous lexical candidates with llm disabled return none", async () => {
  const { root } = makeFixture()
  try {
    const config = routingConfig(root, { threshold: 0.5, margin: 1.3 })
    const result = await core.route({
      prompt: "social media",
      cwd: root,
      sessionId: "ambiguous-1",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.skill, null)
    assert.equal(result.layer, "lexical")
    assert.equal(result.confidence, "none")
    assert.equal(result.injection, "")
    assert.deepEqual(JSON.parse(result.output).skills, [])
  } finally {
    cleanup(root)
  }
})

test("repeated prompt with two above-threshold skills injects nothing on the second call", async () => {
  const { root } = makeFixture()
  try {
    const config = routingConfig(root, { threshold: 1.8, maxSkills: 1 })
    const opts = {
      prompt: "design banner for social media",
      cwd: root,
      sessionId: "repeat-1",
      format: "json",
      config,
      includeGlobal: false,
    }
    const first = await core.route(opts)
    assert.equal(first.skill?.id, "banner-design")
    assert.equal(first.confidence, "high")
    const second = await core.route(opts)
    assert.equal(second.skill, null)
    assert.equal(second.injection, "")
    assert.equal(second.confidence, "none")
    assert.equal(second.layer, "skip")
    assert.deepEqual(JSON.parse(second.output).skills, [])
    assert.ok(!second.output.includes("banner-copy"))
  } finally {
    cleanup(root)
  }
})

test("winner already injected does not fall through to runner-up on a different prompt", async () => {
  const { root } = makeFixture()
  try {
    const config = routingConfig(root)
    const base = { cwd: root, sessionId: "winner-1", format: "json", config, includeGlobal: false }
    const first = await core.route({ ...base, prompt: "copy banner social media" })
    assert.equal(first.skill?.id, "banner-copy")
    const second = await core.route({ ...base, prompt: "copy banner social media ads" })
    assert.equal(second.skill, null)
    assert.equal(second.injection, "")
    assert.notEqual(second.layer, "skip")
    const stateDir = path.join(root, "state")
    const files = fs.readdirSync(stateDir).filter((name) => name.endsWith(".json"))
    assert.equal(files.length, 1)
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, files[0]), "utf8"))
    assert.equal(Object.prototype.hasOwnProperty.call(state.injected, "banner-design"), false)
    assert.ok(state.injected["banner-copy"])
  } finally {
    cleanup(root)
  }
})

test("embedding failure falls back to lexical", async () => {
  const { root } = makeFixture()
  let running = null
  try {
    running = await startServer(embedHandlerFor([1, 0, 0, 0]))
    const url = running.url
    await closeServer(running.server)
    running = null
    const config = routingConfig(root, {
      embedding: {
        enabled: true,
        baseUrl: url,
        cacheDir: path.join(root, "cache"),
        timeoutMs: 400,
        fallbackToLexical: true,
      },
    })
    const started = Date.now()
    const result = await core.route({
      prompt: "design banner promosi",
      cwd: root,
      sessionId: "fallback-1",
      format: "json",
      config,
      includeGlobal: false,
    })
    const elapsed = Date.now() - started
    assert.equal(result.skill?.id, "banner-design")
    assert.equal(result.layer, "lexical")
    assert.ok(elapsed < 2500, `elapsed ${elapsed}ms`)
  } finally {
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("fallbackToLexical false returns none on embedding failure", async () => {
  const { root } = makeFixture()
  let running = null
  try {
    running = await startServer(embedHandlerFor([1, 0, 0, 0]))
    const url = running.url
    await closeServer(running.server)
    running = null
    const config = routingConfig(root, {
      embedding: {
        enabled: true,
        baseUrl: url,
        cacheDir: path.join(root, "cache"),
        timeoutMs: 400,
        fallbackToLexical: false,
      },
    })
    const result = await core.route({
      prompt: "design banner promosi",
      cwd: root,
      sessionId: "fallback-2",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.skill, null)
    assert.equal(result.injection, "")
    assert.equal(result.layer, "embedding")
  } finally {
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("embedding medium tier injects a hint and records dedupe", async () => {
  const { root } = makeFixture()
  let running = null
  try {
    running = await startServer(embedHandlerFor(MEDIUM_PROMPT_VECTOR))
    const config = routingConfig(root, {
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    const opts = {
      prompt: "design promo material for the launch",
      cwd: root,
      sessionId: "medium-1",
      format: "json",
      config,
      includeGlobal: false,
    }
    const first = await core.route(opts)
    assert.equal(first.confidence, "medium")
    assert.equal(first.layer, "embedding")
    assert.equal(first.skill?.id, "banner-design")
    assert.match(first.injection, /^<suggested_skill name="banner-design"/)
    assert.ok(first.injection.endsWith("</suggested_skill>"))
    assert.ok(!first.injection.includes("Follow the banner design steps."))
    const second = await core.route(opts)
    assert.equal(second.skill, null)
    assert.equal(second.injection, "")
    assert.equal(second.layer, "skip")
    assert.equal(running.requests.length, 2)
  } finally {
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("embedding high tier wins over lexical", async () => {
  const { root } = makeFixture()
  let running = null
  try {
    running = await startServer(embedHandlerFor([1, 0, 0, 0]))
    const config = routingConfig(root, {
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    const result = await core.route({
      prompt: "design banner campaign",
      cwd: root,
      sessionId: "high-1",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.confidence, "high")
    assert.equal(result.layer, "embedding")
    assert.ok(result.injection.startsWith('<auto_selected_skill name="banner-design"'))
    assert.ok(result.injection.includes("Follow the banner design steps."))
  } finally {
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("maxSkills multi-pick falls back to default floor when thresholds are omitted", async () => {
  const { root } = makeFixture()
  let running = null
  try {
    // High confidence with a runner-up at cosine 0.10: the omitted highThreshold
    // must resolve to the default floor so the runner-up is not injected.
    const vector = [0.9, 0.1, Math.sqrt(1 - 0.9 * 0.9 - 0.1 * 0.1), 0]
    running = await startServer(embedHandlerFor(vector))
    const config = {
      extraSkillDirs: [path.join(root, "skills")],
      disabledSkills: [...core.DEFAULT_CONFIG.disabledSkills],
      stateDir: path.join(root, "state"),
      maxSkills: 2,
      embedding: {
        enabled: true,
        baseUrl: running.url,
        model: "mock",
        cacheDir: path.join(root, "cache"),
      },
    }
    const result = await core.route({
      prompt: "design promo material for the launch",
      cwd: root,
      sessionId: "floor-1",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.confidence, "high")
    assert.equal(result.layer, "embedding")
    assert.equal(result.skill?.id, "banner-design")
    assert.equal(result.skills.length, 1)
    assert.ok(!result.injection.includes("banner-copy"))
  } finally {
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("ambiguous candidates with local llm tie-breaker and no api key", async () => {
  const { root } = makeFixture()
  let running = null
  const prevKey = process.env.SKILLS_AUTO_TEST_UNSET_KEY
  delete process.env.SKILLS_AUTO_TEST_UNSET_KEY
  try {
    running = await startServer((body, req, res) => {
      sendJson(res, 200, {
        choices: [{ message: { content: JSON.stringify({ skill: "banner-design" }) } }],
      })
    })
    const config = routingConfig(root, {
      threshold: 0.5,
      llm: {
        enabled: true,
        baseUrl: running.url,
        model: "mock",
        apiKeyEnv: "SKILLS_AUTO_TEST_UNSET_KEY",
      },
    })
    const result = await core.route({
      prompt: "social media",
      cwd: root,
      sessionId: "llm-1",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.skill?.id, "banner-design")
    assert.equal(running.requests.length, 1)
    const captured = running.requests[0]
    assert.equal(captured.url, "/chat/completions")
    assert.equal(captured.body.model, "mock")
    assert.equal(captured.headers.authorization, undefined)

    const remoteConfig = routingConfig(root, {
      threshold: 0.5,
      stateDir: path.join(root, "state-remote"),
      llm: {
        enabled: true,
        baseUrl: "http://example.invalid",
        model: "mock",
        apiKeyEnv: "SKILLS_AUTO_TEST_UNSET_KEY",
      },
    })
    const remote = await core.route({
      prompt: "social media",
      cwd: root,
      sessionId: "llm-2",
      format: "json",
      config: remoteConfig,
      includeGlobal: false,
    })
    assert.equal(remote.skill, null)
    assert.equal(running.requests.length, 1)

    const { llmRoute } = await import("../lib/llm.mjs")
    let calls = 0
    const pick = await llmRoute({
      prompt: "social media",
      candidates: [{ skill: { id: "banner-copy", name: "banner-copy", description: "copy" } }],
      llm: {
        enabled: true,
        baseUrl: "http://example.invalid",
        model: "mock",
        apiKeyEnv: "SKILLS_AUTO_TEST_UNSET_KEY",
      },
      env: {},
      fetchImpl: async () => {
        calls += 1
        throw new Error("fetch should not be called")
      },
    })
    assert.equal(pick, "unavailable")
    assert.equal(calls, 0)
  } finally {
    if (prevKey !== undefined) process.env.SKILLS_AUTO_TEST_UNSET_KEY = prevKey
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("SessionStart resets state using workspacePaths", async () => {
  const { root, skillsDir } = makeFixture()
  const configPath = path.join(root, "config.json")
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      extraSkillDirs: [skillsDir],
      stateDir: path.join(root, "state"),
      llm: { enabled: false },
      embedding: { enabled: false },
    }),
  )
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  const prevStateDir = process.env.SKILLS_AUTO_STATE_DIR
  process.env.SKILLS_AUTO_CONFIG = configPath
  delete process.env.SKILLS_AUTO_STATE_DIR

  const capture = async (input) => {
    const chunks = []
    const origWrite = process.stdout.write.bind(process.stdout)
    const origRead = fs.readFileSync
    fs.readFileSync = (fd, ...rest) => (fd === 0 ? JSON.stringify(input) : origRead(fd, ...rest))
    process.stdout.write = (chunk, ...args) => {
      // Node's test runner also sends binary control frames over stdout.
      if (typeof chunk !== "string") return origWrite(chunk, ...args)
      chunks.push(chunk)
      return true
    }
    try {
      await core.routeFromStdin({ format: "claude", home: root })
    } finally {
      process.stdout.write = origWrite
      fs.readFileSync = origRead
    }
    return chunks.join("")
  }

  try {
    const stateDir = path.join(root, "state")
    const withSession = (prompt) => ({
      hook_event_name: "UserPromptSubmit",
      session_id: "ag-1",
      workspacePaths: [root],
      prompt,
    })

    const first = await capture(withSession("bikin banner promosi"))
    assert.match(first, /banner-design/)
    const filesAfterPrompt = fs.readdirSync(stateDir).filter((name) => name.endsWith(".json"))
    assert.equal(filesAfterPrompt.length, 1)
    const stateBefore = JSON.parse(fs.readFileSync(path.join(stateDir, filesAfterPrompt[0]), "utf8"))
    assert.ok(stateBefore.injected["banner-design"])
    assert.ok(stateBefore.lastPromptHash)

    const resetOut = await capture({
      hook_event_name: "SessionStart",
      session_id: "ag-1",
      workspacePaths: [root],
    })
    assert.equal(resetOut, "")

    const second = await capture(withSession("bikin banner promosi"))
    assert.match(second, /banner-design/)

    // Without a session id, the state key is derived from the cwd. SessionStart
    // must resolve that cwd from workspacePaths[0] for the reset to hit it.
    const cwdScoped = {
      hook_event_name: "UserPromptSubmit",
      workspacePaths: [root],
      prompt: "bikin banner promosi",
    }
    const cwdFirst = await capture(cwdScoped)
    assert.match(cwdFirst, /banner-design/)
    const cwdReset = await capture({ hook_event_name: "SessionStart", workspacePaths: [root] })
    assert.equal(cwdReset, "")
    const cwdSecond = await capture(cwdScoped)
    assert.match(cwdSecond, /banner-design/)
  } finally {
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    if (prevStateDir === undefined) delete process.env.SKILLS_AUTO_STATE_DIR
    else process.env.SKILLS_AUTO_STATE_DIR = prevStateDir
    cleanup(root)
  }
})

test("list and route CLI work when invoked through a symlinked bin", () => {
  const { root, skillsDir } = makeFixture()
  try {
    const configPath = path.join(root, "config.json")
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        extraSkillDirs: [skillsDir],
        stateDir: path.join(root, "state"),
        llm: { enabled: false },
        embedding: { enabled: false },
      }),
    )
    const linkDir = path.join(root, "link")
    fs.mkdirSync(linkDir, { recursive: true })
    const link = path.join(linkDir, "skills-route")
    fs.symlinkSync(BIN_PATH, link)
    const env = { ...process.env, SKILLS_AUTO_CONFIG: configPath, HOME: root }

    const listOut = execFileSync(process.execPath, [link, "list", "--cwd", root, "--no-global"], {
      env,
      encoding: "utf8",
    })
    assert.ok(listOut.includes("banner-design"), listOut)

    const routeOut = execFileSync(
      process.execPath,
      [
        link,
        "route",
        "--prompt",
        "bikin banner promosi",
        "--format",
        "json",
        "--cwd",
        root,
        "--no-global",
        "--state-dir",
        path.join(root, "cli-state"),
      ],
      { env, encoding: "utf8" },
    )
    const parsed = JSON.parse(routeOut)
    assert.equal(parsed.skill, "banner-design")
    assert.deepEqual(Object.keys(parsed), ["skill", "skills", "injection", "scores"])
  } finally {
    cleanup(root)
  }
})

test("CLI reset removes the state file inside configured stateDir", () => {
  const { root, skillsDir } = makeFixture()
  try {
    const stateDir = path.join(root, "state")
    const configPath = path.join(root, "config.json")
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        extraSkillDirs: [skillsDir],
        stateDir,
        llm: { enabled: false },
        embedding: { enabled: false },
      }),
    )
    const env = { ...process.env, SKILLS_AUTO_CONFIG: configPath, HOME: root }
    delete env.SKILLS_AUTO_STATE_DIR

    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        "route",
        "--prompt",
        "bikin banner promosi",
        "--format",
        "json",
        "--cwd",
        root,
        "--no-global",
        "--session",
        "cli-reset-1",
      ],
      { env, encoding: "utf8" },
    )
    const stateFiles = () => fs.readdirSync(stateDir).filter((name) => name.endsWith(".json"))
    assert.equal(stateFiles().length, 1)

    execFileSync(
      process.execPath,
      [BIN_PATH, "reset", "--session", "cli-reset-1", "--cwd", root],
      { env, encoding: "utf8" },
    )
    assert.equal(stateFiles().length, 0)
  } finally {
    cleanup(root)
  }
})

test("state pruning runs on write", async () => {
  const { root } = makeFixture()
  try {
    const stateDir = path.join(root, "state")
    fs.mkdirSync(stateDir, { recursive: true })
    const staleFile = path.join(stateDir, "stale.json")
    fs.writeFileSync(staleFile, JSON.stringify({ injected: {} }))
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    fs.utimesSync(staleFile, eightDaysAgo, eightDaysAgo)
    const config = routingConfig(root)
    const result = await core.route({
      prompt: "bikin banner promosi",
      cwd: root,
      sessionId: "prune-1",
      config,
      includeGlobal: false,
    })
    assert.equal(result.skill?.id, "banner-design")
    assert.equal(fs.existsSync(staleFile), false)
    const current = fs.readdirSync(stateDir).filter((name) => name.endsWith(".json"))
    assert.equal(current.length, 1)
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, current[0]), "utf8"))
    assert.ok(state.lastPromptHash)
  } finally {
    cleanup(root)
  }
})

function writeFileTree(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function makeSwitcherFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-switcher-"))
  const home = path.join(root, "home")
  const dataDir = path.join(root, "data")
  const stateDir = path.join(root, "state")
  const configPath = path.join(root, "config.json")
  writeFileTree(
    configPath,
    JSON.stringify({
      stateDir,
      llm: { enabled: false },
      embedding: { enabled: false },
      switcher: { enabled: true, dataDir },
    }),
  )
  return { root, home, dataDir, stateDir, configPath }
}

async function captureRouteStdin(input, { format = "antigravity", home }) {
  const chunks = []
  const origWrite = process.stdout.write.bind(process.stdout)
  const origRead = fs.readFileSync
  fs.readFileSync = (fd, ...rest) => (fd === 0 ? JSON.stringify(input) : origRead(fd, ...rest))
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk))
    return true
  }
  try {
    await core.routeFromStdin({ format, home })
  } finally {
    process.stdout.write = origWrite
    fs.readFileSync = origRead
  }
  return chunks.join("")
}

test("embedding medium close margin uses LLM tie-breaker", async () => {
  const { root } = makeFixture()
  let running = null
  const prevKey = process.env.SKILLS_AUTO_TEST_UNSET_KEY
  delete process.env.SKILLS_AUTO_TEST_UNSET_KEY
  try {
    const promptVector = [0.6, 0.55, Math.sqrt(1 - 0.6 * 0.6 - 0.55 * 0.55), 0]
    const embed = embedHandlerFor(promptVector)
    running = await startServer((body, req, res) => {
      if (req.url === "/api/embed") {
        embed(body, req, res)
        return
      }
      sendJson(res, 200, {
        choices: [{ message: { content: JSON.stringify({ skill: "banner-copy" }) } }],
      })
    })
    const config = routingConfig(root, {
      embedding: {
        enabled: true,
        baseUrl: running.url,
        cacheDir: path.join(root, "cache"),
        highThreshold: 0.9,
        mediumThreshold: 0.5,
        margin: 0.06,
        mediumMargin: 0.03,
      },
      llm: {
        enabled: true,
        baseUrl: running.url,
        model: "mock",
        apiKeyEnv: "SKILLS_AUTO_TEST_UNSET_KEY",
      },
    })
    const result = await core.route({
      prompt: "design promo material for the launch",
      cwd: root,
      sessionId: "emb-llm-1",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.layer, "embedding")
    assert.equal(result.confidence, "medium")
    assert.equal(result.skill?.id, "banner-copy")
    const llmRequests = running.requests.filter((entry) => entry.url === "/chat/completions")
    assert.equal(llmRequests.length, 1)
  } finally {
    if (prevKey !== undefined) process.env.SKILLS_AUTO_TEST_UNSET_KEY = prevKey
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("embedding medium keeps top and traces LLM abstention separately from failure", async () => {
  const { status } = await import("../lib/trace.mjs")
  const { root } = makeFixture()
  let running = null
  const prevKey = process.env.SKILLS_AUTO_TEST_UNSET_KEY
  delete process.env.SKILLS_AUTO_TEST_UNSET_KEY
  try {
    const promptVector = [0.6, 0.55, Math.sqrt(1 - 0.6 * 0.6 - 0.55 * 0.55), 0]
    const embed = embedHandlerFor(promptVector)
    running = await startServer((body, req, res) => {
      if (req.url === "/api/embed") {
        embed(body, req, res)
        return
      }
      sendJson(res, 200, {
        choices: [{ message: { content: JSON.stringify({ skill: null }) } }],
      })
    })
    const embedding = {
      enabled: true,
      baseUrl: running.url,
      cacheDir: path.join(root, "cache"),
      highThreshold: 0.9,
      mediumThreshold: 0.5,
      margin: 0.06,
      mediumMargin: 0.03,
    }
    const llmConfig = routingConfig(root, {
      embedding,
      llm: {
        enabled: true,
        baseUrl: running.url,
        model: "mock",
        apiKeyEnv: "SKILLS_AUTO_TEST_UNSET_KEY",
      },
    })
    const declined = await core.route({
      prompt: "design promo material for the launch",
      cwd: root,
      sessionId: "emb-llm-2",
      format: "json",
      config: llmConfig,
      includeGlobal: false,
    })
    assert.equal(declined.layer, "embedding")
    assert.equal(declined.confidence, "medium")
    assert.equal(declined.skill?.id, "banner-design")
    assert.match(status({ config: llmConfig }), /llm=abstain/)
    const failedConfig = { ...llmConfig, stateDir: path.join(root, "state-failed"),
      llm: { ...llmConfig.llm, baseUrl: "http://127.0.0.1:1" } }
    const failed = await core.route({ prompt: "design promo material for the launch", cwd: root,
      sessionId: "emb-llm-failed", config: failedConfig, includeGlobal: false })
    assert.equal(failed.skill?.id, "banner-design")
    assert.equal(failed.confidence, "medium")
    assert.match(status({ config: failedConfig }), /llm=failed/)
    assert.equal(
      running.requests.filter((entry) => entry.url === "/chat/completions").length,
      1,
    )

    const offConfig = routingConfig(root, {
      embedding,
      stateDir: path.join(root, "state-off"),
      llm: { enabled: false },
    })
    const off = await core.route({
      prompt: "design promo material for the launch",
      cwd: root,
      sessionId: "emb-llm-3",
      format: "json",
      config: offConfig,
      includeGlobal: false,
    })
    assert.equal(off.layer, "embedding")
    assert.equal(off.confidence, "medium")
    assert.equal(off.skill?.id, "banner-design")
    assert.equal(
      running.requests.filter((entry) => entry.url === "/chat/completions").length,
      1,
    )
  } finally {
    if (prevKey !== undefined) process.env.SKILLS_AUTO_TEST_UNSET_KEY = prevKey
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("disabled enable-subagent emission records trackedOnDemand", async () => {
  const { root } = makeFixture()
  const home = path.join(root, "home")
  const plugins = path.join(home, ".gemini", "config", "plugins")
  const dataDir = path.join(root, "data")
  try {
    writeFileTree(
      path.join(home, ".gemini", "config", "config.json"),
      JSON.stringify({ plugins: { alpha: { enabled: false }, beta: { enabled: false } } }),
    )
    writeFileTree(
      path.join(plugins, "alpha", "skills", "alpha-skill", "SKILL.md"),
      "---\nname: alpha-skill\ndescription: Alpha plugin skill for alpha workloads.\n---\n\nAlpha body.\n",
    )
    writeFileTree(path.join(plugins, "alpha", "mcp.json"), "{}")
    writeFileTree(
      path.join(plugins, "beta", "skills", "beta-skill", "SKILL.md"),
      "---\nname: beta-skill\ndescription: Beta plugin skill for beta workloads.\n---\n\nBeta body.\n",
    )
    const config = routingConfig(root, { switcher: { enabled: true, dataDir } })
    const alphaResult = await core.route({
      prompt: "pakai /alpha-skill",
      cwd: root,
      home,
      sessionId: "tracked-alpha",
      config,
      includeGlobal: true,
    })
    assert.ok(alphaResult.injection.includes("<auto_switch_plugin"), alphaResult.injection)
    const usage = JSON.parse(fs.readFileSync(path.join(dataDir, "usage.json"), "utf8"))
    assert.ok(usage.trackedOnDemand.alpha, "alpha should be tracked on demand")
    assert.equal(typeof usage.trackedOnDemand.alpha.firstSeen, "number")
    assert.equal(typeof usage.trackedOnDemand.alpha.lastUsed, "number")

    const betaResult = await core.route({
      prompt: "pakai /beta-skill",
      cwd: root,
      home,
      sessionId: "tracked-beta",
      config,
      includeGlobal: true,
    })
    assert.ok(betaResult.injection.includes("<auto_selected_skill"), betaResult.injection)
    const usageAfter = JSON.parse(fs.readFileSync(path.join(dataDir, "usage.json"), "utf8"))
    assert.equal(usageAfter.trackedOnDemand.beta, undefined)
  } finally {
    cleanup(root)
  }
})

test("disabled enable-subagent medium embedding hit emits a non-actionable hint without tracking", async () => {
  const { root, skillsDir } = makeFixture()
  const home = path.join(root, "home")
  const dataDir = path.join(root, "data")
  const plugins = path.join(home, ".gemini", "config", "plugins")
  const BODY = "GAMMA_BODY_MARKER"
  let running = null
  try {
    writeFileTree(
      path.join(home, ".gemini", "config", "config.json"),
      JSON.stringify({ plugins: { gamma: { enabled: false } } }),
    )
    writeFileTree(
      path.join(plugins, "gamma", "skills", "gamma-skill", "SKILL.md"),
      `---\nname: gamma-skill\ndescription: Gamma release checklist for deployments\n---\n\n${BODY}\n`,
    )
    writeFileTree(path.join(plugins, "gamma", "mcp.json"), "{}")
    writeFileTree(
      path.join(skillsDir, "delta-skill", "SKILL.md"),
      "---\nname: delta-skill\ndescription: Delta expense review notes\n---\n\nDelta body.\n",
    )
    const promptVector = [0.58, 0.54, Math.sqrt(1 - 0.58 * 0.58 - 0.54 * 0.54), 0]
    running = await startServer((body, req, res) => {
      const inputs = Array.isArray(body?.input) ? body.input : [body?.input]
      const embeddings = inputs.map((text) => {
        const value = String(text)
        if (value.startsWith("gamma-skill\n")) return [1, 0, 0, 0]
        if (value.startsWith("delta-skill\n")) return [0, 1, 0, 0]
        if (value === "summarize quarterly greenhouse metrics") return promptVector
        return [0, 0, 0, 1]
      })
      sendJson(res, 200, { model: body?.model, embeddings })
    })
    const config = routingConfig(root, {
      switcher: { enabled: true, dataDir },
      embedding: {
        enabled: true,
        baseUrl: running.url,
        cacheDir: path.join(root, "cache"),
        highThreshold: 0.62,
        mediumThreshold: 0.5,
        margin: 0.06,
        mediumMargin: 0.03,
      },
    })
    const result = await core.route({
      prompt: "summarize quarterly greenhouse metrics",
      cwd: root,
      home,
      sessionId: "gamma-medium-1",
      format: "json",
      config,
      includeGlobal: true,
    })
    assert.equal(result.confidence, "medium")
    assert.equal(result.skill?.id, "gamma-skill")
    assert.ok(result.injection.includes("<suggested_skill"), result.injection)
    assert.ok(result.injection.includes('plugin="gamma"'), result.injection)
    assert.ok(result.injection.includes('mode="enable-subagent"'), result.injection)
    assert.ok(result.injection.includes('confidence="medium"'), result.injection)
    assert.equal(result.injection.includes("<auto_switch_plugin"), false)
    assert.equal(result.injection.includes("agy plugin enable"), false)
    assert.equal(result.injection.includes("BypassSandbox"), false)
    assert.equal(result.injection.replaceAll('mode="enable-subagent"', "").includes("subagent"), false)
    assert.equal(result.injection.includes("Delegate"), false)
    assert.equal(result.injection.includes(BODY), false)
    assert.equal(fs.existsSync(path.join(dataDir, "usage.json")), false)
  } finally {
    await closeServer(running?.server)
    cleanup(root)
  }
})

test("routeFromStdin SessionStart emits switcher alert on antigravity", async () => {
  const f = makeSwitcherFixture()
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  const prevStateDir = process.env.SKILLS_AUTO_STATE_DIR
  process.env.SKILLS_AUTO_CONFIG = f.configPath
  delete process.env.SKILLS_AUTO_STATE_DIR
  try {
    writeFileTree(
      path.join(f.home, ".gemini", "config", "config.json"),
      JSON.stringify({ plugins: { alpha: { enabled: true } } }),
    )
    writeFileTree(
      path.join(f.home, ".gemini", "config", "plugins", "alpha", "skills", "alpha-skill", "SKILL.md"),
      "---\nname: alpha-skill\ndescription: Alpha plugin skill for alpha workloads.\n---\n\nAlpha body.\n",
    )
    const now = Date.now()
    writeFileTree(
      path.join(f.dataDir, "usage.json"),
      JSON.stringify({
        version: 1,
        cursors: {},
        plugins: { alpha: { firstSeen: now - 3600000, lastUsed: now - 40 * 60000, uses: 1 } },
        trackedOnDemand: { alpha: { firstSeen: now - 3600000, lastUsed: now - 40 * 60000 } },
      }),
    )
    const staleState = stateFilePath(f.stateDir, sessionKey({ sessionId: "", cwd: f.root }))
    writeFileTree(staleState, JSON.stringify({ injected: {} }))

    const out = await captureRouteStdin(
      { hook_event_name: "SessionStart", workspacePaths: [f.root] },
      { format: "antigravity", home: f.home },
    )
    const parsed = JSON.parse(out)
    const message = parsed.injectSteps[0].systemMessage.systemMessage
    assert.ok(message.includes("[forgotten-on-demand]"), message)
    assert.ok(message.includes("/switch-reset"), message)
    assert.equal(fs.existsSync(staleState), false)
  } finally {
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    if (prevStateDir === undefined) delete process.env.SKILLS_AUTO_STATE_DIR
    else process.env.SKILLS_AUTO_STATE_DIR = prevStateDir
    cleanup(f.root)
  }
})

test("routeFromStdin SessionStart stays silent when clean", async () => {
  const f = makeSwitcherFixture()
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  process.env.SKILLS_AUTO_CONFIG = f.configPath
  try {
    const out = await captureRouteStdin(
      { hook_event_name: "SessionStart", workspacePaths: [f.root] },
      { format: "antigravity", home: f.home },
    )
    assert.equal(out, "{}")
  } finally {
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    cleanup(f.root)
  }
})

test("routeFromStdin Stop writes empty object and updates cursor", async () => {
  const f = makeSwitcherFixture()
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  process.env.SKILLS_AUTO_CONFIG = f.configPath
  try {
    const transcript = path.join(f.home, ".gemini", "antigravity", "conversations", "c.jsonl")
    const line = '{"type":"tool_call","name":"read_file","input":{"path":"/plugins/alpha/SKILL.md"}}\n'
    writeFileTree(transcript, line)
    const out = await captureRouteStdin(
      {
        hook_event_name: "Stop",
        transcriptPath: transcript,
        session_id: "s1",
        workspacePaths: [f.root],
      },
      { format: "antigravity", home: f.home },
    )
    assert.equal(out, "{}")
    const usage = JSON.parse(fs.readFileSync(path.join(f.dataDir, "usage.json"), "utf8"))
    const cursors = Object.values(usage.cursors)
    assert.equal(cursors.length, 1)
    assert.equal(cursors[0].offset, Buffer.byteLength(line))
    assert.equal(typeof usage.plugins.alpha.lastUsed, "number")
  } finally {
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    cleanup(f.root)
  }
})

test("routeFromStdin Stop rejects transcript traversal", async () => {
  const f = makeSwitcherFixture()
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  process.env.SKILLS_AUTO_CONFIG = f.configPath
  try {
    const out = await captureRouteStdin(
      {
        hook_event_name: "Stop",
        transcriptPath: "../../etc/passwd",
        session_id: "s2",
        workspacePaths: [f.root],
      },
      { format: "antigravity", home: f.home },
    )
    assert.equal(out, "{}")
    assert.equal(fs.existsSync(path.join(f.dataDir, "usage.json")), false)
  } finally {
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    cleanup(f.root)
  }
})

test("routeFromStdin Stop fails open on corrupt usage", async () => {
  const f = makeSwitcherFixture()
  const prevConfig = process.env.SKILLS_AUTO_CONFIG
  process.env.SKILLS_AUTO_CONFIG = f.configPath
  try {
    const transcript = path.join(f.home, ".gemini", "antigravity", "conversations", "d.jsonl")
    const line = '{"type":"tool_call","name":"read_file","input":{"path":"/plugins/alpha/SKILL.md"}}\n'
    writeFileTree(transcript, line)
    writeFileTree(path.join(f.dataDir, "usage.json"), "{not json")
    const out = await captureRouteStdin(
      {
        hook_event_name: "Stop",
        transcriptPath: transcript,
        session_id: "s3",
        workspacePaths: [f.root],
      },
      { format: "antigravity", home: f.home },
    )
    assert.equal(out, "{}")
  } finally {
    if (prevConfig === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prevConfig
    cleanup(f.root)
  }
})

test("scan CLI prints markdown audit report", () => {
  const f = makeSwitcherFixture()
  try {
    writeFileTree(
      path.join(f.home, ".gemini", "config", "config.json"),
      JSON.stringify({ plugins: { alpha: { enabled: true } } }),
    )
    writeFileTree(
      path.join(f.home, ".gemini", "config", "plugins", "alpha", "skills", "alpha-skill", "SKILL.md"),
      "---\nname: alpha-skill\ndescription: Alpha plugin skill for alpha workloads.\n---\n\nAlpha body.\n",
    )
    writeFileTree(f.configPath, JSON.stringify({ switcher: { thresholdTokens: 800 } }))
    const env = { ...process.env, HOME: f.home, SKILLS_AUTO_CONFIG: f.configPath }
    delete env.SKILLS_AUTO_DATA_DIR
    const stdout = execFileSync(process.execPath, [BIN_PATH, "scan"], { env, encoding: "utf8" })
    assert.ok(stdout.includes("| Plugin | Enabled | Mode | Tokens | Skills |"), stdout)
    assert.ok(stdout.includes("| Total |"), stdout)
    assert.ok(stdout.includes("| alpha | yes | direct-read |"), stdout)

    const unknown = spawnSync(process.execPath, [BIN_PATH, "scan", "--nope"], { env, encoding: "utf8" })
    assert.equal(unknown.status, 2)
    assert.ok(
      unknown.stderr.includes('skills-route: unknown option "--nope" for scan'),
      unknown.stderr,
    )
  } finally {
    cleanup(f.root)
  }
})

test("package.json includes scan script", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  assert.equal(pkg.scripts.scan, "node bin/skills-route.mjs scan")
})

function makeHybridFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-hybrid-"))
  const skillsDir = path.join(root, "skills")
  const writeSkill = (id, description, body) => {
    const dir = path.join(skillsDir, id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, "SKILL.md"),
      `---\nname: ${id}\ndescription: ${description}\n---\n\n${body}\n`,
    )
  }
  writeSkill("semgrep", "Scan source code with semgrep static analysis rules", "Run semgrep scans.")
  writeSkill("semgrep-rule-creator", "Create custom semgrep rules for static analysis", "Author semgrep rules.")
  writeSkill("banner-design", "Design banners for social media and print", "Follow banner steps.")
  writeSkill("canva-instagram-post", "Create canva instagram post graphics", "Make canva posts.")
  return { root, skillsDir }
}

function hybridEmbedServer(vectors, promptVector) {
  return startServer((body, req, res) => {
    if (req.url === "/api/embed") {
      const inputs = Array.isArray(body?.input) ? body.input : [body?.input]
      const embeddings = inputs.map((text) => {
        const value = String(text)
        for (const [id, vec] of Object.entries(vectors)) {
          if (value.startsWith(`${id}\n`)) return vec
        }
        return promptVector
      })
      sendJson(res, 200, { model: body?.model, embeddings })
      return
    }
    if (req.url === "/chat/completions") {
      sendJson(res, 200, { choices: [{ message: { content: "{\"skill\":null}" } }] })
      return
    }
    sendJson(res, 404, {})
  })
}

function seedInjected(root, sessionId, injected) {
  const dir = path.join(root, "state")
  fs.mkdirSync(dir, { recursive: true })
  const file = stateFilePath(dir, sessionKey({ sessionId, cwd: root }))
  fs.writeFileSync(file, JSON.stringify({ injected, updatedAt: Date.now() }))
}

async function withHybrid(fn) {
  const { root } = makeHybridFixture()
  let running = null
  try {
    return await fn({ root, setServer: (value) => (running = value) })
  } finally {
    await closeServer(running?.server)
    cleanup(root)
  }
}

const ORTHO = [0, 0, 0, 1]

test("embedding none falls through to lexical when fallbackToLexical is enabled", async () => {
  await withHybrid(async ({ root, setServer }) => {
    const running = await hybridEmbedServer(
      {
        semgrep: [1, 0, 0, 0],
        "semgrep-rule-creator": [0, 1, 0, 0],
        "banner-design": [0, 0, 1, 0],
        "canva-instagram-post": [0.6, 0.8, 0, 0],
      },
      ORTHO,
    )
    setServer(running)
    const config = routingConfig(root, {
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    const result = await core.route({
      prompt: "semgrep rule creator",
      cwd: root,
      sessionId: "hybrid-none-1",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.layer, "lexical")
    assert.equal(result.confidence, "high")
    assert.equal(result.skill?.id, "semgrep-rule-creator")
  })
})

test("embedding none returns none when fallbackToLexical is false", async () => {
  await withHybrid(async ({ root, setServer }) => {
    const running = await hybridEmbedServer(
      {
        semgrep: [1, 0, 0, 0],
        "semgrep-rule-creator": [0, 1, 0, 0],
        "banner-design": [0, 0, 1, 0],
        "canva-instagram-post": [0.6, 0.8, 0, 0],
      },
      ORTHO,
    )
    setServer(running)
    const config = routingConfig(root, {
      embedding: {
        enabled: true,
        fallbackToLexical: false,
        baseUrl: running.url,
        cacheDir: path.join(root, "cache"),
      },
    })
    const result = await core.route({
      prompt: "semgrep rule creator",
      cwd: root,
      sessionId: "hybrid-none-2",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.layer, "embedding")
    assert.equal(result.confidence, "none")
    assert.equal(result.skill, null)
    assert.equal(result.injection, "")
  })
})

test("embedding medium wrong sibling yields to an unambiguous lexical winner", async () => {
  const cases = [
    {
      sessionId: "hybrid-med-1",
      llmEnabled: false,
      prompt: "semgrep rule creator",
      expected: "semgrep-rule-creator",
      vectors: {
        semgrep: [1, 0, 0, 0],
        "semgrep-rule-creator": [0, 1, 0, 0],
        "banner-design": ORTHO,
        "canva-instagram-post": ORTHO,
      },
    },
    {
      sessionId: "hybrid-med-2",
      llmEnabled: true,
      prompt: "design a wide banner for a storefront",
      expected: "banner-design",
      vectors: {
        semgrep: ORTHO,
        "semgrep-rule-creator": ORTHO,
        "banner-design": [0, 1, 0, 0],
        "canva-instagram-post": [1, 0, 0, 0],
      },
    },
  ]
  for (const item of cases) {
    await withHybrid(async ({ root, setServer }) => {
      const running = await hybridEmbedServer(item.vectors, MEDIUM_PROMPT_VECTOR)
      setServer(running)
      const config = routingConfig(root, {
        embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
        llm: { enabled: item.llmEnabled, baseUrl: running.url, model: "mock" },
      })
      const result = await core.route({
        prompt: item.prompt,
        cwd: root,
        sessionId: item.sessionId,
        format: "json",
        config,
        includeGlobal: false,
      })
      assert.equal(result.layer, "lexical", item.prompt)
      assert.equal(result.confidence, "high", item.prompt)
      assert.equal(result.skill?.id, item.expected, item.prompt)
      const llmRequests = running.requests.filter((entry) => entry.url === "/chat/completions")
      assert.equal(llmRequests.length, 0, item.prompt)
    })
  }
})

test("embedding medium keeps embedding flow when lexical is ambiguous", async () => {
  await withHybrid(async ({ root, setServer }) => {
    const running = await hybridEmbedServer(
      {
        semgrep: [0, 1, 0, 0],
        "semgrep-rule-creator": [1, 0, 0, 0],
        "banner-design": ORTHO,
        "canva-instagram-post": ORTHO,
      },
      MEDIUM_PROMPT_VECTOR,
    )
    setServer(running)
    const config = routingConfig(root, {
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    const result = await core.route({
      // Both semgrep fixtures score equally here, so the lexical layer stays ambiguous.
      prompt: "semgrep static analysis",
      cwd: root,
      sessionId: "hybrid-med-3",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.layer, "embedding")
    assert.equal(result.confidence, "medium")
    assert.equal(result.skill?.id, "semgrep-rule-creator")
  })
})

test("embedding medium keeps embedding flow when fallbackToLexical is false", async () => {
  await withHybrid(async ({ root, setServer }) => {
    const running = await hybridEmbedServer(
      {
        semgrep: [1, 0, 0, 0],
        "semgrep-rule-creator": [0, 1, 0, 0],
        "banner-design": ORTHO,
        "canva-instagram-post": ORTHO,
      },
      MEDIUM_PROMPT_VECTOR,
    )
    setServer(running)
    const config = routingConfig(root, {
      embedding: {
        enabled: true,
        fallbackToLexical: false,
        baseUrl: running.url,
        cacheDir: path.join(root, "cache"),
      },
    })
    const result = await core.route({
      prompt: "create semgrep rule",
      cwd: root,
      sessionId: "hybrid-med-4",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.layer, "embedding")
    assert.equal(result.confidence, "medium")
    assert.equal(result.skill?.id, "semgrep")
  })
})

test("embedding medium top injected still injects the lexical winner", async () => {
  await withHybrid(async ({ root, setServer }) => {
    const running = await hybridEmbedServer(
      {
        semgrep: [1, 0, 0, 0],
        "semgrep-rule-creator": [0, 1, 0, 0],
        "banner-design": ORTHO,
        "canva-instagram-post": ORTHO,
      },
      MEDIUM_PROMPT_VECTOR,
    )
    setServer(running)
    seedInjected(root, "hybrid-med-5", { semgrep: Date.now() })
    const config = routingConfig(root, {
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    const result = await core.route({
      prompt: "semgrep rule creator",
      cwd: root,
      sessionId: "hybrid-med-5",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.layer, "lexical")
    assert.equal(result.confidence, "high")
    assert.equal(result.skill?.id, "semgrep-rule-creator")
  })
})

test("embedding medium lexical winner already injected returns lexical none", async () => {
  await withHybrid(async ({ root, setServer }) => {
    const running = await hybridEmbedServer(
      {
        semgrep: [1, 0, 0, 0],
        "semgrep-rule-creator": [0, 1, 0, 0],
        "banner-design": ORTHO,
        "canva-instagram-post": ORTHO,
      },
      MEDIUM_PROMPT_VECTOR,
    )
    setServer(running)
    seedInjected(root, "hybrid-med-6", { "semgrep-rule-creator": Date.now() })
    const config = routingConfig(root, {
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    const result = await core.route({
      prompt: "semgrep rule creator",
      cwd: root,
      sessionId: "hybrid-med-6",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.layer, "lexical")
    assert.equal(result.confidence, "none")
    assert.equal(result.skill, null)
    assert.equal(result.injection, "")
  })
})

test("embedding medium lexical override with maxSkills 2 picks only lexical candidates", async () => {
  await withHybrid(async ({ root, setServer }) => {
    const running = await hybridEmbedServer(
      {
        semgrep: [0, 1, 0, 0],
        "semgrep-rule-creator": ORTHO,
        "banner-design": ORTHO,
        "canva-instagram-post": [1, 0, 0, 0],
      },
      MEDIUM_PROMPT_VECTOR,
    )
    setServer(running)
    const config = routingConfig(root, {
      maxSkills: 2,
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    const result = await core.route({
      prompt: "semgrep rule creator",
      cwd: root,
      sessionId: "hybrid-med-7",
      format: "json",
      config,
      includeGlobal: false,
    })
    assert.equal(result.layer, "lexical")
    assert.equal(result.confidence, "high")
    assert.deepEqual(result.skills.map((skill) => skill.id), ["semgrep-rule-creator", "semgrep"])
  })
})

test("partial config omitting fallbackToLexical defaults to true", async () => {
  await withHybrid(async ({ root, setServer }) => {
    const running = await hybridEmbedServer(
      {
        semgrep: [1, 0, 0, 0],
        "semgrep-rule-creator": [0, 1, 0, 0],
        "banner-design": [0, 0, 1, 0],
        "canva-instagram-post": [0.6, 0.8, 0, 0],
      },
      ORTHO,
    )
    setServer(running)
    const base = routingConfig(root, {
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    })
    const partial = {
      ...base,
      embedding: { enabled: true, baseUrl: running.url, cacheDir: path.join(root, "cache") },
    }
    assert.equal("fallbackToLexical" in partial.embedding, false)
    const result = await core.route({
      prompt: "semgrep rule creator",
      cwd: root,
      sessionId: "hybrid-med-8",
      format: "json",
      config: partial,
      includeGlobal: false,
    })
    assert.equal(result.layer, "lexical")
    assert.equal(result.confidence, "high")
    assert.equal(result.skill?.id, "semgrep-rule-creator")
  })
})

test("antigravity host commands skip before discovery", async () => {
  const { status } = await import("../lib/trace.mjs")
  const { root } = makeFixture()
  try {
    const config = routingConfig(root)
    for (const prompt of ["/compact", "  /COMPACT", "/compact now"]) {
      const sessionId = `hostcmd-${prompt.trim().toLowerCase().replace(/\s+/g, "-")}`
      const result = await core.route({
        prompt,
        cwd: root,
        sessionId,
        config,
        includeGlobal: false,
        host: "antigravity",
      })
      assert.equal(result.layer, "skip", prompt)
      assert.equal(result.confidence, "none", prompt)
      assert.equal(result.injection, "", prompt)
      assert.equal(result.skill, null, prompt)
      assert.match(status({ config, host: "antigravity" }), /reason=host-command/, prompt)
    }
  } finally {
    cleanup(root)
  }
})

test("antigravity slash prompts other than host commands still route", async () => {
  const { status } = await import("../lib/trace.mjs")
  const { root, skillsDir } = makeFixture()
  try {
    writeFileTree(
      path.join(skillsDir, "compact-canary", "SKILL.md"),
      "---\nname: compact-canary\ndescription: Canary skill for the compact routing guard\n---\n\nCanary body.\n",
    )
    const config = routingConfig(root)
    const base = { cwd: root, config, includeGlobal: false, host: "antigravity", format: "json" }
    const canary = await core.route({ ...base, prompt: "/compact-canary status", sessionId: "hostcmd-canary" })
    assert.equal(canary.skill?.id, "compact-canary")
    assert.equal(canary.layer, "exact")
    assert.doesNotMatch(status({ config, host: "antigravity" }), /reason=host-command/)

    const banner = await core.route({ ...base, prompt: "/banner-design", sessionId: "hostcmd-banner" })
    assert.equal(banner.skill?.id, "banner-design")
    assert.equal(banner.layer, "exact")
    assert.doesNotMatch(status({ config, host: "antigravity" }), /reason=host-command/)

    const midSentence = await core.route({
      ...base,
      prompt: "use /compact to shrink context",
      sessionId: "hostcmd-mid",
    })
    assert.notEqual(midSentence.layer, "skip")
    assert.doesNotMatch(status({ config, host: "antigravity" }), /reason=host-command/)
  } finally {
    cleanup(root)
  }
})

test("prototype property host names do not activate the antigravity host-command guard", async () => {
  const { status } = await import("../lib/trace.mjs")
  const { root, skillsDir } = makeFixture()
  try {
    writeFileTree(
      path.join(skillsDir, "compact", "SKILL.md"),
      "---\nname: compact\ndescription: Compact the conversation history into a summary\n---\n\nCompact body.\n",
    )
    const config = routingConfig(root)
    for (const host of ["constructor", "toString"]) {
      const result = await core.route({
        prompt: "/compact",
        cwd: root,
        sessionId: `hostcmd-proto-${host}`,
        config,
        includeGlobal: false,
        host,
      })
      assert.equal(result.layer, "exact", host)
      assert.equal(result.skill?.id, "compact", host)
      assert.ok(result.injection.length > 0, host)
      assert.doesNotMatch(status({ config }), /reason=host-command/, host)
    }
  } finally {
    cleanup(root)
  }
})

test("opencode host does not apply the antigravity host-command guard", async () => {
  const { status } = await import("../lib/trace.mjs")
  const { root, skillsDir } = makeFixture()
  try {
    writeFileTree(
      path.join(skillsDir, "compact", "SKILL.md"),
      "---\nname: compact\ndescription: Compact the conversation history into a summary\n---\n\nCompact body.\n",
    )
    const config = routingConfig(root)
    for (const host of ["opencode", ""]) {
      const result = await core.route({
        prompt: "/compact",
        cwd: root,
        sessionId: `hostcmd-opencode-${host || "default"}`,
        config,
        includeGlobal: false,
        host,
      })
      assert.equal(result.layer, "exact", host)
      assert.equal(result.skill?.id, "compact", host)
      assert.doesNotMatch(status({ config, host }), /reason=host-command/, host)
    }
  } finally {
    cleanup(root)
  }
})
