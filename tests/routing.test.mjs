import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import * as core from "../bin/skills-route.mjs"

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
    assert.equal(pick, undefined)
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
    process.stdout.write = (chunk) => {
      chunks.push(String(chunk))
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
