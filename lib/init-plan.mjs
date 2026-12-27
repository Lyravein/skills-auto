import fs from "node:fs"
import path from "node:path"
import { DEFAULT_CONFIG, mergeConfig, normalizeCache, normalizeInjection, normalizeSystemOne } from "./config.mjs"
import { inspectSymlinkAction, formatManualHostInstructions } from "./init-hosts.mjs"

const isObject = (value) => value && typeof value === "object" && !Array.isArray(value)
const clone = (value) => JSON.parse(JSON.stringify(value))
const own = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function configChanges(before, after, prefix = "") {
  const changes = []
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
    const name = prefix ? `${prefix}.${key}` : key
    if (/(key|token|secret|password)/i.test(key) && !/apiKeyEnv$/i.test(key)) continue
    const oldValue = before?.[key], newValue = after?.[key]
    if (isObject(oldValue) || isObject(newValue)) {
      changes.push(...configChanges(isObject(oldValue) ? oldValue : {}, isObject(newValue) ? newValue : {}, name))
    }
    else if (JSON.stringify(oldValue) !== JSON.stringify(newValue)) {
      const display = (value) => {
        if (/apiKeyEnv$/i.test(key)) return value || "(empty)"
        if (typeof value === "string" && /(?:https?:\/\/)[^/@]+@/i.test(value)) return '[URL credentials redacted]'
        return JSON.stringify(value)
      }
      changes.push(`${name}: ${display(oldValue)} -> ${display(newValue)}`)
    }
  }
  return changes
}

function applyPatch(target, patch) {
  for (const [key, value] of Object.entries(patch)) {
    target[key] = isObject(value) ? applyPatch({ ...(isObject(target[key]) ? target[key] : {}) }, value) : value
  }
  return target
}

export function buildInitPlan({ hosts = [], routing = {}, configPath, home, pkgRoot, forceSymlink = false, stamp = String(Date.now()) }) {
  let existing = null
  let exists = false
  try {
    const raw = fs.readFileSync(configPath, "utf8")
    exists = true
    existing = JSON.parse(raw)
    if (!isObject(existing)) throw new Error("The existing config must be a JSON object")
  } catch (error) {
    if (error.code !== "ENOENT") return { ok: false, errors: [`Cannot safely update ${configPath}: ${error.message}`] }
  }
  const base = mergeConfig(clone(DEFAULT_CONFIG), existing ?? {})
  const patch = {}
  const selected = routing
  if (own(selected, "embedding")) patch.embedding = { ...base.embedding, enabled: selected.embedding === true }
  if (own(selected, "llmBaseUrl") || own(selected, "llmModel") || own(selected, "llmApiKeyEnv")) {
    const llm = { ...base.llm }
    if (own(selected, "llmBaseUrl")) llm.baseUrl = selected.llmBaseUrl
    if (own(selected, "llmModel")) llm.model = selected.llmModel
    if (own(selected, "llmApiKeyEnv")) llm.apiKeyEnv = selected.llmApiKeyEnv
    if (llm.apiKeyEnv && !/^[A-Z_][A-Z0-9_]{0,63}$/.test(llm.apiKeyEnv)) {
      return { ok: false, errors: ["llm.apiKeyEnv must be an environment variable name, not a raw API key"] }
    }
    if (llm.baseUrl) {
      try {
        const url = new URL(llm.baseUrl)
        if (url.username || url.password || url.search || url.hash) return { ok: false, errors: ["llm.baseUrl must not contain credentials, query parameters, or fragments; use llm.apiKeyEnv"] }
      } catch { return { ok: false, errors: ["llm.baseUrl must be a valid URL"] } }
    }
    llm.enabled = Boolean(llm.baseUrl && llm.model)
    patch.llm = llm
  }
  if (own(selected, "systemOneEndpoint") || own(selected, "systemOneModel") || own(selected, "systemOneApiKeyEnv")) {
    const systemOne = { ...base.systemOne }
    if (own(selected, "systemOneEndpoint")) systemOne.endpoint = selected.systemOneEndpoint
    if (own(selected, "systemOneModel")) systemOne.model = selected.systemOneModel
    if (own(selected, "systemOneApiKeyEnv")) systemOne.apiKeyEnv = selected.systemOneApiKeyEnv
    if (systemOne.apiKeyEnv && !/^[A-Z_][A-Z0-9_]{0,63}$/.test(systemOne.apiKeyEnv)) {
      return { ok: false, errors: ["systemOne.apiKeyEnv must be an environment variable name, not a raw API key"] }
    }
    if (systemOne.endpoint) {
      try {
        const url = new URL(systemOne.endpoint)
        if (url.username || url.password) return { ok: false, errors: ["systemOne.endpoint must not contain credentials; use systemOne.apiKeyEnv"] }
      } catch { return { ok: false, errors: ["systemOne.endpoint must be a valid URL"] } }
    }
    if (systemOne.endpoint && !normalizeSystemOne(systemOne).endpoint) {
      return { ok: false, errors: ["systemOne.endpoint is invalid; use HTTPS or a loopback HTTP URL without query parameters"] }
    }
    systemOne.enabled = Boolean(systemOne.endpoint && systemOne.model)
    patch.systemOne = systemOne
  }
  if (own(selected, "summary")) patch.injection = { ...base.injection, summary: { ...base.injection.summary, enabled: selected.summary === true } }
  if (own(selected, "lexicalOnly") && selected.lexicalOnly) {
    patch.embedding = { ...base.embedding, enabled: false }
    patch.llm = { ...base.llm, enabled: false }
    patch.systemOne = { ...base.systemOne, enabled: false }
    patch.injection = { ...base.injection, summary: { ...base.injection.summary, enabled: false } }
    patch.switcher = { ...base.switcher, enabled: false, autoDisable: "manual" }
  }
  if (own(selected, "switcher")) patch.switcher = { ...base.switcher, enabled: selected.switcher === true }

  const candidate = applyPatch(clone(existing ?? DEFAULT_CONFIG), patch)
  const validated = mergeConfig(clone(DEFAULT_CONFIG), candidate)
  const config = candidate
  normalizeSystemOne(validated.systemOne)
  normalizeInjection(validated.injection)
  normalizeCache(validated.cache)
  if (own(patch, "systemOne")) config.systemOne = { ...candidate.systemOne, ...normalizeSystemOne(validated.systemOne) }
  if (own(patch, "injection")) {
    config.injection = { ...candidate.injection, summary: { ...candidate.injection.summary, ...normalizeInjection(validated.injection).summary } }
  }
  const content = `${JSON.stringify(config, null, 2)}\n`
  const oldContent = exists ? `${JSON.stringify(existing, null, 2)}\n` : null
  const configAction = !exists ? "create" : content === oldContent ? "noop" : "update"
  const diff = configChanges(existing ?? {}, config)
  const symlinks = []
  for (const host of hosts) {
    let linkPath, targetPath
    if (host === "opencode") {
      linkPath = path.join(home, ".config/opencode/plugins/skills-auto.js")
      targetPath = path.join(pkgRoot, "adapters/opencode/skills-auto.js")
    } else if (host === "antigravity") {
      linkPath = path.join(home, ".gemini/config/plugins/skills-auto")
      targetPath = path.join(pkgRoot, "adapters/antigravity-native")
    } else continue
    const action = inspectSymlinkAction(linkPath, targetPath)
    symlinks.push({ ...action, forceSymlink })
  }
  const conflicts = symlinks.filter((action) => action.kind === "conflict-file" || action.kind === "conflict-symlink")
  const untouched = ["threshold", "margin", "disabledSkills", "extraSkillDirs", "switcher.keep/ignore", "injection", "embedding", "llm", "systemOne", "cache"]
    .filter((name) => !Object.keys(patch).some((key) => name === key || name.startsWith(`${key}.`)))
  return {
    ok: true, errors: [], hosts, configPath, config, configContent: content, configAction, diff,
    backupPath: configAction === "update" ? `${configPath}.bak.${stamp}` : null,
    symlinks, conflicts, untouched, forceSymlink,
    manual: hosts.filter((host) => host === "claude" || host === "portable").map((host) => formatManualHostInstructions(host, pkgRoot)),
    notes: ["Lexical routing is the baseline.", "Embedding is opt-in and cache remains enabled by default; disable with cache.enabled=false or SKILLS_AUTO_DISCOVERY_CACHE=0.", "System One is shadow mode and never changes routing.", formatManualHostInstructions("antigravity-app", pkgRoot)],
  }
}

export function formatInitPlan(plan) {
  if (!plan.ok) return `Setup cannot continue:\n${plan.errors.map((error) => `- ${error}`).join("\n")}`
  const lines = [`Setup preview`, `Config ${plan.configAction}: ${plan.configPath}`]
  if (plan.configAction !== "noop") lines.push(...plan.diff.map((line) => `  ${line}`))
  if (plan.backupPath) lines.push(`Backup: ${plan.backupPath}`)
  for (const action of plan.symlinks) lines.push(`Symlink ${action.kind}: ${action.linkPath} -> ${action.targetPath}${action.existingTarget ? ` (currently ${action.existingTarget})` : ""}`)
  if (plan.symlinks.length) lines.push("Host plugin manifests and hooks remain in the package; no host JSON config is rewritten.")
  for (const conflict of plan.conflicts) lines.push(`CONFLICT ${conflict.kind}: ${conflict.linkPath}`)
  if (plan.untouched.length) lines.push(`Untouched config sections: ${plan.untouched.join(", ")}`)
  lines.push(...plan.notes.map((note) => `Note: ${note}`), ...plan.manual.map((note) => `Manual: ${note}`))
  return lines.join("\n")
}
