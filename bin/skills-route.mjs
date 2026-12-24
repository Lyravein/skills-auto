#!/usr/bin/env node
// skills-auto core: discovers skills, scores them against a prompt, and
// produces the context injection for each supported client.
//
// Zero dependencies on purpose: the same file is imported by the OpenCode
// plugin and spawned as a CLI by the Claude Code / Antigravity hooks.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import crypto from "node:crypto"
import { fileURLToPath } from "node:url"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export const DEFAULT_CONFIG = {
  threshold: 1.5,
  margin: 1.3,
  maxSkills: 1,
  maxInjectChars: 9500,
  disabledSkills: ["auto-skill-router"],
  extraSkillDirs: [],
  llm: {
    enabled: false,
    baseUrl: "",
    model: "",
    apiKeyEnv: "SKILLS_AUTO_API_KEY",
    timeoutMs: 8000,
  },
}

const STOPWORDS = new Set([
  // English function words and skill-description boilerplate
  "a", "about", "above", "after", "again", "against", "all", "also", "am", "an", "and", "any", "are", "as", "at",
  "be", "because", "been", "before", "being", "below", "between", "both", "but", "by", "can", "could", "did", "do",
  "does", "doing", "down", "during", "each", "few", "for", "from", "further", "had", "has", "have", "having", "he",
  "her", "here", "hers", "herself", "him", "himself", "his", "how", "i", "if", "in", "into", "is", "it", "its",
  "itself", "just", "me", "more", "most", "my", "myself", "no", "nor", "not", "now", "of", "off", "on", "once",
  "only", "or", "other", "our", "ours", "ourselves", "out", "over", "own", "same", "she", "should", "so", "some",
  "such", "than", "that", "the", "their", "theirs", "them", "themselves", "then", "there", "these", "they", "this",
  "those", "through", "to", "too", "under", "until", "up", "very", "was", "we", "were", "what", "when", "where",
  "which", "while", "who", "whom", "why", "will", "with", "would", "you", "your", "yours", "yourself", "yourselves",
  // Skill metadata boilerplate
  "agent", "ask", "asks", "should", "skill", "skills", "task", "tasks", "use", "used", "user", "users", "using",
  "want", "wants", "need", "needs", "help", "helps", "please", "e.g", "etc", "via", "per", "including", "include",
  // Indonesian function words
  "ada", "adalah", "agar", "aja", "akan", "aku", "anda", "apa", "atau", "bagi", "bahwa", "beberapa", "begitu", "belum",
  "bisa", "biar", "boleh", "dalam", "dan", "dari", "deh", "dengan", "di", "dia", "dong", "ga", "gaa", "gak", "hanya",
  "harus", "ini", "itu", "jadi", "jangan", "juga", "kah", "kami", "kamu", "kan", "ke", "kita", "kok", "lagi", "lah",
  "masih", "mau", "mereka", "nggak", "nya", "oleh", "pada", "pakai", "para", "pun", "punya", "saat", "saja", "sama",
  "sampai", "sebagai", "secara", "sedang", "sekarang", "sudah", "supaya", "tapi", "telah", "tentang", "tersebut",
  "tidak", "tolong", "untuk", "ya", "yang",
])

export function tokenize(text) {
  const out = []
  const lower = String(text ?? "").toLowerCase()
  const re = /[a-z0-9]+(?:[-'][a-z0-9]+)*/g
  let m
  while ((m = re.exec(lower))) {
    const word = m[0]
    if (word.length < 2 || STOPWORDS.has(word)) continue
    out.push(word)
    if (word.includes("-")) {
      for (const part of word.split("-")) {
        if (part.length > 1 && !STOPWORDS.has(part)) out.push(part)
      }
    }
  }
  return out
}

export function stem(word) {
  if (word.length <= 3) return word
  if (word.endsWith("ies") && word.length > 4) return word.slice(0, -3) + "y"
  if (word.endsWith("ing") && word.length > 5) return word.slice(0, -3)
  if (word.endsWith("ed") && word.length > 4) return word.slice(0, -2)
  if (word.endsWith("s") && !word.endsWith("ss") && word.length > 3) return word.slice(0, -1)
  return word
}

function variants(token) {
  const stemmed = stem(token)
  return stemmed === token ? [token] : [token, stemmed]
}

function unquote(value) {
  const v = String(value ?? "").trim()
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1).replace(/\\(["'\\])/g, "$1")
  }
  return v
}

function minIndent(lines) {
  let min = Infinity
  for (const line of lines) {
    if (!line.trim()) continue
    const m = /^[ \t]*/.exec(line)
    min = Math.min(min, m ? m[0].length : 0)
  }
  return min === Infinity ? 0 : min
}

function parseYamlSubset(lines) {
  const data = {}
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim() || line.trim().startsWith("#")) {
      i++
      continue
    }
    const m = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(line)
    if (!m) {
      // indented line belonging to a construct we do not understand
      i++
      continue
    }
    const key = m[1]
    const rest = (m[2] ?? "").trim()
    i++
    const cont = []
    while (i < lines.length) {
      const l = lines[i]
      if (!l.trim()) {
        cont.push("")
        i++
        continue
      }
      if (/^[ \t]/.test(l)) {
        cont.push(l)
        i++
        continue
      }
      break
    }
    while (cont.length && cont[cont.length - 1] === "") cont.pop()

    if (rest === "|" || rest === "|-" || rest === "|+" || rest === ">" || rest === ">-" || rest === ">+") {
      const indent = minIndent(cont)
      const cleaned = cont.map((l) => (l === "" ? "" : l.slice(indent)))
      const folded = rest.startsWith(">")
      let value = folded ? cleaned.join(" ").replace(/\s+/g, " ") : cleaned.join("\n")
      if (!rest.endsWith("+")) value = value.replace(/\s+$/, "")
      data[key] = value.trim()
    } else if (rest.startsWith("[") && rest.endsWith("]")) {
      data[key] = rest
        .slice(1, -1)
        .split(",")
        .map((s) => unquote(s))
        .filter(Boolean)
    } else if (rest === "") {
      const items = []
      const obj = {}
      for (const l of cont) {
        const item = /^\s*-\s+(.*)$/.exec(l)
        if (item) {
          items.push(unquote(item[1].trim()))
          continue
        }
        const kv = /^\s*([A-Za-z0-9_./-]+):\s*(.*)$/.exec(l)
        if (kv) obj[kv[1]] = unquote(kv[2].trim())
      }
      if (items.length) data[key] = items
      else if (Object.keys(obj).length) data[key] = obj
      else data[key] = ""
    } else {
      data[key] = unquote(rest)
    }
  }
  return data
}

export function parseFrontmatter(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "")
  const lines = src.split(/\r?\n/)
  if (lines[0]?.trim() !== "---") return { data: {}, body: src.trim() }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      end = i
      break
    }
  }
  if (end === -1) return { data: {}, body: src.trim() }
  return {
    data: parseYamlSubset(lines.slice(1, end)),
    body: lines.slice(end + 1).join("\n").trim(),
  }
}

function normalizeList(value) {
  if (!value) return []
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean)
  return String(value)
    .split(/[,\n]/)
    .map((v) => v.trim())
    .filter(Boolean)
}

function statSafe(p) {
  try {
    return fs.statSync(p)
  } catch {
    return null
  }
}

function isFile(p) {
  return statSafe(p)?.isFile() === true
}

export function parseSkillFile(filePath, idHint) {
  let raw
  try {
    raw = fs.readFileSync(filePath, "utf8")
  } catch {
    return null
  }
  const { data, body } = parseFrontmatter(raw)
  const id = idHint || (path.basename(filePath).toLowerCase() === "skill.md"
    ? path.basename(path.dirname(filePath))
    : path.basename(filePath, path.extname(filePath)))
  const name = String(data.name ?? "").trim() || id
  const description = String(data.description ?? "").trim()
  const triggers = normalizeList(data.triggers ?? data["when-to-use"] ?? data.when_to_use)
  const autoInvoke =
    data["disable-model-invocation"] === true ||
    String(data["disable-model-invocation"]).toLowerCase() === "true" ||
    (data.metadata && String(data.metadata["opencode/autoinvoke"]).toLowerCase() === "false")
      ? false
      : true

  return {
    id,
    name,
    description,
    triggers,
    autoInvoke,
    filePath: path.resolve(filePath),
    dir: path.dirname(path.resolve(filePath)),
    body,
  }
}

function collectFromRoot(root, out) {
  const st = statSafe(root)
  if (!st?.isDirectory()) return
  const stack = [{ dir: root, depth: 0 }]
  while (stack.length) {
    const { dir, depth } = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") || ent.name === "node_modules") continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        const skillFile = path.join(full, "SKILL.md")
        if (isFile(skillFile)) {
          out.push({ filePath: skillFile, id: ent.name })
        } else if (depth < 6) {
          stack.push({ dir: full, depth: depth + 1 })
        }
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".md") && depth === 0) {
        out.push({ filePath: full, id: ent.name.slice(0, -3) })
      }
    }
  }
}

function expandHome(p, home) {
  if (!p) return p
  if (p === "~") return home
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2))
  return p
}

export function discoverSkills({
  cwd = process.cwd(),
  home = os.homedir(),
  config = DEFAULT_CONFIG,
  includeGlobal = true,
  extraSkillDirs = [],
} = {}) {
  const projectRoots = []
  let dir = path.resolve(cwd)
  while (true) {
    for (const rel of [".agents/skills", ".agent/skills", ".opencode/skills", ".claude/skills"]) {
      projectRoots.push(path.join(dir, rel))
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  const globalRoots = []
  if (includeGlobal) {
    for (const rel of [
      ".agents/skills",
      ".agent/skills",
      ".config/opencode/skills",
      ".opencode/skills",
      ".claude/skills",
      ".gemini/config/skills",
      ".gemini/antigravity/skills",
      ".gemini/antigravity-cli/skills",
      ".gemini/antigravity-ide/skills",
    ]) {
      globalRoots.push(path.join(home, rel))
    }
  }

  const extraRoots = [...(config.extraSkillDirs ?? []), ...(extraSkillDirs ?? [])]
    .map((p) => expandHome(String(p), home))
    .map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p)))

  const roots = [...projectRoots, ...globalRoots, path.join(PKG_ROOT, "skills"), ...extraRoots]
  const disabled = new Set((config.disabledSkills ?? []).map((s) => String(s)))
  const seenIds = new Set()
  const seenFiles = new Set()
  const skills = []

  for (const root of roots) {
    const found = []
    collectFromRoot(root, found)
    for (const item of found) {
      const real = (() => {
        try {
          return fs.realpathSync(item.filePath)
        } catch {
          return path.resolve(item.filePath)
        }
      })()
      if (seenFiles.has(real)) continue
      seenFiles.add(real)
      if (seenIds.has(item.id) || disabled.has(item.id)) continue
      const skill = parseSkillFile(item.filePath, item.id)
      if (!skill) continue
      if (!skill.autoInvoke) continue
      if (!skill.description) continue
      seenIds.add(skill.id)
      skills.push(skill)
    }
  }
  return skills
}

export function buildIndex(skills) {
  const docs = skills.map((skill) => {
    const weights = new Map()
    const add = (text, weight) => {
      for (const token of tokenize(text)) {
        for (const term of variants(token)) {
          weights.set(term, (weights.get(term) ?? 0) + weight)
        }
      }
    }
    add(skill.name, 4)
    add(skill.description, 1)
    if (skill.triggers.length) add(skill.triggers.join(" "), 3)
    return weights
  })

  const df = new Map()
  for (const weights of docs) {
    for (const term of weights.keys()) df.set(term, (df.get(term) ?? 0) + 1)
  }
  const n = Math.max(1, skills.length)
  const idf = new Map()
  for (const [term, count] of df) idf.set(term, Math.log(1 + n / count))

  return skills.map((skill, i) => ({ ...skill, weights: docs[i], idf }))
}

export function scoreSkills(prompt, index) {
  const promptTokens = tokenize(prompt)
  const counts = new Map()
  for (const token of promptTokens) {
    for (const term of variants(token)) counts.set(term, (counts.get(term) ?? 0) + 1)
  }
  const lowerPrompt = String(prompt ?? "").toLowerCase()

  const scored = index.map((skill) => {
    let score = 0
    const matched = []
    for (const [term, qtf] of counts) {
      const wtf = skill.weights.get(term)
      if (!wtf) continue
      const contribution = (skill.idf.get(term) ?? 0) * Math.min(qtf, 2) * Math.log1p(wtf)
      score += contribution
      matched.push(term)
    }
    const namePhrase = skill.name.toLowerCase().replace(/[-_]+/g, " ").trim()
    if (namePhrase.length > 2 && lowerPrompt.includes(namePhrase)) score += 4
    for (const trigger of skill.triggers) {
      const phrase = trigger.toLowerCase().trim()
      if (phrase.length > 2 && lowerPrompt.includes(phrase)) score += 2.5
    }
    return { skill, score: Number(score.toFixed(3)), matched }
  })

  scored.sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id))
  return scored
}

export function buildInjection(skills, { maxChars = 9500 } = {}) {
  const list = Array.isArray(skills) ? skills : skills ? [skills] : []
  if (!list.length) return ""

  const blocks = []
  let remaining = maxChars
  for (const skill of list) {
    const open = `<auto_selected_skill name="${skill.name}" id="${skill.id}" path="${skill.filePath}">`
    const intro =
      "The skills-auto router selected this skill for the current request. Apply its instructions to this task. Read referenced files (references/, scripts/, assets/) from the skill directory when the skill tells you to."
    const close = "</auto_selected_skill>"
    const overhead = open.length + intro.length + close.length + 12
    if (remaining <= overhead + 200) break
    const note = `\n\n[Truncated to fit the context limit. Read the full skill at ${skill.filePath}]`
    const budget = remaining - overhead
    let body = skill.body
    let truncated = false
    if (body.length > budget) {
      const sliceBudget = Math.max(120, budget - note.length)
      let cut = body.slice(0, sliceBudget)
      const lastNewline = cut.lastIndexOf("\n")
      if (lastNewline > sliceBudget * 0.6) cut = cut.slice(0, lastNewline)
      body = cut + note
      truncated = true
    }
    const block = `${open}\n${intro}\n\n${body}\n${close}`
    blocks.push(block)
    remaining -= block.length + 2
    if (truncated) break
  }
  return blocks.join("\n\n").slice(0, maxChars)
}

function stateFilePath(stateDir, sessionKey) {
  const hash = crypto.createHash("sha1").update(String(sessionKey)).digest("hex").slice(0, 16)
  return path.join(stateDir, `${hash}.json`)
}

function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    if (parsed && typeof parsed === "object" && parsed.injected && typeof parsed.injected === "object") return parsed
  } catch {
    // missing or corrupt state is treated as empty
  }
  return { injected: {} }
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state))
    fs.renameSync(tmp, file)
  } catch {
    // state is an optimization; failing to persist must not break the prompt
  }
}

export function resetSession({ sessionId, cwd = process.cwd(), stateDir, home = os.homedir() } = {}) {
  const dir = stateDir || process.env.SKILLS_AUTO_STATE_DIR || path.join(os.tmpdir(), "skills-auto")
  const key = sessionId || `cwd:${crypto.createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 16)}`
  try {
    fs.rmSync(stateFilePath(dir, key), { force: true })
  } catch {
    // ignore
  }
  return key
}

function mergeConfig(base, override) {
  if (!override || typeof override !== "object") return base
  const merged = { ...base, ...override }
  merged.llm = { ...(base.llm ?? {}), ...(override.llm ?? {}) }
  return merged
}

export function loadConfig(overrides = {}) {
  let cfg = { ...DEFAULT_CONFIG, llm: { ...DEFAULT_CONFIG.llm } }
  const configPath = process.env.SKILLS_AUTO_CONFIG || path.join(PKG_ROOT, "config.json")
  if (isFile(configPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8"))
      cfg = mergeConfig(cfg, raw)
    } catch {
      // invalid config falls back to defaults
    }
  }
  return mergeConfig(cfg, overrides)
}

async function llmRoute({ prompt, candidates, llm }) {
  const apiKey = process.env[llm.apiKeyEnv]
  if (!llm.enabled || !llm.baseUrl || !llm.model || !apiKey) return undefined
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), llm.timeoutMs ?? 8000)
  try {
    const list = candidates
      .map((c) => `- id: ${c.skill.id}\n  name: ${c.skill.name}\n  description: ${c.skill.description.slice(0, 400)}`)
      .join("\n")
    const res = await fetch(`${String(llm.baseUrl).replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: llm.model,
        temperature: 0,
        messages: [
          {
            role: "system",
            content:
              'You route a user request to at most one skill. Reply with only a JSON object: {"skill": "<id>"} or {"skill": null} when no skill clearly applies.',
          },
          {
            role: "user",
            content: `Request:\n${prompt}\n\nCandidate skills:\n${list}`,
          },
        ],
      }),
    })
    if (!res.ok) return undefined
    const data = await res.json()
    const content = data?.choices?.[0]?.message?.content ?? ""
    const match = /\{[\s\S]*\}/.exec(String(content))
    if (!match) return undefined
    const parsed = JSON.parse(match[0])
    if (parsed.skill === null) return null
    const hit = candidates.find((c) => c.skill.id === parsed.skill || c.skill.name === parsed.skill)
    return hit ?? undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

export function formatOutput(format, { skills = [], injection = "", scores = null } = {}) {
  const ids = skills.map((s) => s.id)
  switch (format) {
    case "claude":
      return injection
        ? JSON.stringify({
            hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: injection },
          })
        : ""
    case "portable":
      return injection ? JSON.stringify({ additional_context: injection }) : ""
    case "antigravity":
      return JSON.stringify(
        injection
          ? {
              injectSteps: [
                {
                  systemMessage: {
                    systemMessage: injection,
                    metadata: { source: "skills-auto", skills: ids },
                  },
                },
              ],
            }
          : {},
      )
    case "opencode":
      return JSON.stringify({ skill: ids[0] ?? null, skills: ids, injection })
    case "json":
      return JSON.stringify({
        skill: ids[0] ?? null,
        skills: ids,
        injection,
        scores: (scores ?? []).slice(0, 5).map((s) => ({ id: s.skill.id, score: s.score })),
      })
    case "text":
    default:
      return injection
  }
}

export async function route({
  prompt = "",
  cwd = process.cwd(),
  sessionId = "",
  home = os.homedir(),
  format = "text",
  config = null,
  includeGlobal = true,
  extraSkillDirs = [],
  reset = false,
  stateDir = null,
  maxChars = null,
  debug = false,
} = {}) {
  const cfg = config ?? loadConfig()
  const dir = stateDir || process.env.SKILLS_AUTO_STATE_DIR || cfg.stateDir || path.join(os.tmpdir(), "skills-auto")
  const sessionKey =
    sessionId || `cwd:${crypto.createHash("sha1").update(path.resolve(cwd)).digest("hex").slice(0, 16)}`
  const stateFile = stateFilePath(dir, sessionKey)

  if (reset) {
    try {
      fs.rmSync(stateFile, { force: true })
    } catch {
      // ignore
    }
    return { skills: [], skill: null, injection: "", output: formatOutput(format, {}), scores: [] }
  }

  const skills = discoverSkills({ cwd, home, config: cfg, includeGlobal, extraSkillDirs })
  const index = buildIndex(skills)
  const scored = scoreSkills(prompt, index)

  if (debug) {
    const top = scored.slice(0, 5).map((s) => `${s.skill.id}=${s.score}`).join(" ")
    process.stderr.write(`[skills-auto] ${skills.length} skills, top: ${top || "(none)"}\n`)
  }

  const state = readState(stateFile)
  const above = scored.filter((s) => s.score >= cfg.threshold && !state.injected[s.skill.id])
  if (!above.length) {
    return { skills: [], skill: null, injection: "", output: formatOutput(format, {}), scores: scored }
  }

  let chosen = above.slice(0, Math.max(1, cfg.maxSkills ?? 1))
  const ambiguous = above.length > 1 && above[1].score * (cfg.margin ?? 1.3) > above[0].score
  if (ambiguous && cfg.llm?.enabled) {
    const llmPick = await llmRoute({ prompt, candidates: above.slice(0, 3), llm: cfg.llm })
    if (llmPick === null) chosen = []
    else if (llmPick) chosen = [llmPick]
  }

  if (!chosen.length) {
    return { skills: [], skill: null, injection: "", output: formatOutput(format, {}), scores: scored }
  }

  const injection = buildInjection(
    chosen.map((c) => c.skill),
    { maxChars: maxChars ?? cfg.maxInjectChars ?? 9500 },
  )
  if (!injection) {
    return { skills: [], skill: null, injection: "", output: formatOutput(format, {}), scores: scored }
  }

  for (const c of chosen) state.injected[c.skill.id] = Date.now()
  writeState(stateFile, state)

  const picked = chosen.map((c) => c.skill)
  return {
    skills: picked,
    skill: picked[0],
    injection,
    output: formatOutput(format, { skills: picked, injection, scores: scored }),
    scores: scored,
  }
}

function pickInputField(input, keys) {
  for (const key of keys) {
    if (input && typeof input[key] === "string" && input[key].length) return input[key]
  }
  return ""
}

function parseArgv(argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith("--")) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next === undefined || next.startsWith("--")) args[key] = true
      else {
        args[key] = next
        i++
      }
    } else {
      args._.push(a)
    }
  }
  return args
}

export async function routeFromStdin({
  format = "text",
  home = os.homedir(),
  promptFields = ["prompt", "text", "lastUserInput"],
  sessionFields = ["session_id", "sessionID", "sessionId", "conversationId"],
} = {}) {
  let input = {}
  try {
    const raw = fs.readFileSync(0, "utf8")
    if (raw.trim()) input = JSON.parse(raw)
  } catch {
    input = {}
  }

  const eventName = String(input.hook_event_name ?? input.hookEventName ?? "")
  if (eventName === "SessionStart") {
    resetSession({
      sessionId: pickInputField(input, sessionFields),
      cwd: pickInputField(input, ["cwd"]) || process.cwd(),
      stateDir: process.env.SKILLS_AUTO_STATE_DIR || loadConfig().stateDir || null,
    })
    process.stdout.write(format === "antigravity" ? "{}" : "")
    return
  }

  const prompt = pickInputField(input, promptFields)
  const cwd =
    pickInputField(input, ["cwd"]) ||
    (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string" ? input.workspacePaths[0] : "") ||
    process.cwd()
  const sessionId = pickInputField(input, sessionFields)

  const result = await route({
    prompt,
    cwd,
    sessionId,
    format,
    home,
    debug: process.env.SKILLS_AUTO_DEBUG === "1",
  })
  if (result.output) process.stdout.write(result.output)
  return result
}

async function main() {
  const argv = parseArgv(process.argv.slice(2))
  const command = argv._[0] || "route"

  if (command === "list") {
    const config = loadConfig()
    const skills = discoverSkills({
      cwd: argv.cwd || process.cwd(),
      config,
      includeGlobal: !argv["no-global"],
    })
    for (const s of skills) {
      process.stdout.write(`${s.id}\t${s.name}\t${s.description.slice(0, 100)}\n`)
    }
    return
  }

  if (command === "reset") {
    resetSession({ sessionId: argv.session, cwd: argv.cwd || process.cwd(), stateDir: argv["state-dir"] })
    return
  }

  if (command === "route") {
    const format = argv.format || "text"
    if (argv.stdin) {
      await routeFromStdin({ format })
      return
    }
    let prompt = typeof argv.prompt === "string" ? argv.prompt : ""
    if (!prompt && !process.stdin.isTTY) {
      try {
        const raw = fs.readFileSync(0, "utf8")
        if (raw.trim()) {
          try {
            const input = JSON.parse(raw)
            prompt =
              pickInputField(input, ["prompt", "text", "lastUserInput"]) || String(raw)
          } catch {
            prompt = raw
          }
        }
      } catch {
        prompt = ""
      }
    }
    const result = await route({
      prompt,
      cwd: argv.cwd || process.cwd(),
      sessionId: argv.session || "",
      format,
      includeGlobal: !argv["no-global"],
      reset: Boolean(argv.reset),
      stateDir: argv["state-dir"] || null,
      maxChars: argv["max-chars"] ? Number(argv["max-chars"]) : null,
      debug: Boolean(argv.debug) || process.env.SKILLS_AUTO_DEBUG === "1",
    })
    if (result.output) process.stdout.write(result.output)
    return
  }

  process.stderr.write(`skills-route: unknown command "${command}"\n`)
  process.exitCode = 2
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`skills-route: ${err?.stack || err}\n`)
    process.exitCode = 1
  })
}
