// Config defaults and loading for skills-auto.
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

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
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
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
  merged.switcher.overrides = {
    ...(base.switcher?.overrides ?? {}),
    ...(isObject(override.switcher?.overrides) ? override.switcher.overrides : {}),
  }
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
    llm: { ...DEFAULT_CONFIG.llm },
    embedding: { ...DEFAULT_CONFIG.embedding },
    switcher: {
      ...DEFAULT_CONFIG.switcher,
      keep: [...DEFAULT_CONFIG.switcher.keep],
      ignore: [...DEFAULT_CONFIG.switcher.ignore],
      overrides: { ...DEFAULT_CONFIG.switcher.overrides },
    },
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