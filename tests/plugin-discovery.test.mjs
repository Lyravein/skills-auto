import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { DEFAULT_CONFIG } from "../lib/config.mjs"
import { discoverSkills } from "../lib/discovery.mjs"

function tempDir(prefix = "skills-auto-plugin-discovery-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

function writeSkillFile(dir, id) {
  writeFile(
    path.join(dir, "SKILL.md"),
    `---\nname: ${id}\ndescription: Skill ${id} used by plugin discovery tests.\n---\n\nBody for ${id}\n`,
  )
}

function writePluginSkill(pluginDir, id) {
  writeSkillFile(path.join(pluginDir, "skills", id), id)
}

function makeFixture() {
  const root = tempDir()
  fs.mkdirSync(path.join(root, ".git"), { recursive: true })
  const home = path.join(root, "home")
  const plugins = path.join(home, ".gemini", "config", "plugins")
  fs.mkdirSync(plugins, { recursive: true })
  return { root, home, plugins }
}

function writePluginConfig(home, plugins) {
  writeFile(
    path.join(home, ".gemini", "config", "config.json"),
    JSON.stringify({ plugins }),
  )
}

function discover(home, root, switcher = {}) {
  return discoverSkills({
    cwd: root,
    home,
    includeGlobal: true,
    config: { ...DEFAULT_CONFIG, switcher: { ...DEFAULT_CONFIG.switcher, ...switcher } },
  })
}

function idsOf(skills) {
  return skills.map((skill) => skill.id)
}

test("disabled plugin is skipped when switcher.enabled is false", () => {
  const { root, home, plugins } = makeFixture()
  try {
    writePluginConfig(home, { alpha: { enabled: false }, beta: { enabled: true } })
    writePluginSkill(path.join(plugins, "alpha"), "alpha-skill")
    writePluginSkill(path.join(plugins, "beta"), "beta-skill")

    const found = idsOf(discover(home, root, { enabled: false }))
    assert.ok(found.includes("beta-skill"))
    assert.equal(found.includes("alpha-skill"), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("disabled direct-read and enable-subagent plugins are included with metadata", () => {
  const { root, home, plugins } = makeFixture()
  try {
    writePluginConfig(home, {
      alpha: { enabled: false },
      beta: { enabled: true },
      gamma: { enabled: false },
    })
    writePluginSkill(path.join(plugins, "alpha"), "alpha-skill")
    writePluginSkill(path.join(plugins, "beta"), "beta-skill")
    writePluginSkill(path.join(plugins, "gamma"), "gamma-skill")
    writeFile(path.join(plugins, "gamma", "mcp.json"), "{}")

    const skills = discover(home, root, { enabled: true })
    const found = idsOf(skills)
    assert.ok(found.includes("alpha-skill"))
    assert.ok(found.includes("beta-skill"))
    assert.ok(found.includes("gamma-skill"))
    const byId = Object.fromEntries(skills.map((skill) => [skill.id, skill]))
    assert.deepEqual(byId["alpha-skill"].plugin, { name: "alpha", enabled: false, mode: "direct-read" })
    assert.deepEqual(byId["gamma-skill"].plugin, { name: "gamma", enabled: false, mode: "enable-subagent" })
    assert.equal(byId["beta-skill"].plugin.enabled, true)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("disabled ui-only plugin stays excluded when switcher is enabled", () => {
  const { root, home, plugins } = makeFixture()
  try {
    writePluginConfig(home, { ghost: { enabled: false }, empty: { enabled: true } })
    fs.mkdirSync(path.join(plugins, "ghost"), { recursive: true })
    writeFile(path.join(plugins, "empty", "README.md"), "No skills or capabilities here.\n")
    writePluginSkill(path.join(plugins, "good"), "good-skill")

    const found = idsOf(discover(home, root, { enabled: true }))
    assert.ok(found.includes("good-skill"))
    assert.equal(found.some((id) => id.includes("ghost") || id.includes("empty")), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("upstream and inactive-skills plugin folders are not indexed", () => {
  const { root, home, plugins } = makeFixture()
  try {
    writePluginConfig(home, { alpha: { enabled: true } })
    const alpha = path.join(plugins, "alpha")
    writePluginSkill(alpha, "alpha-skill")
    writeSkillFile(path.join(alpha, "skills", "upstream", "x"), "x")
    writeSkillFile(path.join(alpha, "skills", "inactive-skills", "y"), "y")

    const found = idsOf(discover(home, root, { enabled: true }))
    assert.ok(found.includes("alpha-skill"))
    assert.equal(found.includes("x"), false)
    assert.equal(found.includes("y"), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("plugin.json disabled true is skipped when switcher is disabled", () => {
  const { root, home, plugins } = makeFixture()
  try {
    const foo = path.join(plugins, "foo")
    writePluginSkill(foo, "foo-skill")
    writeFile(path.join(foo, "plugin.json"), JSON.stringify({ disabled: true }))
    const bar = path.join(plugins, "bar")
    writePluginSkill(bar, "bar-skill")
    writeFile(path.join(bar, "plugin.json"), "{}")

    const found = idsOf(discover(home, root))
    assert.ok(found.includes("bar-skill"))
    assert.equal(found.includes("foo-skill"), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("disabled plugin from plugin.json only is included when switcher is enabled", () => {
  const { root, home, plugins } = makeFixture()
  try {
    const foo = path.join(plugins, "foo")
    writePluginSkill(foo, "foo-skill")
    writeFile(path.join(foo, "plugin.json"), JSON.stringify({ disabled: true }))

    const skills = discover(home, root, { enabled: true })
    const found = idsOf(skills)
    assert.ok(found.includes("foo-skill"))
    const fooSkill = skills.find((skill) => skill.id === "foo-skill")
    assert.deepEqual(fooSkill.plugin, { name: "foo", enabled: false, mode: "direct-read" })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("enabled plugin skills carry enabled true metadata", () => {
  const { root, home, plugins } = makeFixture()
  try {
    writePluginConfig(home, { beta: { enabled: true } })
    writePluginSkill(path.join(plugins, "beta"), "beta-skill")

    const skills = discover(home, root)
    const beta = skills.find((skill) => skill.id === "beta-skill")
    assert.ok(beta)
    assert.deepEqual(beta.plugin, { name: "beta", enabled: true, mode: "direct-read" })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("self-plugin skills-auto is skipped even when enabled", () => {
  const { root, home, plugins } = makeFixture()
  try {
    writePluginConfig(home, { "skills-auto": { enabled: true } })
    const self = path.join(plugins, "skills-auto")
    writePluginSkill(self, "switch-use")
    writePluginSkill(self, "switch-reset")
    writePluginSkill(path.join(plugins, "other"), "other-skill")

    const enabled = idsOf(discover(home, root, { enabled: true }))
    assert.ok(enabled.includes("other-skill"))
    assert.equal(enabled.includes("switch-use"), false)
    assert.equal(enabled.includes("switch-reset"), false)

    const disabled = idsOf(discover(home, root))
    assert.ok(disabled.includes("other-skill"))
    assert.equal(disabled.includes("switch-use"), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function writeHostFixture(root, home, plugins) {
  const extra = path.join(root, "extra-skills")
  writeSkillFile(path.join(home, ".agents", "skills", "agents-global"), "agents-global")
  writeSkillFile(path.join(home, ".config", "opencode", "skills", "oc-config-global"), "oc-config-global")
  writeSkillFile(path.join(home, ".opencode", "skills", "oc-home-global"), "oc-home-global")
  writeSkillFile(path.join(home, ".claude", "skills", "claude-global"), "claude-global")
  writeSkillFile(path.join(home, ".gemini", "config", "skills", "gemini-config"), "gemini-config")
  writeSkillFile(path.join(home, ".gemini", "antigravity", "skills", "gemini-antigravity"), "gemini-antigravity")
  writeSkillFile(path.join(root, ".agents", "skills", "proj-agents"), "proj-agents")
  writeSkillFile(path.join(root, ".opencode", "skills", "proj-opencode"), "proj-opencode")
  writeSkillFile(path.join(root, ".gemini", "antigravity", "skills", "proj-gemini"), "proj-gemini")
  writeSkillFile(path.join(extra, "extra-skill"), "extra-skill")
  writePluginConfig(home, { alpha: { enabled: true }, beta: { enabled: false } })
  writePluginSkill(path.join(plugins, "alpha"), "alpha-skill")
  writePluginSkill(path.join(plugins, "beta"), "beta-skill")
  return extra
}

test("host opencode excludes .gemini global subdirs and plugin skills", () => {
  const { root, home, plugins } = makeFixture()
  try {
    const extra = writeHostFixture(root, home, plugins)
    const skills = discoverSkills({
      cwd: root,
      home,
      includeGlobal: true,
      extraSkillDirs: [extra],
      host: "opencode",
      config: { ...DEFAULT_CONFIG, switcher: { ...DEFAULT_CONFIG.switcher, enabled: true } },
    })
    const found = idsOf(skills)
    for (const expected of [
      "agents-global",
      "oc-config-global",
      "oc-home-global",
      "claude-global",
      "proj-agents",
      "proj-opencode",
      "extra-skill",
    ]) {
      assert.ok(found.includes(expected), `missing ${expected}`)
    }
    for (const excluded of [
      "alpha-skill",
      "beta-skill",
      "gemini-config",
      "gemini-antigravity",
      "proj-gemini",
    ]) {
      assert.equal(found.includes(excluded), false, `unexpected ${excluded}`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("default and antigravity hosts keep .gemini global subdirs and plugin skills", () => {
  const { root, home, plugins } = makeFixture()
  try {
    writeHostFixture(root, home, plugins)
    for (const host of ["", "default", "antigravity"]) {
      const found = idsOf(discoverSkills({
        cwd: root,
        home,
        includeGlobal: true,
        host,
        config: { ...DEFAULT_CONFIG, switcher: { ...DEFAULT_CONFIG.switcher, enabled: true } },
      }))
      for (const expected of ["alpha-skill", "beta-skill", "gemini-config", "gemini-antigravity"]) {
        assert.ok(found.includes(expected), `host "${host}" missing ${expected}`)
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})