import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_CONFIG } from "../lib/config.mjs"
import {
  resolveDataDir,
  usageFilePath,
  loadUsage,
  saveUsageAtomic,
  recordOnDemand,
  sweepIdlePlugins,
  processStopEvent,
} from "../lib/usage.mjs"

function tempDir(prefix = "skills-auto-usage-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function switcherConfig(overrides = {}) {
  return { ...DEFAULT_CONFIG, switcher: { ...DEFAULT_CONFIG.switcher, ...overrides } }
}

function conversationPath(home, name = "chat.jsonl") {
  return path.join(home, ".gemini", "antigravity", "conversations", name)
}

function makePluginHome(names = ["alpha"], configPlugins = {}) {
  const home = tempDir()
  for (const name of names) {
    writeFile(
      path.join(home, ".gemini", "config", "plugins", name, "skills", `${name}-skill`, "SKILL.md"),
      "plugin skill body",
    )
  }
  if (Object.keys(configPlugins).length > 0) {
    writeFile(
      path.join(home, ".gemini", "config", "config.json"),
      JSON.stringify({ plugins: configPlugins }),
    )
  }
  return home
}

function readLine(plugin) {
  return `{"type":"tool_call","name":"read_file","input":{"path":"/plugins/${plugin}/SKILL.md"}}\n`
}

test("resolveDataDir precedence expands home", () => {
  assert.equal(
    resolveDataDir({ config: { switcher: { dataDir: "~/data" } }, env: { HOME: "/home/t" } }),
    "/home/t/data",
  )
  assert.equal(
    resolveDataDir({
      config: { switcher: { dataDir: "" } },
      env: { HOME: "/home/t", SKILLS_AUTO_DATA_DIR: "/tmp/d" },
    }),
    "/tmp/d",
  )
  assert.equal(
    resolveDataDir({ config: { switcher: { dataDir: "" } }, env: { HOME: "/home/t" } }),
    "/home/t/.cache/skills-auto",
  )
})

test("resolveDataDir prefers explicit home over env.HOME", () => {
  const config = { switcher: { dataDir: "" } }
  assert.equal(
    resolveDataDir({ config, env: { HOME: "/env-home" }, home: "/explicit-home" }),
    "/explicit-home/.cache/skills-auto",
  )
  assert.equal(
    resolveDataDir({ config, env: { HOME: "/env-home" } }),
    "/env-home/.cache/skills-auto",
  )
})

test("loadUsage returns defaults for missing or corrupt usage.json", () => {
  const dir = tempDir()
  try {
    const expected = { version: 1, cursors: {}, plugins: {}, trackedOnDemand: {} }
    assert.deepEqual(loadUsage(dir), expected)
    writeFile(usageFilePath(dir), "{not json")
    assert.deepEqual(loadUsage(dir), expected)
    writeFile(usageFilePath(dir), "[]")
    assert.deepEqual(loadUsage(dir), expected)
    writeFile(usageFilePath(dir), JSON.stringify({ plugins: [] }))
    assert.deepEqual(loadUsage(dir), expected)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("saveUsageAtomic writes atomically with no temp leftovers", () => {
  const dir = tempDir()
  try {
    const target = path.join(dir, "nested")
    const usage = {
      version: 1,
      cursors: {},
      plugins: { alpha: { firstSeen: 1, lastUsed: 2, uses: 3 } },
      trackedOnDemand: {},
    }
    assert.equal(saveUsageAtomic(target, usage), true)
    assert.deepEqual(loadUsage(target), usage)
    assert.deepEqual(fs.readdirSync(target), ["usage.json"])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("recordOnDemand sets firstSeen once and updates lastUsed", () => {
  const dir = tempDir()
  const untouched = tempDir()
  try {
    assert.equal(recordOnDemand(dir, "alpha", { now: 100 }), true)
    assert.equal(recordOnDemand(dir, "alpha", { now: 200 }), true)
    const usage = loadUsage(dir)
    assert.deepEqual(usage.trackedOnDemand.alpha, { firstSeen: 100, lastUsed: 200 })
    assert.deepEqual(usage.plugins.alpha, { firstSeen: 100, lastUsed: 200, uses: 2 })

    assert.equal(recordOnDemand(untouched, "", { now: 100 }), false)
    assert.equal(recordOnDemand(untouched, "../bad", { now: 100 }), false)
    assert.equal(fs.existsSync(usageFilePath(untouched)), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(untouched, { recursive: true, force: true })
  }
})

test("processStopEvent rejects transcriptPath outside allowed roots", () => {
  const home = tempDir()
  const dataDir = tempDir()
  try {
    const badPaths = [
      "../../etc/passwd",
      "/etc/passwd",
      "~/.gemini/../.ssh/id_rsa",
      "/tmp/bad\u0000name.jsonl",
    ]
    for (const transcriptPath of badPaths) {
      const result = processStopEvent({
        input: { transcriptPath, session_id: "s1", cwd: "/tmp" },
        dataDir,
        home,
        now: 1000,
      })
      assert.deepEqual(result, {
        ok: true,
        skipped: "transcript-outside-allowed-roots",
        recorded: [],
        offset: null,
      })
      assert.equal(fs.existsSync(usageFilePath(dataDir)), false)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("processStopEvent rejects symlink escaping allowed roots", () => {
  const home = tempDir()
  const dataDir = tempDir()
  const outside = tempDir()
  try {
    const outsideFile = path.join(outside, "outside.jsonl")
    writeFile(outsideFile, readLine("alpha"))
    const geminiDir = path.join(home, ".gemini")
    fs.mkdirSync(geminiDir, { recursive: true })
    const link = path.join(geminiDir, "link.jsonl")
    fs.symlinkSync(outsideFile, link)
    const result = processStopEvent({
      input: { transcriptPath: link, session_id: "s1", cwd: "/tmp" },
      dataDir,
      home,
      now: 1000,
    })
    assert.deepEqual(result, {
      ok: true,
      skipped: "transcript-outside-allowed-roots",
      recorded: [],
      offset: null,
    })
    assert.equal(fs.existsSync(usageFilePath(dataDir)), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test("processStopEvent advances byte cursor incrementally", () => {
  const home = tempDir()
  const dataDir = tempDir()
  try {
    const line = readLine("alpha")
    const transcriptPath = conversationPath(home)
    writeFile(transcriptPath, line)
    const input = { transcriptPath, session_id: "s1", cwd: "/tmp" }

    const first = processStopEvent({ input, dataDir, home, now: 1000 })
    assert.equal(first.ok, true)
    assert.equal(first.skipped, null)
    assert.deepEqual(first.recorded, ["alpha"])
    assert.equal(first.offset, Buffer.byteLength(line))

    const afterFirst = loadUsage(dataDir)
    const cursor = Object.values(afterFirst.cursors)[0]
    assert.equal(cursor.offset, Buffer.byteLength(line))
    assert.equal(cursor.transcriptPath, fs.realpathSync(transcriptPath))
    assert.equal(afterFirst.plugins.alpha.lastUsed, 1000)

    const second = processStopEvent({ input, dataDir, home, now: 2000 })
    assert.deepEqual(second.recorded, [])
    assert.equal(second.offset, Buffer.byteLength(line))
    assert.equal(loadUsage(dataDir).plugins.alpha.lastUsed, 1000)

    fs.appendFileSync(transcriptPath, line)
    const third = processStopEvent({ input, dataDir, home, now: 3000 })
    assert.deepEqual(third.recorded, ["alpha"])
    assert.equal(third.offset, Buffer.byteLength(line) * 2)
    const usage = loadUsage(dataDir)
    assert.equal(usage.plugins.alpha.uses, 2)
    assert.equal(usage.plugins.alpha.lastUsed, 3000)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("processStopEvent handles truncated transcripts", () => {
  const home = tempDir()
  const dataDir = tempDir()
  try {
    const transcriptPath = conversationPath(home)
    writeFile(transcriptPath, readLine("alpha"))
    const input = { transcriptPath, session_id: "s1", cwd: "/tmp" }
    processStopEvent({ input, dataDir, home, now: 1000 })

    const shortLine = readLine("b")
    fs.writeFileSync(transcriptPath, shortLine)
    const result = processStopEvent({ input, dataDir, home, now: 2000 })
    assert.equal(result.ok, true)
    assert.deepEqual(result.recorded, ["b"])
    assert.equal(result.offset, Buffer.byteLength(shortLine))
    const usage = loadUsage(dataDir)
    assert.equal(usage.plugins.b.lastUsed, 2000)
    assert.equal(Object.values(usage.cursors)[0].offset, Buffer.byteLength(shortLine))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("processStopEvent detects plugin tool calls", () => {
  const home = tempDir()
  const dataDir = tempDir()
  try {
    const seeded = loadUsage(dataDir)
    seeded.plugins.beta = { firstSeen: 1, lastUsed: 1, uses: 1 }
    saveUsageAtomic(dataDir, seeded)

    const lines = [
      JSON.stringify({ type: "tool_call", name: "call_mcp_tool", input: { server: "alpha" } }),
      JSON.stringify({ tool_name: "mcp_beta_search", input: { query: "x" } }),
      JSON.stringify({ type: "tool_call", name: "invoke_subagent", input: { plugin: "alpha" } }),
      JSON.stringify({ type: "tool_call", name: "read_file", input: { path: "/plugins/gamma/SKILL.md" } }),
    ]
    const transcriptPath = conversationPath(home)
    writeFile(transcriptPath, `${lines.join("\n")}\n`)

    const now = 5000
    const result = processStopEvent({
      input: { transcriptPath, session_id: "s1", cwd: "/tmp" },
      dataDir,
      home,
      now,
    })
    assert.deepEqual(result.recorded, ["alpha", "beta", "gamma"])
    const usage = loadUsage(dataDir)
    for (const name of ["alpha", "beta", "gamma"]) {
      assert.equal(usage.plugins[name].lastUsed, now)
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("processStopEvent skips partial trailing line", () => {
  const home = tempDir()
  const dataDir = tempDir()
  try {
    const transcriptPath = conversationPath(home)
    const firstLine = readLine("alpha")
    writeFile(transcriptPath, firstLine)
    const input = { transcriptPath, session_id: "s1", cwd: "/tmp" }
    processStopEvent({ input, dataDir, home, now: 1000 })

    const partial = '{"type":"tool_call","name":"read_file","input":{"path":"/plugins/beta/SKILL.md"}}'
    fs.appendFileSync(transcriptPath, partial)
    const skipped = processStopEvent({ input, dataDir, home, now: 2000 })
    assert.deepEqual(skipped.recorded, [])
    assert.equal(skipped.offset, Buffer.byteLength(firstLine))

    fs.appendFileSync(transcriptPath, "\n")
    const done = processStopEvent({ input, dataDir, home, now: 3000 })
    assert.deepEqual(done.recorded, ["beta"])
    assert.equal(done.offset, Buffer.byteLength(firstLine + partial + "\n"))
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("processStopEvent fails open on malformed lines and corrupt usage", () => {
  const home = tempDir()
  const dataDir = tempDir()
  try {
    const transcriptPath = conversationPath(home)
    writeFile(transcriptPath, `{not json\n${readLine("alpha")}`)
    writeFile(usageFilePath(dataDir), "{not json")
    const result = processStopEvent({
      input: { transcriptPath, session_id: "s1", cwd: "/tmp" },
      dataDir,
      home,
      now: 1000,
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.recorded, ["alpha"])
    assert.equal(loadUsage(dataDir).plugins.alpha.lastUsed, 1000)

    const missing = processStopEvent({
      input: { session_id: "s1", cwd: "/tmp" },
      dataDir,
      home,
      now: 1000,
    })
    assert.deepEqual(missing, { ok: true, skipped: "no-transcript", recorded: [], offset: null })

    const unreadable = processStopEvent({
      input: { transcriptPath: path.join(home, ".gemini", "nope.jsonl"), session_id: "s1", cwd: "/tmp" },
      dataDir,
      home,
      now: 1000,
    })
    assert.deepEqual(unreadable, {
      ok: true,
      skipped: "unreadable-transcript",
      recorded: [],
      offset: null,
    })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("processStopEvent never disables plugins", () => {
  const home = tempDir()
  const dataDir = tempDir()
  try {
    const now = 10 * 60000
    const seeded = loadUsage(dataDir)
    seeded.trackedOnDemand.alpha = { firstSeen: 1, lastUsed: 1 }
    seeded.plugins.alpha = { firstSeen: 1, lastUsed: 1, uses: 1 }
    saveUsageAtomic(dataDir, seeded)

    const transcriptPath = conversationPath(home)
    writeFile(transcriptPath, readLine("alpha"))
    let spawnCalls = 0
    const spawnImpl = () => {
      spawnCalls++
      return { status: 0 }
    }
    const result = processStopEvent({
      input: { transcriptPath, session_id: "s1", cwd: "/tmp" },
      dataDir,
      config: switcherConfig({ autoDisable: "idle", idleMinutes: 1 }),
      home,
      now,
      spawnImpl,
    })
    assert.equal(result.ok, true)
    assert.equal(spawnCalls, 0)
    const after = loadUsage(dataDir)
    assert.ok(after.trackedOnDemand.alpha)
    assert.equal(after.plugins.alpha.disabledAt, undefined)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("sweepIdlePlugins respects autoDisable manual mode", () => {
  const home = makePluginHome(["alpha"])
  const dataDir = tempDir()
  try {
    const usage = {
      version: 1,
      cursors: {},
      plugins: { alpha: { firstSeen: 1, lastUsed: 1, uses: 2 } },
      trackedOnDemand: { alpha: { firstSeen: 1, lastUsed: 1 } },
    }
    saveUsageAtomic(dataDir, usage)
    const before = fs.readFileSync(usageFilePath(dataDir), "utf8")
    let spawnCalls = 0
    const result = sweepIdlePlugins({
      dataDir,
      config: switcherConfig({ autoDisable: "manual" }),
      now: 10 * 60000,
      spawnImpl: () => {
        spawnCalls++
        return { status: 0 }
      },
      home,
    })
    assert.deepEqual(result, { disabled: [], pending: [], kept: [], cleaned: [], errors: [] })
    assert.equal(spawnCalls, 0)
    assert.equal(fs.readFileSync(usageFilePath(dataDir), "utf8"), before)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("sweepIdlePlugins disables idle tracked plugins with shell disabled", () => {
  const home = makePluginHome(["alpha"])
  const dataDir = tempDir()
  try {
    const now = 100 * 60000
    const lastUsed = now - 31 * 60000
    const usage = {
      version: 1,
      cursors: {},
      plugins: { alpha: { firstSeen: 1, lastUsed, uses: 3 } },
      trackedOnDemand: { alpha: { firstSeen: 1, lastUsed } },
    }
    saveUsageAtomic(dataDir, usage)
    const calls = []
    const spawnImpl = (...args) => {
      calls.push(args)
      return { status: 0 }
    }
    const result = sweepIdlePlugins({
      dataDir,
      config: switcherConfig({ autoDisable: "idle", idleMinutes: 30 }),
      now,
      spawnImpl,
      home,
    })
    assert.deepEqual(result.disabled, ["alpha"])
    assert.deepEqual(result.pending, [])
    assert.deepEqual(result.errors, [])
    assert.deepEqual(calls, [
      ["agy", ["plugin", "disable", "alpha"], { encoding: "utf8", shell: false, timeout: 5000 }],
    ])
    const after = loadUsage(dataDir)
    assert.equal(after.trackedOnDemand.alpha, undefined)
    assert.equal(after.plugins.alpha.disabledAt, now)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("sweepIdlePlugins respects idleMinutes grace period", () => {
  const home = makePluginHome(["alpha"])
  const dataDir = tempDir()
  try {
    const now = 100 * 60000
    const lastUsed = now - 29 * 60000
    const usage = {
      version: 1,
      cursors: {},
      plugins: { alpha: { firstSeen: 1, lastUsed, uses: 3 } },
      trackedOnDemand: { alpha: { firstSeen: 1, lastUsed } },
    }
    saveUsageAtomic(dataDir, usage)
    let spawnCalls = 0
    const result = sweepIdlePlugins({
      dataDir,
      config: switcherConfig({ autoDisable: "idle", idleMinutes: 30 }),
      now,
      spawnImpl: () => {
        spawnCalls++
        return { status: 0 }
      },
      home,
    })
    assert.deepEqual(result.pending, ["alpha"])
    assert.deepEqual(result.disabled, [])
    assert.equal(spawnCalls, 0)
    assert.ok(loadUsage(dataDir).trackedOnDemand.alpha)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("sweepIdlePlugins respects keep and ignore lists", () => {
  const home = makePluginHome(["skills-auto", "ignored-one"])
  const dataDir = tempDir()
  try {
    const now = 100 * 60000
    const lastUsed = now - 60 * 60000
    const usage = {
      version: 1,
      cursors: {},
      plugins: {},
      trackedOnDemand: {
        "skills-auto": { firstSeen: 1, lastUsed },
        "ignored-one": { firstSeen: 1, lastUsed },
      },
    }
    saveUsageAtomic(dataDir, usage)
    let spawnCalls = 0
    const result = sweepIdlePlugins({
      dataDir,
      config: switcherConfig({ autoDisable: "idle", ignore: ["ignored-one"] }),
      now,
      spawnImpl: () => {
        spawnCalls++
        return { status: 0 }
      },
      home,
    })
    assert.deepEqual(result.kept, ["ignored-one", "skills-auto"])
    assert.deepEqual(result.disabled, [])
    assert.equal(spawnCalls, 0)
    const after = loadUsage(dataDir)
    assert.ok(after.trackedOnDemand["skills-auto"])
    assert.ok(after.trackedOnDemand["ignored-one"])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("sweepIdlePlugins clears already disabled plugins without spawn", () => {
  const home = makePluginHome(["alpha"], { alpha: { enabled: false } })
  const dataDir = tempDir()
  try {
    const now = 100 * 60000
    const lastUsed = now - 60 * 60000
    const usage = {
      version: 1,
      cursors: {},
      plugins: {},
      trackedOnDemand: { alpha: { firstSeen: 1, lastUsed } },
    }
    saveUsageAtomic(dataDir, usage)
    let spawnCalls = 0
    const result = sweepIdlePlugins({
      dataDir,
      config: switcherConfig({ autoDisable: "idle" }),
      now,
      spawnImpl: () => {
        spawnCalls++
        return { status: 0 }
      },
      home,
    })
    assert.deepEqual(result.cleaned, ["alpha"])
    assert.deepEqual(result.disabled, [])
    assert.equal(spawnCalls, 0)
    assert.equal(loadUsage(dataDir).trackedOnDemand.alpha, undefined)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test("sweepIdlePlugins keeps plugin tracked when disable fails", () => {
  const home = makePluginHome(["alpha"])
  const dataDir = tempDir()
  try {
    const now = 100 * 60000
    const lastUsed = now - 60 * 60000
    const usage = {
      version: 1,
      cursors: {},
      plugins: { alpha: { firstSeen: 1, lastUsed, uses: 1 } },
      trackedOnDemand: { alpha: { firstSeen: 1, lastUsed } },
    }
    saveUsageAtomic(dataDir, usage)
    const result = sweepIdlePlugins({
      dataDir,
      config: switcherConfig({ autoDisable: "idle" }),
      now,
      spawnImpl: () => ({ status: 1 }),
      home,
    })
    assert.deepEqual(result.disabled, [])
    assert.equal(result.errors.length, 1)
    assert.equal(result.errors[0].name, "alpha")
    assert.equal(typeof result.errors[0].error, "string")
    const after = loadUsage(dataDir)
    assert.ok(after.trackedOnDemand.alpha)
    assert.equal(after.plugins.alpha.disabledAt, undefined)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
