// Config defaults and loading for skills-auto.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { normalizeSystemOne } from "./system-one.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export const DEFAULT_CONFIG = {
  threshold: 2.2,
  margin: 1.3,
  minLexicalMatches: 2,
  maxSkills: 1,
  maxInjectChars: 9500,
  disabledSkills: ["auto-skill-router"],
  extraSkillDirs: [],
  stateMaxAgeDays: 7,
  stateDir: "",
  cache: {
    enabled: true,
    dir: "",
  },
  llm: {
    enabled: false,
    baseUrl: "",
    model: "",
    apiKeyEnv: "SKILLS_AUTO_API_KEY",
    timeoutMs: 8000,
  },
  embedding: {
    enabled: false,
    provider: "ollama",
    cacheDir: "",
    baseUrl: "http://127.0.0.1:11434",
    model: "qwen3-embedding:0.6b",
    highThreshold: 0.62,
    mediumThreshold: 0.5,
    margin: 0.06,
    mediumMargin: 0.03,
    keepAlive: "30m",
    timeoutMs: 2500,
    fallbackToLexical: true,
  },
  systemOne: {
    enabled: false,
    endpoint: "",
    model: "",
    apiKeyEnv: "",
    timeoutMs: 800,
    maxCandidates: 5,
  },
  switcher: {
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
  },
  injection: {
    summary: {
      enabled: false,
      minBodyChars: 4000,
      maxChars: 1200,
    },
  },
}

function intInRange(value, fallback, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const int = Math.trunc(value)
  if (int < min || int > max) return fallback
  return int
}

export function normalizeInjection(injection) {
  const summary = isObject(injection?.summary) ? injection.summary : {}
  return {
    summary: {
      enabled: summary.enabled === true,
      minBodyChars: intInRange(summary.minBodyChars, DEFAULT_CONFIG.injection.summary.minBodyChars, 0, 100000),
      maxChars: intInRange(summary.maxChars, DEFAULT_CONFIG.injection.summary.maxChars, 200, 9500),
    },
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

export function normalizeCache(cache) {
  const value = isObject(cache) ? cache : {}
  return {
    enabled: value.enabled === false ? false : true,
    dir: typeof value.dir === "string" ? value.dir.trim() : "",
  }
}

export function mergeConfig(base, override) {
  if (!isObject(override)) return base
  const merged = { ...base, ...override }
  merged.llm = { ...(base.llm ?? {}), ...(isObject(override.llm) ? override.llm : {}) }
  merged.embedding = {
    ...(base.embedding ?? {}),
    ...(isObject(override.embedding) ? override.embedding : {}),
  }
  merged.switcher = {
    ...(base.switcher ?? {}),
    ...(isObject(override.switcher) ? override.switcher : {}),
  }
  const hasSystemOneOverride = Object.prototype.hasOwnProperty.call(override, "systemOne")
  const systemOneBase = hasSystemOneOverride && !isObject(override.systemOne)
    ? {}
    : (isObject(base.systemOne) ? base.systemOne : {})
  merged.systemOne = normalizeSystemOne({
    ...systemOneBase,
    ...(isObject(override.systemOne) ? override.systemOne : {}),
  })
  merged.switcher.overrides = {
    ...(base.switcher?.overrides ?? {}),
    ...(isObject(override.switcher?.overrides) ? override.switcher.overrides : {}),
  }
  merged.cache = normalizeCache({
    ...(isObject(base.cache) ? base.cache : {}),
    ...(isObject(override.cache) ? override.cache : {}),
  })
  merged.injection = normalizeInjection({
    summary: {
      ...(isObject(base.injection?.summary) ? base.injection.summary : {}),
      ...(isObject(override.injection?.summary) ? override.injection.summary : {}),
    },
  })
  return merged
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

export function loadConfig(overrides = {}) {
  let cfg = {
    ...DEFAULT_CONFIG,
    disabledSkills: [...DEFAULT_CONFIG.disabledSkills],
    extraSkillDirs: [...DEFAULT_CONFIG.extraSkillDirs],
    cache: { ...DEFAULT_CONFIG.cache },
    llm: { ...DEFAULT_CONFIG.llm },
    embedding: { ...DEFAULT_CONFIG.embedding },
    systemOne: { ...DEFAULT_CONFIG.systemOne },
    switcher: {
      ...DEFAULT_CONFIG.switcher,
      keep: [...DEFAULT_CONFIG.switcher.keep],
      ignore: [...DEFAULT_CONFIG.switcher.ignore],
      overrides: { ...DEFAULT_CONFIG.switcher.overrides },
    },
    injection: { summary: { ...DEFAULT_CONFIG.injection.summary } },
  }
  const configPath = process.env.SKILLS_AUTO_CONFIG || path.join(PKG_ROOT, "config.json")
  if (isFile(configPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8"))
      if (isObject(raw)) cfg = mergeConfig(cfg, raw)
    } catch {
      // invalid config falls back to defaults
    }
  }
  return mergeConfig(cfg, overrides)
}

export { normalizeSystemOne }