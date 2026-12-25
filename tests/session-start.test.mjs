import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_CONFIG } from "../lib/config.mjs"
import { loadUsage, usageFilePath } from "../lib/usage.mjs"
import { buildSessionStartMessage } from "../lib/session-start.mjs"

const MIN_MS = 60000
const DAY_MS = 86400000

function tempDir(prefix = "skills-auto-session-start-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function switcherConfig(overrides = {}) {
  return { ...DEFAULT_CONFIG, switcher: { ...DEFAULT_CONFIG.switcher, enabled: true, ...overrides } }
}

function makeHome() {
  const home = tempDir()
  fs.mkdirSync(path.join(home, ".gemini", "config", "plugins"), { recursive: true })
  return home
}

function addPlugin(home, name, { bytes = 120, skills = [`${name}-skill`], files = [] } = {}) {
  const dir = path.join(home, ".gemini", "config", "plugins", name)
  fs.mkdirSync(dir, { recursive: true })
  for (const id of skills) {
    writeFile(path.join(dir, "skills", id, "SKILL.md"), "x".repeat(bytes))
  }
  for (const rel of files) writeFile(path.join(dir, rel), "{}")
  return dir
}

function writePluginConfig(home, plugins) {
  writeFile(path.join(home, ".gemini", "config", "config.json"), JSON.stringify({ plugins }))
}

function writeUsage(dataDir, usage) {
  writeFile(usageFilePath(dataDir), JSON.stringify(usage))
}

function baseUsage(overrides = {}) {
  return { version: 1, cursors: {}, plugins: {}, trackedOnDemand: {}, ...overrides }
}

function fakeSpawn(statusFor = () => 0) {
  const calls = []
  const spawnImpl = (command, args, options) => {
    calls.push([command, args, options])
    return { status: statusFor(args), error: null }
  }
  return { calls, spawnImpl }
}

function cleanup(...dirs) {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
}

test("disabled switcher returns empty message", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha")
    const now = 100 * DAY_MS
    writeUsage(
      dataDir,
      baseUsage({
        plugins: { alpha: { firstSeen: now - 2 * MIN_MS, lastUsed: now - MIN_MS, uses: 1 } },
        trackedOnDemand: { alpha: { firstSeen: now - 2 * MIN_MS, lastUsed: now - MIN_MS } },
      }),
    )
    const { calls, spawnImpl } = fakeSpawn()
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now,
      config: switcherConfig({ enabled: false }),
      spawnImpl,
    })
    assert.equal(msg, "")
    assert.equal(calls.length, 0)
  } finally {
    cleanup(home, dataDir)
  }
})

test("clean state returns empty message", () => {
  const home = makeHome()
  const emptyHome = tempDir()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha", { bytes: 120 })
    writeFile(path.join(emptyHome, ".gemini", "config", "x"), "")
    assert.equal(
      buildSessionStartMessage({ home, dataDir, now: 1000, config: switcherConfig() }),
      "",
    )
    assert.equal(
      buildSessionStartMessage({ home: emptyHome, dataDir, now: 1000, config: switcherConfig() }),
      "",
    )
  } finally {
    cleanup(home, emptyHome, dataDir)
  }
})

test("forgotten on-demand plugin alerts with switch-reset hint", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha")
    const now = 100 * DAY_MS
    const firstSeen = now - 2 * 60 * MIN_MS
    const lastUsed = now - 40 * MIN_MS
    writeUsage(
      dataDir,
      baseUsage({
        plugins: { alpha: { firstSeen, lastUsed, uses: 1 } },
        trackedOnDemand: { alpha: { firstSeen, lastUsed } },
      }),
    )
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now,
      config: switcherConfig({ autoDisable: "manual", idleMinutes: 30 }),
    })
    const iso = new Date(firstSeen).toISOString()
    assert.ok(msg.includes("- [forgotten-on-demand] alpha enabled since "))
    assert.ok(msg.includes("/switch-reset"))
    assert.equal(
      msg,
      `<skills_auto_switcher>\n- [forgotten-on-demand] alpha enabled since ${iso}; run /switch-reset or disable it\n</skills_auto_switcher>`,
    )
    const usage = loadUsage(dataDir)
    assert.equal(usage.trackedOnDemand.alpha.firstSeen, firstSeen)
    assert.equal(usage.trackedOnDemand.alpha.lastUsed, lastUsed)
  } finally {
    cleanup(home, dataDir)
  }
})

test("missing firstSeen records grace without alerting", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha")
    const now = 5000 * MIN_MS
    writeUsage(dataDir, baseUsage({ trackedOnDemand: { alpha: {} } }))
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now,
      config: switcherConfig({ autoDisable: "manual", idleMinutes: 30 }),
    })
    assert.equal(msg, "")
    const usage = loadUsage(dataDir)
    assert.equal(usage.trackedOnDemand.alpha.firstSeen, now)
    assert.equal(usage.trackedOnDemand.alpha.lastUsed, now)
    assert.equal(usage.plugins.alpha.firstSeen, now)
  } finally {
    cleanup(home, dataDir)
  }
})

test("heavy active plugin over thresholdTokens alerts", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha", { bytes: 3600 })
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now: 1000,
      config: switcherConfig({ thresholdTokens: 800 }),
    })
    assert.ok(
      msg.includes("- [heavy-active] alpha uses ~900 tokens (> 800); consider: agy plugin disable alpha"),
      msg,
    )
  } finally {
    cleanup(home, dataDir)
  }
})

test("plugin at exactly thresholdTokens is not heavy", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha", { bytes: 3200 })
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now: 1000,
      config: switcherConfig({ thresholdTokens: 800 }),
    })
    assert.equal(msg, "")
  } finally {
    cleanup(home, dataDir)
  }
})

test("stale active plugin over staleDays alerts", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha")
    const now = 30 * DAY_MS
    const config = switcherConfig({ staleDays: 14 })

    writeUsage(
      dataDir,
      baseUsage({
        plugins: { alpha: { firstSeen: now - 30 * DAY_MS, lastUsed: now - 15 * DAY_MS, uses: 1 } },
      }),
    )
    const stale = buildSessionStartMessage({ home, dataDir, now, config })
    assert.ok(stale.includes("- [stale-active] alpha unused for 15 days; consider disabling"), stale)

    writeUsage(
      dataDir,
      baseUsage({
        plugins: { alpha: { firstSeen: now - 30 * DAY_MS, lastUsed: now - 13 * DAY_MS, uses: 1 } },
      }),
    )
    assert.equal(buildSessionStartMessage({ home, dataDir, now, config }), "")

    writeUsage(dataDir, baseUsage({ plugins: { alpha: { firstSeen: now - 30 * DAY_MS } } }))
    assert.equal(buildSessionStartMessage({ home, dataDir, now, config }), "")
  } finally {
    cleanup(home, dataDir)
  }
})

test("mode drift between override and auto mode alerts", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha", { files: ["mcp.json"] })
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now: 1000,
      config: switcherConfig({ overrides: { alpha: "direct-read" } }),
    })
    assert.ok(
      msg.includes("- [mode-drift] alpha auto=enable-subagent override=direct-read"),
      msg,
    )
  } finally {
    cleanup(home, dataDir)
  }
})

test("override for unknown plugin alerts drift", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now: 1000,
      config: switcherConfig({ overrides: { ghost: "direct-read" } }),
    })
    assert.ok(msg.includes("- [mode-drift] ghost override=direct-read plugin=missing"), msg)
  } finally {
    cleanup(home, dataDir)
  }
})

test("idle auto-disable reports disabled plugin", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha")
    const now = 1000 * MIN_MS
    const usage = baseUsage({
      plugins: { alpha: { firstSeen: now - 2 * 60 * MIN_MS, lastUsed: now - 31 * MIN_MS, uses: 1 } },
      trackedOnDemand: { alpha: { firstSeen: now - 2 * 60 * MIN_MS, lastUsed: now - 31 * MIN_MS } },
    })
    writeUsage(dataDir, usage)
    const config = switcherConfig({ autoDisable: "idle", idleMinutes: 30 })
    const { calls, spawnImpl } = fakeSpawn(() => 0)
    const msg = buildSessionStartMessage({ home, dataDir, now, config, spawnImpl })
    assert.ok(msg.includes("- [auto-disabled] alpha (idle >= 30m)"), msg)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], [
      "agy",
      ["plugin", "disable", "alpha"],
      { encoding: "utf8", shell: false, timeout: 5000 },
    ])

    writeUsage(dataDir, usage)
    const failed = fakeSpawn(() => 1)
    const failMsg = buildSessionStartMessage({
      home,
      dataDir,
      now,
      config,
      spawnImpl: failed.spawnImpl,
    })
    assert.ok(failMsg.includes("- [idle-disable-failed] alpha"), failMsg)
    assert.ok(failMsg.includes("(idle disable failed; retry or run /switch-reset)"), failMsg)
  } finally {
    cleanup(home, dataDir)
  }
})

test("manual mode never spawns agy", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha")
    const now = 1000 * MIN_MS
    writeUsage(
      dataDir,
      baseUsage({
        plugins: { alpha: { firstSeen: now - 2 * 60 * MIN_MS, lastUsed: now - 60 * MIN_MS, uses: 1 } },
        trackedOnDemand: { alpha: { firstSeen: now - 2 * 60 * MIN_MS, lastUsed: now - 60 * MIN_MS } },
      }),
    )
    const { calls, spawnImpl } = fakeSpawn(() => 0)
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now,
      config: switcherConfig({ autoDisable: "manual", idleMinutes: 30 }),
      spawnImpl,
    })
    assert.equal(calls.length, 0)
    assert.ok(msg.includes("- [forgotten-on-demand] alpha"), msg)
  } finally {
    cleanup(home, dataDir)
  }
})

test("catalog lines only appear when emitCatalog is true", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    addPlugin(home, "alpha", { bytes: 400 })
    addPlugin(home, "delta", { bytes: 400 })
    addPlugin(home, "beta", { bytes: 400 })
    addPlugin(home, "gamma", { skills: [] })
    writePluginConfig(home, {
      alpha: { enabled: false },
      delta: { enabled: false },
      beta: { enabled: false },
      gamma: { enabled: false },
    })

    const off = buildSessionStartMessage({
      home,
      dataDir,
      now: 1000,
      config: switcherConfig({ emitCatalog: false, ignore: ["beta"] }),
    })
    assert.equal(off, "")

    const on = buildSessionStartMessage({
      home,
      dataDir,
      now: 1000,
      config: switcherConfig({ emitCatalog: true, ignore: ["beta"] }),
    })
    assert.ok(
      on.includes("- [disabled-plugin] alpha mode=direct-read tokens=100 skill=alpha-skill"),
      on,
    )
    assert.ok(
      on.includes("- [disabled-plugin] delta mode=direct-read tokens=100 skill=delta-skill"),
      on,
    )
    assert.ok(on.indexOf("alpha mode=direct-read") < on.indexOf("delta mode=direct-read"))
    assert.equal(on.includes("beta"), false)
    assert.equal(on.includes("gamma"), false)
  } finally {
    cleanup(home, dataDir)
  }
})

test("corrupt usage and config fail open", () => {
  const home = makeHome()
  const dataDir = tempDir()
  try {
    writeFile(path.join(home, ".gemini", "config", "config.json"), "{not json")
    addPlugin(home, "alpha")
    writeFile(usageFilePath(dataDir), "{not json")
    let msg = null
    assert.doesNotThrow(() => {
      msg = buildSessionStartMessage({
        home,
        dataDir,
        now: 1000,
        config: switcherConfig(),
      })
    })
    assert.equal(typeof msg, "string")
  } finally {
    cleanup(home, dataDir)
  }
})

test("alerts render in deterministic order inside wrapper", () => {
  const home = makeHome()
  const dataDir = tempDir()
  const manualHome = makeHome()
  const manualData = tempDir()
  try {
    const now = 100 * DAY_MS
    const ago = (ms) => now - ms
    addPlugin(home, "aaa", { bytes: 3600 })
    addPlugin(home, "aab")
    addPlugin(home, "bbb")
    addPlugin(home, "ccc")
    addPlugin(home, "ddd", { bytes: 400 })
    addPlugin(home, "eee", { files: ["mcp.json"] })
    addPlugin(home, "zzz")
    writePluginConfig(home, { ddd: { enabled: false }, zzz: { enabled: false } })
    writeUsage(
      dataDir,
      baseUsage({
        plugins: {
          aaa: { firstSeen: ago(30 * DAY_MS), lastUsed: ago(15 * DAY_MS), uses: 4 },
          aab: { firstSeen: ago(30 * DAY_MS), lastUsed: ago(16 * DAY_MS), uses: 2 },
        },
        trackedOnDemand: {
          bbb: { firstSeen: ago(2 * 60 * MIN_MS), lastUsed: ago(31 * MIN_MS) },
          ccc: { firstSeen: ago(2 * 60 * MIN_MS), lastUsed: ago(31 * MIN_MS) },
        },
      }),
    )
    const { calls, spawnImpl } = fakeSpawn((args) => (args[2] === "ccc" ? 1 : 0))
    const msg = buildSessionStartMessage({
      home,
      dataDir,
      now,
      config: switcherConfig({
        autoDisable: "idle",
        idleMinutes: 30,
        thresholdTokens: 800,
        staleDays: 14,
        emitCatalog: true,
        overrides: { eee: "direct-read", ghost: "direct-read" },
      }),
      spawnImpl,
    })
    assert.equal(calls.length, 2)
    const expectedLines = [
      "- [auto-disabled] bbb (idle >= 30m)",
      "- [idle-disable-failed] ccc (idle disable failed; retry or run /switch-reset)",
      "- [heavy-active] aaa uses ~900 tokens (> 800); consider: agy plugin disable aaa",
      "- [stale-active] aaa unused for 15 days; consider disabling",
      "- [stale-active] aab unused for 16 days; consider disabling",
      "- [mode-drift] eee auto=enable-subagent override=direct-read",
      "- [mode-drift] ghost override=direct-read plugin=missing",
      "- [disabled-plugin] ddd mode=direct-read tokens=100 skill=ddd-skill",
      "- [disabled-plugin] zzz mode=direct-read tokens=30 skill=zzz-skill",
    ]
    assert.equal(
      msg,
      `<skills_auto_switcher>\n${expectedLines.join("\n")}\n</skills_auto_switcher>`,
    )

    addPlugin(manualHome, "alpha", { bytes: 3600 })
    addPlugin(manualHome, "beta")
    const manualNow = 100 * DAY_MS
    const firstSeen = manualNow - 2 * 60 * MIN_MS
    writeUsage(
      manualData,
      baseUsage({
        plugins: {
          alpha: { firstSeen, lastUsed: manualNow - 60 * MIN_MS, uses: 1 },
          beta: { firstSeen, lastUsed: manualNow - 45 * MIN_MS, uses: 1 },
        },
        trackedOnDemand: {
          alpha: { firstSeen, lastUsed: manualNow - 60 * MIN_MS },
          beta: { firstSeen, lastUsed: manualNow - 45 * MIN_MS },
        },
      }),
    )
    const iso = new Date(firstSeen).toISOString()
    const manualMsg = buildSessionStartMessage({
      home: manualHome,
      dataDir: manualData,
      now: manualNow,
      config: switcherConfig({
        autoDisable: "manual",
        idleMinutes: 30,
        thresholdTokens: 800,
      }),
    })
    const manualLines = [
      `- [forgotten-on-demand] alpha enabled since ${iso}; run /switch-reset or disable it`,
      `- [forgotten-on-demand] beta enabled since ${iso}; run /switch-reset or disable it`,
      "- [heavy-active] alpha uses ~900 tokens (> 800); consider: agy plugin disable alpha",
    ]
    assert.equal(
      manualMsg,
      `<skills_auto_switcher>\n${manualLines.join("\n")}\n</skills_auto_switcher>`,
    )
  } finally {
    cleanup(home, dataDir, manualHome, manualData)
  }
})