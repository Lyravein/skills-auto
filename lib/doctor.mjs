import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DEFAULT_CONFIG, loadConfig } from "./config.mjs"
import { discoverSkills } from "./discovery.mjs"
import { scanPlugins } from "./plugins.mjs"
import { vectorCachePath } from "./embedding.mjs"
import { isLocalHost } from "./llm.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"))
const object = (value) => value && typeof value === "object" && !Array.isArray(value)

function valid(value, defaults) {
  if (Array.isArray(defaults)) return Array.isArray(value) && value.every((v) => typeof v === "string")
  if (!object(defaults)) return typeof value === typeof defaults
  return object(value) &&
    Object.entries(defaults).every(([key, expected]) => !Object.hasOwn(value, key) || valid(value[key], expected))
}

function storage(label, dir) {
  try {
    let parent = path.resolve(dir)
    while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent)
    if (!fs.statSync(parent).isDirectory()) throw new Error()
    fs.accessSync(parent, fs.constants.W_OK | fs.constants.X_OK)
    return parent === path.resolve(dir)
      ? `PROVEN ${label} write permission`
      : `MISSING ${label} directory, parent writable; run a route`
  } catch {
    return `FAILED ${label}: check directory ownership and write permission`
  }
}

function packageEntry(entry, dir) {
  if (typeof entry !== "string") return false
  if (/^skills-auto(?:@|$)/.test(entry)) return true
  try {
    // Compare declarations without loading code or traversing user-supplied paths.
    const target = entry.startsWith("file:") ? fileURLToPath(entry) : entry
    return (path.isAbsolute(target) || target.startsWith(".")) && path.resolve(dir, target) === path.resolve(root)
  } catch {
    return false
  }
}

function registration(host, plugins) {
  const home = os.homedir()
  const oc = host === "opencode"
  const expected = path.join(root, oc ? "adapters/opencode/skills-auto.js" : "adapters/antigravity-native")
  const base = process.env.XDG_CONFIG_HOME || path.join(home, ".config")
  const locations = oc ? [path.resolve(".opencode"), path.join(base, "opencode")] : [path.join(home, ".gemini/config")]
  let failure
  for (const dir of locations) {
    const link = path.join(dir, "plugins", oc ? "skills-auto.js" : "skills-auto")
    try {
      const stat = fs.lstatSync(link, { throwIfNoEntry: false })
      if (!stat) {
        if (oc) {
          const file = path.join(dir, "opencode.json")
          const config = fs.existsSync(file) ? json(file) : {}
          const packages = config.plugins ?? config.plugin ?? []
          if (Array.isArray(packages) && packages.some((p) => packageEntry(p, dir))) {
            return "CONFIGURED opencode package, verify with opencode plugin list and status"
          }
        }
        continue
      }
      if (fs.realpathSync(link) !== fs.realpathSync(expected)) {
        failure = `FAILED ${host}: check plugin target against ${expected}`
        continue
      }
      if (!oc) {
        const hooks = json(path.join(link, "hooks.json"))["skills-auto"]
        const config = path.join(dir, "config.json")
        if (fs.existsSync(config)) json(config)
        if (
          !plugins.find((p) => p.name === "skills-auto")?.enabled || !hooks.enabled ||
          !hooks.PreInvocation?.some((h) => h.command === "node ./route.mjs") ||
          !fs.existsSync(path.join(link, "route.mjs"))
        ) {
          return "FAILED antigravity: check plugin enablement and PreInvocation command"
        }
      }
      return `CONFIGURED ${host} ${stat.isSymbolicLink() ? "symlink" : "entry"} -> ${expected}; verify live with status`
    } catch {
      failure = `FAILED ${host}: check plugin link, manifest and host JSON or JSONC`
    }
  }
  return failure || `MISSING ${host} standard registration; check ${oc ? "opencode plugin list and JSONC" : "agy plugin list"}`
}

async function ollama(embedding) {
  try {
    const url = new URL(embedding.baseUrl)
    if (!isLocalHost(url)) {
      return "CONFIGURED remote embedding endpoint, probe skipped"
    }
    if (url.username || url.password || url.search || url.hash) throw new Error()
    url.pathname = url.pathname.replace(/\/$/, "") + "/api/tags"
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(2000) })
    if (
      response.ok &&
      (await response.json()).models.some((m) => m.name === embedding.model || m.name === `${embedding.model}:latest`)
    ) {
      return "PROVEN local Ollama lists configured model"
    }
  } catch { /* Never echo URLs or response bodies. */ }
  return "FAILED Ollama: check local service and ollama list"
}

async function synthetic(route, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skills-doctor-"))
  try {
    for (
      const [label, prompt, id, layer] of [["exact", "/caveman", "caveman", "exact"], [
        "natural",
        "Create promotional posters for social media with readable typography",
        "banner-design",
        "lexical",
      ]]
    ) {
      const result = await route({
        prompt,
        cwd: dir,
        home: dir,
        stateDir: dir,
        sessionId: label,
        trace: false,
        config: DEFAULT_CONFIG,
        includeGlobal: false,
        extraSkillDirs: [path.join(root, "eval/fixtures/skills")],
      })
      lines.push(
        result.skill?.id === id && result.layer === layer && result.injection
          ? `PROVEN synthetic ${label} (${layer}, isolated fixtures)`
          : `FAILED synthetic ${label}: verify eval fixtures and run npm test`,
      )
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export async function doctor({ host, route }) {
  const home = os.homedir()
  const lines = []
  try {
    fs.accessSync(process.execPath, fs.constants.X_OK)
    if (Number(process.versions.node.split(".")[0]) < 20) throw new Error()
    lines.push(`PROVEN Node ${process.version} ${process.execPath}`)
  } catch {
    lines.push("FAILED Node: resolve node >=20 on PATH")
  }
  try {
    const pkg = json(path.join(root, "package.json"))
    const core = path.resolve(root, pkg.exports["./core"])
    if (
      pkg.name !== "skills-auto" || typeof route !== "function" || !fs.existsSync(core) ||
      (process.env.SKILLS_AUTO_CORE && fs.realpathSync(process.env.SKILLS_AUTO_CORE) !== fs.realpathSync(core))
    ) throw new Error()
    lines.push(`PROVEN package skills-auto ${pkg.version} core=${core}`)
  } catch {
    lines.push("FAILED package: check layout and SKILLS_AUTO_CORE")
  }
  const file = process.env.SKILLS_AUTO_CONFIG || path.join(root, "config.json")
  let config = DEFAULT_CONFIG
  try {
    if (fs.existsSync(file)) {
      if (!valid(json(file), DEFAULT_CONFIG)) throw new Error()
      config = loadConfig()
      lines.push("PROVEN config JSON and known field types")
    } else lines.push("MISSING config: using defaults; check SKILLS_AUTO_CONFIG if unexpected")
  } catch {
    lines.push("FAILED config: validate JSON and field types; diagnostics using defaults")
  }
  const dir = process.env.SKILLS_AUTO_STATE_DIR || config.stateDir || path.join(os.tmpdir(), "skills-auto")
  lines.push(
    storage("state", dir),
    storage("trace", process.env.SKILLS_AUTO_TRACE_DIR || path.join(dir, "trace")),
    storage("cache", path.dirname(vectorCachePath({ embedding: config.embedding }))),
  )
  if (process.env.SKILLS_AUTO_TRACE === "0") lines.push("CONFIGURED trace disabled")
  if (config.embedding.enabled) lines.push(await ollama(config.embedding))
  else lines.push("CONFIGURED embedding disabled")
  const { llm, switcher } = config
  if (!llm.enabled) lines.push("CONFIGURED LLM disabled")
  else {
    try {
      const url = new URL(llm.baseUrl)
      if (!llm.model || (!process.env[llm.apiKeyEnv] && !isLocalHost(url))) {
        throw new Error()
      }
      lines.push("CONFIGURED LLM endpoint and model; no request sent")
    } catch {
      lines.push("FAILED LLM: check endpoint, model and key environment variable")
    }
  }
  for (const name of host && host !== "default" ? [host] : ["opencode", "antigravity"]) {
    const plugins = name === "antigravity" ? scanPlugins({ home, switcher }).plugins : []
    lines.push(registration(name, plugins))
    if (name === "antigravity") {
      const active = plugins.filter((p) => p.enabled)
      lines.push(
        `CONFIGURED switcher=${switcher.enabled} active=${active.length}/${plugins.length} estimated active tokens=${
          active.reduce((sum, p) => sum + p.tokens, 0)
        } heavy threshold=${switcher.thresholdTokens}`,
      )
    }
    const diagnostics = []
    try {
      const skills = discoverSkills({ host: name, config, diagnostics })
      lines.push(`PROVEN ${name} discovery=${skills.length}`)
      for (const d of diagnostics) {
        const label = d.root.replace(home, "~").replace(/[\r\n]/g, "")
        if (!d.exists) {
          if (config.extraSkillDirs.some((p) => path.resolve(p.replace(/^~/, home)) === d.root)) {
            lines.push("MISSING extra skill root: check extraSkillDirs")
          }
          continue
        }
        const skipped = d.skipped.map((s) => `${s.reason}:${/^[\w.-]+$/.test(s.id) ? s.id : "?"}`)
        lines.push(`  ${label}: ${d.count}${skipped.length ? " skipped=" + skipped.join(",") : ""}`)
      }
    } catch {
      lines.push(`FAILED ${name} discovery: check roots and switcher configuration`)
    }
  }
  try {
    await synthetic(route, lines)
  } catch {
    lines.push("FAILED synthetic routing: check temporary storage and run npm test")
  }
  return lines.join("\n")
}
