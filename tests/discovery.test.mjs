import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import { discoverSkills, parseFrontmatter, parseSkillFile } from "../lib/discovery.mjs"

function tempDir(prefix = "skills-auto-discovery-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function writeSkill(root, id, frontmatter, body = `Body for ${id}`) {
  const dir = path.join(root, id)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, "SKILL.md")
  fs.writeFileSync(file, `---\n${frontmatter}\n---\n\n${body}\n`)
  return file
}

function makeProjectRoot() {
  const root = tempDir()
  fs.mkdirSync(path.join(root, ".git"), { recursive: true })
  const home = path.join(root, "home")
  fs.mkdirSync(home, { recursive: true })
  return { root, home }
}

test("discovers symlinked skill directories", () => {
  const { root, home } = makeProjectRoot()
  try {
    const skillsRoot = path.join(root, "skills")
    fs.mkdirSync(skillsRoot, { recursive: true })
    const realDir = path.join(root, "real", "linked-skill")
    fs.mkdirSync(realDir, { recursive: true })
    fs.writeFileSync(
      path.join(realDir, "SKILL.md"),
      "---\nname: linked-skill\ndescription: Linked skill from outside the root.\n---\n\nBody\n",
    )
    fs.symlinkSync(realDir, path.join(skillsRoot, "linked-skill"), "dir")

    const skills = discoverSkills({
      cwd: root,
      home,
      includeGlobal: false,
      extraSkillDirs: [skillsRoot],
    })
    assert.deepEqual(skills.map((s) => s.id).sort(), ["linked-skill"])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("symlink cycle terminates and still finds sibling skills", () => {
  const { root, home } = makeProjectRoot()
  try {
    const skillsRoot = path.join(root, "skills")
    writeSkill(skillsRoot, "alpha", "name: alpha\ndescription: Alpha skill for cycle test.")
    fs.symlinkSync(skillsRoot, path.join(skillsRoot, "loop"), "dir")
    const nested = path.join(skillsRoot, "nested")
    fs.mkdirSync(nested, { recursive: true })
    fs.symlinkSync(skillsRoot, path.join(nested, "loop2"), "dir")

    const started = Date.now()
    const skills = discoverSkills({
      cwd: root,
      home,
      includeGlobal: false,
      extraSkillDirs: [skillsRoot],
    })
    const elapsed = Date.now() - started
    assert.deepEqual(skills.map((s) => s.id).sort(), ["alpha"])
    assert.ok(elapsed < 1000, `discovery took ${elapsed}ms`)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("skips disabled plugin skills and includes enabled ones", () => {
  const { root, home } = makeProjectRoot()
  try {
    const plugins = path.join(home, ".gemini", "config", "plugins")

    const foo = path.join(plugins, "foo")
    writeSkill(path.join(foo, "skills"), "foo-skill", "name: foo-skill\ndescription: Disabled plugin skill.")
    fs.writeFileSync(path.join(foo, "plugin.json"), JSON.stringify({ disabled: true }))

    const bar = path.join(plugins, "bar")
    writeSkill(path.join(bar, "skills"), "bar-skill", "name: bar-skill\ndescription: Enabled plugin skill.")
    fs.writeFileSync(path.join(bar, "plugin.json"), "{}")

    const baz = path.join(plugins, "baz")
    writeSkill(path.join(baz, "skills"), "baz-skill", "name: baz-skill\ndescription: Invalid manifest skill.")
    fs.writeFileSync(path.join(baz, "plugin.json"), "{not valid json")

    const skills = discoverSkills({ cwd: root, home, includeGlobal: true })
    const ids = skills.map((s) => s.id)
    assert.ok(ids.includes("bar-skill"))
    assert.ok(ids.includes("baz-skill"))
    assert.equal(ids.includes("foo-skill"), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("includeGlobal false stops at project root", () => {
  const tmp = tempDir()
  try {
    const home = path.join(tmp, "home")
    writeSkill(path.join(home, ".agents", "skills"), "home-skill", "name: home-skill\ndescription: Home level skill.")
    const parentDir = path.join(tmp, "work")
    writeSkill(path.join(parentDir, ".agents", "skills"), "parent-skill", "name: parent-skill\ndescription: Parent dir skill.")
    const repoDir = path.join(parentDir, "repo")
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true })
    writeSkill(path.join(repoDir, ".claude", "skills"), "repo-skill", "name: repo-skill\ndescription: Repo level skill.")

    const skills = discoverSkills({ cwd: repoDir, home, includeGlobal: false })
    const ids = skills.map((s) => s.id)
    assert.ok(ids.includes("repo-skill"))
    assert.equal(ids.includes("parent-skill"), false)
    assert.equal(ids.includes("home-skill"), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("includeGlobal false stops when parent is home", () => {
  const tmp = tempDir()
  try {
    const home = path.join(tmp, "home")
    writeSkill(path.join(home, ".agents", "skills"), "home-skill", "name: home-skill\ndescription: Home level skill.")
    const proj = path.join(home, "proj")
    writeSkill(path.join(proj, ".agents", "skills"), "proj-skill", "name: proj-skill\ndescription: Project level skill.")
    const sub = path.join(proj, "sub")
    fs.mkdirSync(sub, { recursive: true })
    writeSkill(path.join(sub, ".claude", "skills"), "sub-skill", "name: sub-skill\ndescription: Sub project skill.")

    const skills = discoverSkills({ cwd: sub, home, includeGlobal: false })
    const ids = skills.map((s) => s.id)
    assert.ok(ids.includes("sub-skill"))
    assert.ok(ids.includes("proj-skill"))
    assert.equal(ids.includes("home-skill"), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("includeGlobal false with cwd equal to home does not walk above home", () => {
  const tmp = tempDir()
  try {
    const home = path.join(tmp, "home")
    writeSkill(
      path.join(tmp, ".agents", "skills"),
      "above-home-skill",
      "name: above-home-skill\ndescription: Skill above the home directory.",
    )
    writeSkill(
      path.join(home, ".agents", "skills"),
      "home-skill",
      "name: home-skill\ndescription: Home level skill.",
    )
    const skills = discoverSkills({ cwd: home, home, includeGlobal: false })
    const ids = skills.map((s) => s.id)
    assert.ok(ids.includes("home-skill"))
    assert.equal(ids.includes("above-home-skill"), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test("parses inline flow list with quoted hash and trailing comment", () => {
  const parsed = parseFrontmatter(
    ['---', "name: flow", 'triggers: ["literal # tag", build] # trailing', "---", "", "Body"].join("\n"),
  )
  assert.deepEqual(parsed.data.triggers, ["literal # tag", "build"])
})

test("parses plain multi-line description with inline comment", () => {
  const parsed = parseFrontmatter(
    [
      "---",
      "name: banner-design",
      "description: Design banners for social media",
      "  and print # trailing note",
      "triggers:",
      "  - social banner",
      "  - bikin banner # trigger",
      "---",
      "",
      "Body",
    ].join("\n"),
  )
  assert.equal(parsed.data.description, "Design banners for social media and print")
  assert.deepEqual(parsed.data.triggers, ["social banner", "bikin banner"])

  const quoted = parseFrontmatter('---\nname: q\ndescription: "a # b"\n---\nBody\n')
  assert.equal(quoted.data.description, "a # b")

  const block = parseFrontmatter(
    ["---", "name: b", "description: |", "  First line # not a comment", "  Second line", "---", "Body"].join("\n"),
  )
  assert.equal(block.data.description, "First line # not a comment\nSecond line")
})

test("parses plain multi-line description after empty key", () => {
  const { root, home } = makeProjectRoot()
  try {
    const skillsRoot = path.join(root, "skills")
    writeSkill(
      skillsRoot,
      "empty-form",
      "name: empty-form\ndescription:\n  First line\n  second line\ntriggers:\n  - alpha beta",
    )
    writeSkill(
      skillsRoot,
      "inline-form",
      "name: inline-form\ndescription: First line\n  second line\ntriggers:\n  - alpha beta",
    )

    const skills = discoverSkills({
      cwd: root,
      home,
      includeGlobal: false,
      extraSkillDirs: [skillsRoot],
    })
    const byId = Object.fromEntries(skills.map((s) => [s.id, s]))
    assert.ok(byId["empty-form"])
    assert.ok(byId["inline-form"])
    assert.equal(byId["empty-form"].description, "First line second line")
    assert.equal(byId["inline-form"].description, "First line second line")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("preserves disable-model-invocation and trigger parsing", () => {
  const { root, home } = makeProjectRoot()
  try {
    const skillsRoot = path.join(root, "skills")
    const hiddenFile = writeSkill(
      skillsRoot,
      "hidden",
      "name: hidden\ndescription: A skill that must not auto invoke.\ntriggers:\n  - one trigger\n  - two trigger\ndisable-model-invocation: true",
    )
    const hidden = parseSkillFile(hiddenFile, "hidden")
    assert.equal(hidden.triggers.length, 2)
    assert.deepEqual(hidden.triggers, ["one trigger", "two trigger"])
    assert.equal(hidden.autoInvoke, false)

    fs.writeFileSync(
      path.join(skillsRoot, "standalone.md"),
      "---\nname: standalone name\ndescription: Standalone markdown skill at depth zero.\n---\n\nBody\n",
    )
    const skills = discoverSkills({
      cwd: root,
      home,
      includeGlobal: false,
      extraSkillDirs: [skillsRoot],
    })
    const ids = skills.map((s) => s.id)
    assert.ok(ids.includes("standalone"))
    assert.equal(ids.includes("hidden"), false)
    const standalone = skills.find((s) => s.id === "standalone")
    assert.equal(standalone.name, "standalone name")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
