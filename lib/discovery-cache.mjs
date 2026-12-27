// Metadata-only discovery cache and lexical index persistence.
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DEFAULT_CONFIG } from "./config.mjs"
import { scanPlugins } from "./plugins.mjs"
import {
  GLOBAL_SUBDIRS,
  PKG_ROOT,
  collectFromRoot,
  expandHome,
  parseFrontmatter,
  pluginSkillRoots,
  projectSkillRoots,
} from "./discovery.mjs"

export const CACHE_VERSION = 1

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function normalizeOptions(options = {}) {
  return {
    cwd: options.cwd ?? process.cwd(),
    home: options.home ?? os.homedir(),
    config: options.config ?? DEFAULT_CONFIG,
    includeGlobal: options.includeGlobal !== false,
    extraSkillDirs: Array.isArray(options.extraSkillDirs) ? options.extraSkillDirs : [],
    host: typeof options.host === "string" ? options.host : "",
  }
}

function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue)
  if (!isObject(value)) return value
  const out = {}
  for (const key of Object.keys(value).sort()) out[key] = sortValue(value[key])
  return out
}

export function resolveCacheDir({ config = DEFAULT_CONFIG, home = os.homedir(), env = process.env } = {}) {
  const baseHome = typeof home === "string" && home ? home : os.homedir()
  const envDir = typeof env?.SKILLS_AUTO_CACHE_DIR === "string" ? env.SKILLS_AUTO_CACHE_DIR.trim() : ""
  const configured = typeof config?.cache?.dir === "string" ? config.cache.dir.trim() : ""
  let dir = envDir || configured || path.join(baseHome, ".cache", "skills-auto")
  if (dir === "~") dir = baseHome
  else if (dir.startsWith("~/") || dir.startsWith("~\\")) dir = path.join(baseHome, dir.slice(2))
  return dir
}

export function cacheFilePath(cacheDir, fingerprint) {
  return path.join(cacheDir, `discovery-${String(fingerprint).slice(0, 16)}.json`)
}

function skillEntries(o, scan) {
  const switcher = o.config.switcher ?? DEFAULT_CONFIG.switcher
  const projectRoots = projectSkillRoots(o.cwd, o.home)
  const globalSubdirs = o.host === "opencode"
    ? GLOBAL_SUBDIRS.filter((r) => !r.startsWith(".gemini/"))
    : GLOBAL_SUBDIRS
  const globalRoots = o.includeGlobal ? globalSubdirs.map((rel) => path.join(o.home, rel)) : []
  const extraRoots = [...(o.config.extraSkillDirs ?? []), ...o.extraSkillDirs]
    .map((p) => expandHome(String(p), o.home))
    .map((p) => (path.isAbsolute(p) ? p : path.resolve(o.cwd, p)))
  const roots = [...projectRoots, ...globalRoots, path.join(PKG_ROOT, "skills"), ...extraRoots]
  return [
    ...roots.map((root) => ({ root })),
    ...(o.includeGlobal && o.host !== "opencode" ? pluginSkillRoots(o.home, switcher, scan) : []),
  ]
}

export function cacheFingerprint(options = {}) {
  const o = normalizeOptions(options)
  const switcher = o.config.switcher ?? DEFAULT_CONFIG.switcher
  const plugins = Array.isArray(options.plugins)
    ? options.plugins
    : Array.isArray(options.scan?.plugins)
      ? options.scan.plugins
      : scanPlugins({ home: o.home, switcher }).plugins
  const payload = {
    host: o.host,
    cwd: path.resolve(o.cwd),
    home: path.resolve(o.home),
    includeGlobal: Boolean(o.includeGlobal),
    extraSkillDirs: [...(o.config.extraSkillDirs ?? []), ...o.extraSkillDirs].map((p) => String(p)),
    disabledSkills: [...new Set((o.config.disabledSkills ?? []).map(String))].sort(),
    switcher: {
      enabled: switcher.enabled === true,
      overrides: sortValue(isObject(switcher.overrides) ? switcher.overrides : {}),
    },
    plugins: (Array.isArray(plugins) ? plugins : [])
      .filter((plugin) => plugin && typeof plugin.name === "string")
      .map((plugin) => [plugin.name, plugin.enabled === true, String(plugin.mode ?? "")])
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
  }
  return crypto.createHash("sha256").update(JSON.stringify(sortValue(payload))).digest("hex")
}

export function scanSkillFiles(options = {}) {
  const o = normalizeOptions(options)
  const switcher = o.config.switcher ?? DEFAULT_CONFIG.switcher
  const scan = options.scan ?? scanPlugins({ home: o.home, switcher })
  const files = []
  for (const entry of skillEntries(o, scan)) {
    const found = []
    collectFromRoot(entry.root, found, entry.skipNames)
    for (const item of found) {
      if (entry.skillIds && !entry.skillIds.has(item.id)) continue
      let st
      try {
        st = fs.statSync(item.filePath, { bigint: true })
      } catch {
        continue
      }
      let realPath
      try {
        realPath = fs.realpathSync(item.filePath)
      } catch {
        realPath = path.resolve(item.filePath)
      }
      files.push({
        filePath: path.resolve(item.filePath),
        realPath,
        pluginKey: entry.plugin?.name ?? "",
        size: String(st.size),
        mtimeNs: String(st.mtimeNs),
        ctimeNs: String(st.ctimeNs),
        ino: String(st.ino),
      })
    }
  }
  return files
}

function metadataSkill(skill) {
  const { body, ...meta } = skill ?? {}
  return meta
}

function validSkill(skill) {
  return isObject(skill)
    && typeof skill.id === "string" && skill.id.length > 0
    && typeof skill.name === "string"
    && typeof skill.description === "string"
    && typeof skill.filePath === "string"
    && typeof skill.dir === "string"
    && typeof skill.summary === "string"
    && typeof skill.autoInvoke === "boolean"
    && Array.isArray(skill.triggers)
    && skill.triggers.every((trigger) => typeof trigger === "string")
}

function validFileEntry(entry) {
  return isObject(entry)
    && typeof entry.filePath === "string"
    && typeof entry.realPath === "string"
    && typeof entry.pluginKey === "string"
    && typeof entry.size === "string"
    && typeof entry.mtimeNs === "string"
    && typeof entry.ctimeNs === "string"
    && typeof entry.ino === "string"
}

function sameFiles(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (!x || !y) return false
    if (
      x.filePath !== y.filePath
      || x.realPath !== y.realPath
      || x.pluginKey !== y.pluginKey
      || x.size !== y.size
      || x.mtimeNs !== y.mtimeNs
      || x.ctimeNs !== y.ctimeNs
      || x.ino !== y.ino
    ) return false
  }
  return true
}

function serializeIndex(index) {
  const idf = index[0]?.idf instanceof Map ? Array.from(index[0].idf.entries()) : []
  const weights = index.map((entry) => (entry.weights instanceof Map ? Array.from(entry.weights.entries()) : []))
  return { idf, weights }
}

function deserializeIndex(data, skills) {
  if (!isObject(data) || !Array.isArray(data.idf) || !Array.isArray(data.weights)) return null
  if (data.weights.length !== skills.length) return null
  const validPairs = (pairs) =>
    Array.isArray(pairs)
    && pairs.every((pair) =>
      Array.isArray(pair)
      && pair.length === 2
      && typeof pair[0] === "string"
      && typeof pair[1] === "number"
      && Number.isFinite(pair[1]))
  if (!validPairs(data.idf) || !data.weights.every(validPairs)) return null
  const idf = new Map(data.idf)
  return skills.map((skill, i) => ({ ...skill, weights: new Map(data.weights[i]), idf }))
}

export function loadDiscoveryCache(options = {}) {
  const o = normalizeOptions(options)
  const switcher = o.config.switcher ?? DEFAULT_CONFIG.switcher
  const scan = options.scan ?? scanPlugins({ home: o.home, switcher })
  const files = scanSkillFiles({ ...o, scan })
  const fingerprint = cacheFingerprint({ ...o, plugins: scan.plugins })
  const cacheDir = resolveCacheDir({ config: o.config, home: o.home, env: options.env ?? process.env })
  const file = cacheFilePath(cacheDir, fingerprint)
  const base = { status: "miss", fingerprint, cacheDir, file, files }
  let raw
  try {
    raw = fs.readFileSync(file, "utf8")
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return base
    return { ...base, status: "invalid" }
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch {
    return { ...base, status: "invalid" }
  }
  if (!isObject(data) || data.version !== CACHE_VERSION) return { ...base, status: "invalid" }
  if (typeof data.fingerprint !== "string" || data.fingerprint !== fingerprint) {
    return { ...base, status: "invalid" }
  }
  if (!Array.isArray(data.skills) || !data.skills.every(validSkill)) {
    return { ...base, status: "invalid" }
  }
  if (!Array.isArray(data.files) || !data.files.every(validFileEntry)) {
    return { ...base, status: "invalid" }
  }
  if (!isObject(data.index)) return { ...base, status: "invalid" }
  const skills = data.skills.map(metadataSkill)
  const index = deserializeIndex(data.index, skills)
  if (!index) return { ...base, status: "invalid" }
  if (!sameFiles(data.files, files)) return { ...base, status: "rebuild" }
  return { ...base, status: "hit", skills, index }
}

export function saveDiscoveryCache({ cacheDir, fingerprint, files, skills, index } = {}) {
  try {
    if (typeof cacheDir !== "string" || !cacheDir) return null
    if (typeof fingerprint !== "string" || !fingerprint) return null
    if (!Array.isArray(files) || !Array.isArray(skills) || !Array.isArray(index)) return null
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    const file = cacheFilePath(cacheDir, fingerprint)
    const record = {
      version: CACHE_VERSION,
      fingerprint,
      files,
      skills: skills.map(metadataSkill),
      index: serializeIndex(index),
    }
    const payload = JSON.stringify(record)
    const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
    try {
      fs.writeFileSync(temp, payload, { mode: 0o600 })
      fs.renameSync(temp, file)
    } catch {
      try {
        fs.unlinkSync(temp)
      } catch {
        // best effort cleanup
      }
      return null
    }
    return file
  } catch {
    return null
  }
}

export function hydrateSkillBody(skill) {
  if (!skill || typeof skill.filePath !== "string" || !skill.filePath) return skill
  let raw
  try {
    raw = fs.readFileSync(skill.filePath, "utf8")
  } catch {
    return skill
  }
  const { body } = parseFrontmatter(raw)
  return { ...skill, body }
}
