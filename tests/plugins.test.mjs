import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { DEFAULT_CONFIG, loadConfig } from "../lib/config.mjs"
import {
  readEnabledPlugins,
  classifyPluginMode,
  estimatePlugin,
  scanPlugins,
  formatScanReport,
  disablePlugin,
} from "../lib/plugins.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function tempDir(prefix = "skills-auto-plugins-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function makePlugin(files = []) {
  const dir = tempDir("skills-auto-plugin-")
  for (const rel of files) {
    writeFile(path.join(dir, rel), "x")
  }
  return dir
}

function makeSizedPlugin(entries) {
  const dir = tempDir("skills-auto-plugin-")
  for (const [rel, size] of entries) {
    writeFile(path.join(dir, rel), "a".repeat(size))
  }
  return dir
}

test("DEFAULT_CONFIG pins switcher defaults", () => {
  assert.deepEqual(DEFAULT_CONFIG.switcher, {
    enabled: false,
    autoDisable: "manual",
    idleMinutes: 30,
    thresholdTokens: 800,
    staleDays: 14,
    emitCatalog: false,
    keep: ["skills-auto"],
    ignore: [],
    overrides: {},
    dataDir: "",
  })
})

test("mergeConfig deep merges switcher and switcher.overrides", () => {
  const dir = tempDir()
  const prev = process.env.SKILLS_AUTO_CONFIG
  try {
    process.env.SKILLS_AUTO_CONFIG = path.join(dir, "missing.json")
    const first = loadConfig({ switcher: { enabled: true, overrides: { alpha: "direct-read" } } })
    assert.equal(first.switcher.enabled, true)
    assert.equal(first.switcher.autoDisable, "manual")
    assert.equal(first.switcher.idleMinutes, 30)
    assert.deepEqual(first.switcher.keep, ["skills-auto"])
    assert.deepEqual(first.switcher.overrides, { alpha: "direct-read" })

    first.switcher.keep.push("mutated")
    assert.deepEqual(DEFAULT_CONFIG.switcher.keep, ["skills-auto"])

    const second = loadConfig({ switcher: { overrides: { beta: "ui-only" } } })
    assert.equal(second.switcher.enabled, false)
    assert.equal(second.switcher.autoDisable, "manual")
    assert.deepEqual(second.switcher.keep, ["skills-auto"])
    assert.deepEqual(second.switcher.overrides, { beta: "ui-only" })
  } finally {
    if (prev === undefined) delete process.env.SKILLS_AUTO_CONFIG
    else process.env.SKILLS_AUTO_CONFIG = prev
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("config.example.json matches DEFAULT_CONFIG", () => {
  const example = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config.example.json"), "utf8"))
  assert.deepEqual(example.switcher, DEFAULT_CONFIG.switcher)
})

test("readEnabledPlugins reads the plugins map only", () => {
  const home = tempDir()
  try {
    writeFile(
      path.join(home, ".gemini", "config", "config.json"),
      JSON.stringify({
        theme: "dark",
        model: "x",
        plugins: { alpha: { enabled: false }, beta: { enabled: true }, gamma: true },
      }),
    )
    const result = readEnabledPlugins({ home })
    assert.deepEqual(result, { alpha: false, beta: true, gamma: true })
    assert.equal(Object.prototype.hasOwnProperty.call(result, "theme"), false)
    assert.equal(Object.prototype.hasOwnProperty.call(result, "model"), false)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("readEnabledPlugins honors disabled true and explicit configPath", () => {
  const home = tempDir()
  try {
    const configPath = path.join(home, "custom-config.json")
    writeFile(
      configPath,
      JSON.stringify({
        plugins: {
          alpha: { disabled: true },
          beta: { disabled: false, enabled: true },
          gamma: {},
          delta: false,
        },
      }),
    )
    assert.deepEqual(readEnabledPlugins({ home, configPath }), {
      alpha: false,
      beta: true,
      gamma: true,
      delta: false,
    })
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("readEnabledPlugins fails open on missing or corrupt config", () => {
  const home = tempDir()
  try {
    assert.deepEqual(readEnabledPlugins({ home }), {})
    const configPath = path.join(home, ".gemini", "config", "config.json")
    writeFile(configPath, "{not json")
    assert.deepEqual(readEnabledPlugins({ home }), {})
    writeFile(configPath, JSON.stringify({ plugins: [] }))
    assert.deepEqual(readEnabledPlugins({ home }), {})
    writeFile(configPath, JSON.stringify({ plugins: "x" }))
    assert.deepEqual(readEnabledPlugins({ home }), {})
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("classifyPluginMode detects direct-read, enable-subagent, and ui-only", () => {
  const direct = makePlugin(["skills/a/SKILL.md"])
  assert.equal(classifyPluginMode({ pluginDir: direct }), "direct-read")

  const capabilityFiles = [
    ["agents/task.md"],
    ["mcp_config.json"],
    ["mcp.json"],
    ["rules/AGENTS.md"],
    ["rules/GEMINI.md"],
    ["hooks.json"],
    ["hooks/hooks.json"],
  ]
  for (const files of capabilityFiles) {
    const dir = makePlugin(files)
    try {
      assert.equal(classifyPluginMode({ pluginDir: dir }), "enable-subagent", files.join(","))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  const empty = tempDir("skills-auto-empty-")
  try {
    assert.equal(classifyPluginMode({ pluginDir: empty }), "ui-only")
  } finally {
    fs.rmSync(empty, { recursive: true, force: true })
  }
  fs.rmSync(direct, { recursive: true, force: true })
})

test("classifyPluginMode ignores upstream and inactive-skills", () => {
  const dir = makePlugin(["skills/upstream/x/SKILL.md", "skills/inactive-skills/y/SKILL.md"])
  try {
    assert.equal(classifyPluginMode({ pluginDir: dir }), "ui-only")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("estimatePlugin counts skill tokens and skips upstream and inactive-skills", () => {
  const dir = makeSizedPlugin([
    ["skills/a/SKILL.md", 400],
    ["skills/b/SKILL.md", 800],
    ["rules/AGENTS.md", 200],
  ])
  try {
    const est = estimatePlugin({ pluginDir: dir, name: "alpha" })
    assert.equal(est.name, "alpha")
    assert.equal(est.dir, dir)
    assert.equal(est.bytes, 1400)
    assert.equal(est.tokens, 350)
    assert.deepEqual(est.skillIds, ["a", "b"])
    assert.equal(est.mode, "enable-subagent")
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  const hidden = makeSizedPlugin([
    ["skills/upstream/a/SKILL.md", 400],
    ["skills/upstream/b/SKILL.md", 800],
  ])
  try {
    const est = estimatePlugin({ pluginDir: hidden, name: "hidden" })
    assert.equal(est.bytes, 0)
    assert.equal(est.tokens, 0)
    assert.deepEqual(est.skillIds, [])
  } finally {
    fs.rmSync(hidden, { recursive: true, force: true })
  }
})

test("scanPlugins merges enabled state and overrides sorted by name", () => {
  const home = tempDir()
  try {
    const pluginsRoot = path.join(home, ".gemini", "config", "plugins")
    writeFile(path.join(pluginsRoot, "beta", "skills", "beta-skill", "SKILL.md"), "beta body")
    writeFile(path.join(pluginsRoot, "alpha", "skills", "alpha-skill", "SKILL.md"), "alpha body")
    writeFile(
      path.join(home, ".gemini", "config", "config.json"),
      JSON.stringify({ plugins: { alpha: { enabled: false } } }),
    )
    const scan = scanPlugins({
      home,
      switcher: {
        ...DEFAULT_CONFIG.switcher,
        overrides: { beta: "ui-only" },
        ignore: ["alpha"],
      },
    })
    assert.equal(scan.ok, true)
    assert.deepEqual(scan.plugins.map((p) => p.name), ["alpha", "beta"])
    const alpha = scan.plugins[0]
    const beta = scan.plugins[1]
    assert.equal(alpha.enabled, false)
    assert.equal(alpha.ignored, true)
    assert.equal(beta.mode, "ui-only")
    assert.equal(beta.modeSource, "override")
    assert.equal(beta.autoMode, "direct-read")

    const unknown = scanPlugins({
      home,
      switcher: { ...DEFAULT_CONFIG.switcher, overrides: { beta: "bogus" } },
    })
    assert.equal(unknown.plugins[1].modeSource, "auto")
    assert.equal(unknown.plugins[1].mode, unknown.plugins[1].autoMode)

    const missingHome = tempDir()
    try {
      assert.deepEqual(scanPlugins({ home: missingHome }), { ok: true, plugins: [] })
    } finally {
      fs.rmSync(missingHome, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test("scanPlugins follows symlinked plugin directories", () => {
  const home = tempDir()
  const linked = makePlugin(["skills/demo/SKILL.md"])
  try {
    const pluginsRoot = path.join(home, ".gemini", "config", "plugins")
    fs.mkdirSync(pluginsRoot, { recursive: true })
    fs.symlinkSync(linked, path.join(pluginsRoot, "skills-auto"), "dir")
    const scan = scanPlugins({ home })
    assert.equal(scan.ok, true)
    assert.deepEqual(scan.plugins.map((plugin) => plugin.name), ["skills-auto"])
    assert.equal(scan.plugins[0].autoMode, "direct-read")
    assert.deepEqual(scan.plugins[0].skillIds, ["demo"])
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(linked, { recursive: true, force: true })
  }
})

test("estimatePlugin follows symlinked skill dirs and survives symlink cycles", () => {
  const dir = makePlugin(["skills/alpha/SKILL.md"])
  const external = makePlugin(["SKILL.md"])
  try {
    fs.symlinkSync(external, path.join(dir, "skills", "linked"), "dir")
    fs.symlinkSync(path.join(dir, "skills"), path.join(dir, "skills", "loop"), "dir")
    const est = estimatePlugin({ pluginDir: dir, name: "cycle" })
    assert.deepEqual(est.skillIds, ["alpha", "linked"])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(external, { recursive: true, force: true })
  }
})

test("formatScanReport renders markdown table with totals", () => {
  const scan = {
    ok: true,
    plugins: [
      {
        name: "alpha",
        enabled: false,
        ignored: false,
        mode: "enable-subagent",
        autoMode: "enable-subagent",
        modeSource: "auto",
        tokens: 1200,
        skillIds: ["alpha-skill"],
      },
      {
        name: "beta",
        enabled: true,
        ignored: false,
        mode: "direct-read",
        autoMode: "direct-read",
        modeSource: "auto",
        tokens: 300,
        skillIds: [],
      },
    ],
  }
  const report = formatScanReport(scan, { thresholdTokens: 800 })
  const lines = report.split("\n")
  assert.equal(lines[0], "| Plugin | Enabled | Mode | Tokens | Skills |")
  assert.equal(lines[1], "| --- | --- | --- | --- | --- |")
  assert.ok(report.includes("| alpha | no | enable-subagent | 1200 | alpha-skill |"))
  assert.ok(report.includes("| Total | 2 plugins | | 1500 | |"))
  assert.ok(report.endsWith("Heavy plugins over 800 tokens: alpha"))

  const light = formatScanReport(scan, { thresholdTokens: 5000 })
  assert.equal(light.includes("Heavy plugins over"), false)
  assert.ok(light.endsWith("| Total | 2 plugins | | 1500 | |"))

  const ignoredScan = {
    ok: true,
    plugins: [{ ...scan.plugins[1], ignored: true }],
  }
  const ignoredReport = formatScanReport(ignoredScan, { thresholdTokens: 800 })
  assert.ok(ignoredReport.includes("| beta | yes | direct-read (ignored) | 300 | - |"))
})

test("disablePlugin uses argument array with shell disabled", () => {
  const calls = []
  const spawnImpl = (...args) => {
    calls.push(args)
    return { status: 0 }
  }
  const result = disablePlugin("alpha", { spawnImpl })
  assert.deepEqual(calls, [
    ["agy", ["plugin", "disable", "alpha"], { encoding: "utf8", shell: false, timeout: 5000 }],
  ])
  assert.deepEqual(result, { ok: true, name: "alpha", status: 0, error: null })
})

test("disablePlugin rejects unsafe names and nonzero exit", () => {
  let calls = 0
  const spawnImpl = () => {
    calls++
    return { status: 0 }
  }
  for (const bad of ["x; rm -rf ~", "", "..", ".", "a b", null]) {
    const result = disablePlugin(bad, { spawnImpl })
    assert.equal(result.ok, false)
    assert.equal(result.error, "invalid-name")
  }
  assert.equal(calls, 0)

  const failed = disablePlugin("alpha", { spawnImpl: () => ({ status: 1 }) })
  assert.equal(failed.ok, false)
  assert.equal(failed.status, 1)

  const thrown = disablePlugin("alpha", {
    spawnImpl: () => {
      throw new Error("boom")
    },
  })
  assert.equal(thrown.ok, false)
  assert.equal(thrown.status, null)
})
