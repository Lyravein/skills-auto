import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

import { runSetup, resolveConfigPath, defaultRunPull, DEFAULT_EMBED_TIMEOUT_MS } from "../lib/setup.mjs"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const BIN = path.join(ROOT, "bin", "skills-route.mjs")
const LOG_PREFIX = "skills-route setup: "
const DEFAULT_MODEL = "qwen3-embedding:0.6b"
const SMOKE_TEXT = "skills-auto setup smoke test"

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-setup-"))
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // Best-effort cleanup only.
  }
}

function collector() {
  const lines = []
  const log = (line) => {
    lines.push(String(line))
  }
  return { lines, log }
}

function assertPrefixed(lines) {
  for (const line of lines) {
    assert.ok(line.startsWith(LOG_PREFIX), `line is missing the setup prefix: ${line}`)
  }
}

function closedPort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function startOllama({ models = [], embedStatus = 200, embedVector = [0.1, 0.2, 0.3, 0.4] } = {}) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      let body = null
      if (raw) {
        try {
          body = JSON.parse(raw)
        } catch {
          body = raw
        }
      }
      requests.push({ method: req.method, url: req.url, body })
      if (req.method === "GET" && req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ models: models.map((name) => ({ name })) }))
        return
      }
      if (req.method === "POST" && req.url === "/api/embed") {
        res.writeHead(embedStatus, { "content-type": "application/json" })
        res.end(JSON.stringify(embedStatus === 200 ? { embeddings: [embedVector] } : { error: "embed failed" }))
        return
      }
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "not found" }))
    })
  })
  await new Promise((resolve, reject) => {
    server.on("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address()
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    embedRequests: () => requests.filter((entry) => entry.method === "POST" && entry.url === "/api/embed"),
    close: () =>
      new Promise((resolve) => {
        if (typeof server.closeAllConnections === "function") server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { cwd: ROOT, env })
    const out = []
    const err = []
    child.stdout.on("data", (chunk) => out.push(String(chunk)))
    child.stderr.on("data", (chunk) => err.push(String(chunk)))
    child.on("error", reject)
    child.on("close", (status) => resolve({ status, stdout: out.join(""), stderr: err.join("") }))
  })
}

function childEnv() {
  const env = { ...process.env }
  delete env.SKILLS_AUTO_CONFIG
  return env
}

test("resolveConfigPath prefers flag, then env, then package root", () => {
  assert.equal(
    resolveConfigPath({ config: "/tmp/a.json", env: { SKILLS_AUTO_CONFIG: "/tmp/b.json" } }),
    path.resolve("/tmp/a.json"),
  )
  assert.equal(resolveConfigPath({ env: { SKILLS_AUTO_CONFIG: "/tmp/b.json" } }), path.resolve("/tmp/b.json"))
  assert.equal(resolveConfigPath({ env: {} }), path.join(ROOT, "config.json"))
})

test("probe failure leaves config untouched and names ollama serve", async () => {
  const dir = makeTempDir()
  try {
    const port = await closedPort()
    const configPath = path.join(dir, "config.json")
    const log = collector()
    const result = await runSetup({
      configPath,
      baseUrl: `http://127.0.0.1:${port}`,
      probeTimeoutMs: 500,
      log: log.log,
    })
    assert.equal(result.ok, false)
    assert.equal(result.step, "probe")
    assert.equal(result.exitCode, 1)
    assert.equal(fs.existsSync(configPath), false)
    const text = log.lines.join("\n")
    assert.match(text, /ollama serve/)
    assert.match(text, /https:\/\/ollama\.com/)
    assertPrefixed(log.lines)
  } finally {
    removeDir(dir)
  }
})

test("custom model runs through an argument array with shell disabled", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [] })
  try {
    const configPath = path.join(dir, "config.json")
    const canary = path.join(dir, "pwned")
    const calls = []
    const spy = (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return { status: 0 }
    }
    const model = "evil; touch pwned"
    const result = await runSetup({
      model,
      baseUrl: mock.baseUrl,
      configPath,
      spawnImpl: spy,
      log: () => {},
    })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].cmd, "ollama")
    assert.deepEqual(calls[0].args, ["pull", model])
    assert.deepEqual(calls[0].opts, { stdio: "inherit", shell: false })
    assert.equal(fs.existsSync(canary), false)
    assert.equal(result.ok, true)
    assert.equal(result.pulled, true)
    assert.equal(result.wrote, true)
    const written = JSON.parse(fs.readFileSync(configPath, "utf8"))
    assert.equal(written.embedding.model, model)
    const embeds = mock.embedRequests()
    assert.equal(embeds.length, 1)
    assert.deepEqual(embeds[0].body, { model, input: [SMOKE_TEXT], keep_alive: "30m" })
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("skips pull when model is present and is idempotent", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [DEFAULT_MODEL] })
  try {
    const configPath = path.join(dir, "config.json")
    let pullCalls = 0
    const options = {
      configPath,
      baseUrl: mock.baseUrl,
      runPullImpl: () => {
        pullCalls += 1
        return { status: 0 }
      },
      log: () => {},
    }
    const first = await runSetup(options)
    assert.equal(first.ok, true)
    assert.equal(first.pulled, false)
    const firstBytes = fs.readFileSync(configPath, "utf8")
    assert.deepEqual(JSON.parse(firstBytes), {
      embedding: { enabled: true, baseUrl: mock.baseUrl, model: DEFAULT_MODEL },
    })
    const second = await runSetup(options)
    assert.equal(second.ok, true)
    assert.equal(second.pulled, false)
    assert.equal(pullCalls, 0)
    const secondBytes = fs.readFileSync(configPath, "utf8")
    assert.equal(secondBytes, firstBytes)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("matches untagged model against :latest tag", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: ["nomic-embed-text:latest"] })
  try {
    const configPath = path.join(dir, "config.json")
    const result = await runSetup({
      model: "nomic-embed-text",
      baseUrl: mock.baseUrl,
      configPath,
      runPullImpl: () => {
        throw new Error("runPullImpl must not be called")
      },
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.pulled, false)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("missing model with --skip-pull fails at model step", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [] })
  try {
    const configPath = path.join(dir, "config.json")
    let pullCalls = 0
    const log = collector()
    const result = await runSetup({
      baseUrl: mock.baseUrl,
      configPath,
      skipPull: true,
      runPullImpl: () => {
        pullCalls += 1
        return { status: 0 }
      },
      log: log.log,
    })
    assert.equal(result.ok, false)
    assert.equal(result.step, "model")
    assert.equal(result.exitCode, 1)
    assert.equal(pullCalls, 0)
    assert.equal(fs.existsSync(configPath), false)
    assert.match(log.lines.join("\n"), /ollama pull qwen3-embedding:0\.6b/)
    assertPrefixed(log.lines)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("pull failure fails at pull step without writing config", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [] })
  try {
    const configPath = path.join(dir, "config.json")
    const log = collector()
    const failed = await runSetup({
      baseUrl: mock.baseUrl,
      configPath,
      runPullImpl: () => ({ status: 1 }),
      log: log.log,
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.step, "pull")
    assert.equal(failed.exitCode, 1)
    assert.equal(Boolean(failed.pulled), false)
    assert.equal(fs.existsSync(configPath), false)
    assert.match(log.lines.join("\n"), new RegExp(`ollama pull ${DEFAULT_MODEL}`))
    assertPrefixed(log.lines)

    const thrown = await runSetup({
      baseUrl: mock.baseUrl,
      configPath,
      runPullImpl: () => {
        throw new Error("spawn exploded")
      },
      log: () => {},
    })
    assert.equal(thrown.ok, false)
    assert.equal(thrown.step, "pull")
    assert.equal(thrown.exitCode, 1)
    assert.equal(fs.existsSync(configPath), false)

    const spawnSpy = (cmd, args, opts) => ({ status: 0, cmd, args, opts })
    const pulled = defaultRunPull("m", { spawnImpl: spawnSpy })
    assert.deepEqual(pulled.args, ["pull", "m"])
    assert.equal(pulled.opts.shell, false)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("embed failure fails at embed step without writing config", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [DEFAULT_MODEL], embedStatus: 500 })
  try {
    const configPath = path.join(dir, "config.json")
    const log = collector()
    const result = await runSetup({
      baseUrl: mock.baseUrl,
      configPath,
      runPullImpl: () => ({ status: 0 }),
      log: log.log,
    })
    assert.equal(result.ok, false)
    assert.equal(result.step, "embed")
    assert.equal(result.exitCode, 1)
    assert.equal(fs.existsSync(configPath), false)
    assert.match(log.lines.join("\n"), /http-500/)
    assertPrefixed(log.lines)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("embedTimeoutMs defaults to 30000 and a custom value reaches the smoke test", async () => {
  assert.ok(DEFAULT_EMBED_TIMEOUT_MS >= 30000, `default ${DEFAULT_EMBED_TIMEOUT_MS}`)
  const dir = makeTempDir()
  try {
    const configPath = path.join(dir, "config.json")
    const log = collector()
    // Probe succeeds, then /api/embed never answers so only the embed timeout ends the run.
    const hangingFetch = (url, init) => {
      if (String(url).endsWith("/api/tags")) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ models: [{ name: DEFAULT_MODEL }] }),
        })
      }
      return new Promise((resolve, reject) => {
        const signal = init?.signal
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        if (signal?.aborted) abort()
        else signal?.addEventListener("abort", abort)
      })
    }
    const started = Date.now()
    const result = await runSetup({
      configPath,
      baseUrl: "http://127.0.0.1:9",
      embedTimeoutMs: 80,
      fetchImpl: hangingFetch,
      log: log.log,
    })
    const elapsed = Date.now() - started
    assert.equal(result.ok, false)
    assert.equal(result.step, "embed")
    assert.equal(result.exitCode, 1)
    assert.match(log.lines.join("\n"), /timeout/)
    assert.ok(elapsed < 2000, `elapsed ${elapsed}ms`)
    assert.equal(fs.existsSync(configPath), false)
    assertPrefixed(log.lines)
  } finally {
    removeDir(dir)
  }
})

test("merges into existing config and preserves unrelated keys", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: ["new-embed"] })
  try {
    const configPath = path.join(dir, "config.json")
    const original = {
      threshold: 3,
      disabledSkills: ["a"],
      extraSkillDirs: ["/x"],
      stateDir: "/s",
      llm: {
        enabled: true,
        model: "m",
        baseUrl: "http://127.0.0.1:9",
        apiKeyEnv: "K",
        timeoutMs: 8000,
      },
      embedding: {
        enabled: false,
        provider: "ollama",
        cacheDir: "/c",
        baseUrl: "http://127.0.0.1:1",
        model: "old-embed",
        highThreshold: 0.7,
        mediumThreshold: 0.4,
        margin: 0.05,
        mediumMargin: 0.02,
        keepAlive: "10m",
        timeoutMs: 1000,
        fallbackToLexical: false,
      },
    }
    fs.writeFileSync(configPath, JSON.stringify(original, null, 2))
    const result = await runSetup({
      model: "new-embed",
      baseUrl: mock.baseUrl,
      configPath,
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.wrote, true)
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"))
    const expected = {
      ...original,
      embedding: { ...original.embedding, enabled: true, model: "new-embed", baseUrl: mock.baseUrl },
    }
    assert.deepEqual(parsed, expected)
    for (const key of ["threshold", "disabledSkills", "extraSkillDirs", "stateDir", "llm"]) {
      assert.deepEqual(parsed[key], original[key])
    }
    const keptEmbeddingKeys = [
      "provider",
      "cacheDir",
      "highThreshold",
      "mediumThreshold",
      "margin",
      "mediumMargin",
      "keepAlive",
      "timeoutMs",
      "fallbackToLexical",
    ]
    for (const key of keptEmbeddingKeys) {
      assert.deepEqual(parsed.embedding[key], original.embedding[key])
    }
    assert.deepEqual(fs.readdirSync(dir), ["config.json"])
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("refuses to overwrite corrupt config.json", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [DEFAULT_MODEL] })
  try {
    const configPath = path.join(dir, "config.json")
    for (const raw of ["{ not json", "[1,2]", "\"text\"", "null", "42"]) {
      fs.writeFileSync(configPath, raw)
      const log = collector()
      const result = await runSetup({ baseUrl: mock.baseUrl, configPath, log: log.log })
      assert.equal(result.ok, false)
      assert.equal(result.step, "config")
      assert.equal(result.exitCode, 1)
      assert.equal(fs.readFileSync(configPath, "utf8"), raw)
      assert.match(log.lines.join("\n"), /refusing to overwrite/)
      assertPrefixed(log.lines)
    }

    const raw = "{ not json"
    fs.writeFileSync(configPath, raw)
    const log = collector()
    const dry = await runSetup({ baseUrl: mock.baseUrl, configPath, dryRun: true, log: log.log })
    assert.equal(dry.ok, false)
    assert.equal(dry.step, "config")
    assert.equal(dry.exitCode, 1)
    assert.equal(fs.readFileSync(configPath, "utf8"), raw)
    assert.match(log.lines.join("\n"), /refusing to overwrite/)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("dry-run makes zero mutations and zero pulls when model is missing", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [] })
  try {
    const configPath = path.join(dir, "config.json")
    let pullCalls = 0
    const log = collector()
    const result = await runSetup({
      baseUrl: mock.baseUrl,
      configPath,
      dryRun: true,
      runPullImpl: () => {
        pullCalls += 1
        return { status: 0 }
      },
      log: log.log,
    })
    assert.equal(result.ok, true)
    assert.equal(result.dryRun, true)
    assert.equal(result.exitCode, 0)
    assert.equal(result.pulled, false)
    assert.equal(result.plannedPull, true)
    assert.equal(result.wrote, false)
    assert.equal(pullCalls, 0)
    assert.equal(mock.embedRequests().length, 0)
    assert.equal(fs.existsSync(configPath), false)
    assert.deepEqual(fs.readdirSync(dir), [])
    assert.match(log.lines.join("\n"), /dry-run/)
    assertPrefixed(log.lines)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("dry-run with model present smoke-tests embed and writes nothing", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [DEFAULT_MODEL] })
  try {
    const configPath = path.join(dir, "config.json")
    const raw = '{"threshold":5}'
    fs.writeFileSync(configPath, raw)
    const result = await runSetup({
      baseUrl: mock.baseUrl,
      configPath,
      dryRun: true,
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.wrote, false)
    assert.equal(result.plannedPull, false)
    assert.equal(mock.embedRequests().length, 1)
    assert.equal(fs.readFileSync(configPath, "utf8"), raw)
    assert.deepEqual(fs.readdirSync(dir), ["config.json"])
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("successful write creates missing parent dirs and leaves no temp files", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [DEFAULT_MODEL] })
  try {
    const configPath = path.join(dir, "nested", "deep", "config.json")
    const result = await runSetup({ baseUrl: mock.baseUrl, configPath, log: () => {} })
    assert.equal(result.ok, true)
    assert.equal(result.wrote, true)
    assert.deepEqual(fs.readdirSync(path.dirname(configPath)), ["config.json"])
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), {
      embedding: { enabled: true, baseUrl: mock.baseUrl, model: DEFAULT_MODEL },
    })
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("base-url trailing slash is normalized", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: [DEFAULT_MODEL] })
  try {
    const configPath = path.join(dir, "config.json")
    const result = await runSetup({
      baseUrl: `${mock.baseUrl}/`,
      configPath,
      log: () => {},
    })
    assert.equal(result.ok, true)
    assert.equal(result.baseUrl, mock.baseUrl)
    const paths = mock.requests.map((entry) => entry.url)
    assert.deepEqual(paths, ["/api/tags", "/api/embed"])
    assert.ok(paths.every((url) => !url.startsWith("//")), `unexpected request paths ${paths.join(", ")}`)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("CLI setup writes config end to end and is idempotent", async () => {
  const dir = makeTempDir()
  const mock = await startOllama({ models: ["test-embed"] })
  try {
    const cfg = path.join(dir, "config.json")
    const args = ["setup", "--config", cfg, "--model", "test-embed", "--base-url", mock.baseUrl]
    const first = await runCli(args, childEnv())
    assert.equal(first.status, 0)
    assert.match(first.stdout, /skills-route setup: /)
    assert.deepEqual(JSON.parse(fs.readFileSync(cfg, "utf8")), {
      embedding: { enabled: true, baseUrl: mock.baseUrl, model: "test-embed" },
    })
    const firstBytes = fs.readFileSync(cfg, "utf8")
    const embedsAfterFirst = mock.embedRequests().length
    const second = await runCli(args, childEnv())
    assert.equal(second.status, 0)
    assert.equal(fs.readFileSync(cfg, "utf8"), firstBytes)
    assert.equal(mock.embedRequests().length, embedsAfterFirst + 1)
  } finally {
    await mock.close()
    removeDir(dir)
  }
})

test("CLI setup unknown flag exits 2", async () => {
  const dir = makeTempDir()
  try {
    const cfg = path.join(dir, "config.json")
    const unknown = await runCli(["setup", "--config", cfg, "--nope"], childEnv())
    assert.equal(unknown.status, 2)
    assert.match(unknown.stderr, /unknown option "--nope" for setup/)
    assert.equal(fs.existsSync(cfg), false)

    const inline = await runCli(["setup", "--model=test-embed"], childEnv())
    assert.equal(inline.status, 2)
  } finally {
    removeDir(dir)
  }
})

test("CLI setup missing value exits 2", async () => {
  const result = await runCli(["setup", "--model"], childEnv())
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--model requires a value/)
})

test("CLI setup exits 1 when Ollama is unreachable and writes nothing", async () => {
  const dir = makeTempDir()
  try {
    const port = await closedPort()
    const cfg = path.join(dir, "config.json")
    const result = await runCli(
      ["setup", "--config", cfg, "--base-url", `http://127.0.0.1:${port}`],
      childEnv(),
    )
    assert.equal(result.status, 1)
    assert.equal(fs.existsSync(cfg), false)
    assert.match(result.stdout, /ollama serve/)
    assert.match(result.stdout, /https:\/\/ollama\.com/)
  } finally {
    removeDir(dir)
  }
})

test("npm run setup script and docs are wired", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"))
  assert.equal(pkg.scripts.setup, "node bin/skills-route.mjs setup")
  const arch = fs.readFileSync(path.join(ROOT, "docs", "ARCHITECTURE.md"), "utf8")
  assert.ok(arch.includes("lib/setup.mjs"))
  assert.ok(arch.includes("runSetup"))
  assert.ok(arch.includes("defaultRunPull"))
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8")
  assert.ok(readme.includes("npm run setup"))
  assert.ok(readme.includes("bin/skills-route.mjs setup"))
})