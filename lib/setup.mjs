// One-command Ollama setup: probe, conditional pull, embed smoke test, and
// atomic config merge. Zero dependencies, Node.js >= 20 built-ins only.
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import { DEFAULT_CONFIG } from "./config.mjs"
import { embedTexts } from "./embedding.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const LOG_PREFIX = "skills-route setup: "
const PROBE_TIMEOUT_MS = 2000
// Cold Vulkan shader compiles and first model loads can take far longer than 2s.
export const DEFAULT_EMBED_TIMEOUT_MS = 30000
const SMOKE_TEXT = "skills-auto setup smoke test"

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : ""
}

// Trim trailing slashes without regex backtracking.
function trimSlash(url) {
  let end = url.length
  while (end > 0 && url[end - 1] === "/") end -= 1
  return url.slice(0, end)
}

export function resolveConfigPath({ config, env = process.env } = {}) {
  const fromFlag = nonEmptyString(config)
  if (fromFlag) return path.resolve(fromFlag)
  const fromEnv = nonEmptyString(env?.SKILLS_AUTO_CONFIG)
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(PKG_ROOT, "config.json")
}

export function defaultRunPull(model, { spawnImpl = spawnSync } = {}) {
  return spawnImpl("ollama", ["pull", model], { stdio: "inherit", shell: false })
}

// Reads the target config once. A corrupt or non-object file is flagged so the
// requested values fall back to defaults while the write step refuses to run.
function readTargetConfig(configPath) {
  if (!fs.existsSync(configPath)) return { exists: false, value: null, invalid: false }
  const raw = fs.readFileSync(configPath, "utf8")
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { exists: true, value: null, invalid: true }
  }
  if (!isPlainObject(parsed)) return { exists: true, value: null, invalid: true }
  return { exists: true, value: parsed, invalid: false }
}

function mergeEmbedding(existing, { baseUrl, model }) {
  if (!isPlainObject(existing)) return { embedding: { enabled: true, baseUrl, model } }
  const embedding = isPlainObject(existing.embedding) ? existing.embedding : {}
  return { ...existing, embedding: { ...embedding, enabled: true, baseUrl, model } }
}

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`
  try {
    fs.writeFileSync(tmp, content, "utf8")
    fs.renameSync(tmp, file)
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // Ignore cleanup failure.
    }
    throw err
  }
}

async function probeTags({ baseUrl, fetchImpl, timeoutMs }) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    let response
    try {
      response = await fetchImpl(`${baseUrl}/api/tags`, { signal: controller.signal })
    } catch {
      return { ok: false, names: [] }
    }
    if (!response?.ok) {
      if (typeof response?.text === "function") await response.text().catch(() => {})
      return { ok: false, names: [] }
    }
    let data
    try {
      data = await response.json()
    } catch {
      return { ok: false, names: [] }
    }
    const models = Array.isArray(data?.models) ? data.models : []
    const names = []
    for (const entry of models) {
      const name = isPlainObject(entry) ? nonEmptyString(entry.name) : ""
      if (name) names.push(name)
    }
    return { ok: true, names }
  } finally {
    clearTimeout(timer)
  }
}

function modelPresent(names, model) {
  if (names.includes(model)) return true
  return !model.includes(":") && names.includes(`${model}:latest`)
}

export async function runSetup(options = {}) {
  const {
    model: modelOption,
    baseUrl: baseUrlOption,
    configPath: configOption,
    skipPull = false,
    dryRun = false,
    fetchImpl = fetch,
    spawnImpl = spawnSync,
    runPullImpl,
    log = (line) => process.stdout.write(`${line}\n`),
    env = process.env,
    probeTimeoutMs = PROBE_TIMEOUT_MS,
    embedTimeoutMs = DEFAULT_EMBED_TIMEOUT_MS,
  } = options ?? {}
  const write = (line) => log(`${LOG_PREFIX}${line}`)
  const configPath = resolveConfigPath({ config: configOption, env })
  const base = {
    dryRun: Boolean(dryRun),
    configPath,
    model: nonEmptyString(modelOption) || DEFAULT_CONFIG.embedding.model,
    baseUrl: trimSlash(nonEmptyString(baseUrlOption) || DEFAULT_CONFIG.embedding.baseUrl),
  }
  const fail = (step) => ({ ok: false, step, exitCode: 1, ...base })
  let step = "config"
  let pulled = false
  let plannedPull = false
  try {
    const target = readTargetConfig(configPath)
    const targetEmbedding = isPlainObject(target.value) && isPlainObject(target.value.embedding)
      ? target.value.embedding
      : {}
    base.model = nonEmptyString(modelOption) || nonEmptyString(targetEmbedding.model) || DEFAULT_CONFIG.embedding.model
    base.baseUrl = trimSlash(
      nonEmptyString(baseUrlOption) || nonEmptyString(targetEmbedding.baseUrl) || DEFAULT_CONFIG.embedding.baseUrl,
    )
    const { model, baseUrl } = base

    // Step 1: probe the Ollama server.
    step = "probe"
    write(`checking Ollama at ${baseUrl}`)
    const probe = await probeTags({ baseUrl, fetchImpl, timeoutMs: probeTimeoutMs })
    if (!probe.ok) {
      write(`cannot reach Ollama at ${baseUrl}; start it with "ollama serve" or install it from https://ollama.com`)
      return fail("probe")
    }

    // Step 2: pull the embedding model only when it is missing.
    step = "model"
    const present = modelPresent(probe.names, model)
    if (present) {
      write(`model ${model} is available`)
    } else if (base.dryRun) {
      plannedPull = true
      write(`dry-run: would run ollama pull ${model}`)
    } else if (skipPull) {
      write(`model ${model} is missing; run "ollama pull ${model}" and try again`)
      return fail("model")
    } else {
      write(`pulling model ${model}; the first pull can take a few minutes`)
      const pull = runPullImpl ?? (({ model: m }) => defaultRunPull(m, { spawnImpl }))
      let result
      try {
        result = pull({ model, baseUrl })
      } catch {
        result = null
      }
      if (!result || result.error || result.status !== 0) {
        write(`pull failed; run "ollama pull ${model}" manually and try again`)
        return fail("pull")
      }
      pulled = true
      write(`pulled model ${model}`)
    }

    // Step 3: verify POST /api/embed with one short smoke text.
    step = "embed"
    if (base.dryRun && plannedPull) {
      write("dry-run: skipping the embed smoke test because the model is missing")
    } else {
      const embed = await embedTexts({
        texts: [SMOKE_TEXT],
        embedding: { baseUrl, model, timeoutMs: embedTimeoutMs },
        fetchImpl,
      })
      if (!embed.ok) {
        write(`embed smoke test failed (${embed.reason}); the model may be unhealthy`)
        return fail("embed")
      }
      write(`embed smoke test passed for ${model}`)
    }

    // Step 4: merge embedding settings into the target config atomically.
    step = "config"
    if (target.invalid) {
      write(`refusing to overwrite ${configPath}: the existing file is not a JSON object`)
      return fail("config")
    }
    const next = mergeEmbedding(target.value, { baseUrl, model })
    if (base.dryRun) {
      write(`dry-run: would write ${configPath} with embedding.enabled, embedding.baseUrl, embedding.model`)
      write(`dry-run complete for ${configPath} (model ${model}, baseUrl ${baseUrl})`)
      return { ok: true, exitCode: 0, ...base, pulled, plannedPull, wrote: false }
    }
    writeAtomic(configPath, `${JSON.stringify(next, null, 2)}\n`)
    write(`wrote ${configPath} (embedding.enabled=true, model ${model}, baseUrl ${baseUrl})`)
    return { ok: true, exitCode: 0, ...base, pulled, plannedPull, wrote: true }
  } catch (err) {
    try {
      write(`failed at ${step}: ${err?.message || err}`)
    } catch {
      // Never throw from the logger either.
    }
    return fail(step)
  }
}
