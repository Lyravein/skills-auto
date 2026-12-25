#!/usr/bin/env node
// skills-auto public facade: pipeline orchestration, CLI entrypoint, and
// re-exports of the focused modules under lib/.
//
// Zero dependencies on purpose: the same file is imported by the OpenCode
// plugin and spawned as a CLI by the Claude Code / Antigravity hooks.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"

import { DEFAULT_CONFIG, loadConfig } from "../lib/config.mjs"
import { promptHash, readState, resetSession, sessionKey, stateFilePath, writeState } from "../lib/state.mjs"
import { discoverSkills } from "../lib/discovery.mjs"
import { buildIndex, exactMatch, isChitchat, scoreSkills } from "../lib/lexical.mjs"
import { buildInjection, formatOutput } from "../lib/injection.mjs"
import { scoreEmbedding } from "../lib/embedding.mjs"
import { llmRoute } from "../lib/llm.mjs"
import { runSetup } from "../lib/setup.mjs"
import { formatScanReport, scanPlugins } from "../lib/plugins.mjs"
import { processStopEvent, recordOnDemand, resolveDataDir } from "../lib/usage.mjs"
import { buildSessionStartMessage } from "../lib/session-start.mjs"

export { DEFAULT_CONFIG, loadConfig } from "../lib/config.mjs"
export { resetSession } from "../lib/state.mjs"
export { discoverSkills, parseFrontmatter, parseSkillFile } from "../lib/discovery.mjs"
export { buildIndex, scoreSkills, tokenize, stem } from "../lib/lexical.mjs"
export { buildInjection, formatOutput } from "../lib/injection.mjs"
export { runSetup } from "../lib/setup.mjs"
export {
  readEnabledPlugins,
  classifyPluginMode,
  estimatePlugin,
  scanPlugins,
  formatScanReport,
  disablePlugin,
} from "../lib/plugins.mjs"
export {
  resolveDataDir,
  usageFilePath,
  loadUsage,
  saveUsageAtomic,
  recordOnDemand,
  sweepIdlePlugins,
  processStopEvent,
} from "../lib/usage.mjs"
export { buildSessionStartMessage } from "../lib/session-start.mjs"

function evaluateLexical(promptText, skills, cfg) {
  const minLexicalMatches = Number.isFinite(cfg.minLexicalMatches) ? cfg.minLexicalMatches : DEFAULT_CONFIG.minLexicalMatches
  const threshold = Number.isFinite(cfg.threshold) ? cfg.threshold : DEFAULT_CONFIG.threshold
  const margin = Number.isFinite(cfg.margin) ? cfg.margin : DEFAULT_CONFIG.margin
  const scored = scoreSkills(promptText, buildIndex(skills), { minLexicalMatches })
  const candidates = scored.filter((entry) => entry.score >= threshold)
  const winner = candidates[0] ?? null
  const ambiguous = candidates.length > 1 && candidates[1].score * margin > winner.score
  return { scored, candidates, winner, ambiguous }
}

function pickLexicalSkills(candidates, winner, state, maxSkills) {
  const picked = [winner.skill]
  for (const entry of candidates.slice(1)) {
    if (picked.length >= maxSkills) break
    if (state.injected[entry.skill.id]) continue
    picked.push(entry.skill)
  }
  return picked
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
  host = "",
} = {}) {
  const cfg = config ?? loadConfig()
  const dir = stateDir || process.env.SKILLS_AUTO_STATE_DIR || cfg.stateDir || path.join(os.tmpdir(), "skills-auto")
  const stateFile = stateFilePath(dir, sessionKey({ sessionId, cwd }))
  const budget = maxChars ?? cfg.maxInjectChars ?? 9500
  let skillCount = 0

  const done = (layer, confidence, picked = [], injection = "", scores = []) => {
    if (debug) {
      const top = scores.slice(0, 5).map((s) => `${s.skill.id}=${s.score}`).join(" ")
      process.stderr.write(
        `[skills-auto] ${skillCount} skills, top: ${top || "(none)"}, layer=${layer}, confidence=${confidence}\n`,
      )
    }
    return {
      skills: picked,
      skill: picked[0] ?? null,
      injection,
      output: formatOutput(format, { skills: picked, injection, scores }),
      scores,
      confidence,
      layer,
    }
  }

  if (reset) {
    try {
      fs.rmSync(stateFile, { force: true })
    } catch {
      // ignore
    }
    return done("skip", "none")
  }

  const promptText = String(prompt ?? "")
  if (!promptText.trim()) return done("skip", "none")

  const state = readState(stateFile)
  const hash = promptHash(promptText)
  if (state.lastPromptHash === hash) return done("skip", "none")
  if (isChitchat(promptText)) return done("skip", "none")

  const skills = discoverSkills({ cwd, home, config: cfg, includeGlobal, extraSkillDirs, host })
  skillCount = skills.length
  const maxSkills = Math.max(1, cfg.maxSkills ?? 1)

  // Emit a match only when an injection is produced, recording the dedupe
  // markers and the last prompt hash in the same state write.
  const emit = (picked, layer, confidence, scores) => {
    const injection = buildInjection(picked, { maxChars: budget, confidence })
    if (!injection) return done(layer, "none", [], "", scores)
    for (const skill of picked) {
      if (skill.plugin?.enabled !== false || skill.plugin?.mode !== "enable-subagent") continue
      try {
        recordOnDemand(resolveDataDir({ config: cfg, home }), skill.plugin.name)
      } catch {
        // On-demand tracking is best effort and never blocks injection.
      }
    }
    const now = Date.now()
    for (const skill of picked) state.injected[skill.id] = now
    state.lastPromptHash = hash
    state.updatedAt = now
    writeState(stateFile, state, { stateDir: dir, stateMaxAgeDays: cfg.stateMaxAgeDays })
    return done(layer, confidence, picked, injection, scores)
  }

  // Layer 1: exact match bypasses thresholds and min match units.
  const exact = exactMatch(skills, promptText)
  if (exact?.skill) {
    if (state.injected[exact.skill.id]) return done("exact", "none")
    return emit([exact.skill], "exact", "high", [])
  }

  const embedding = cfg.embedding ?? {}
  const allowLexical = embedding.fallbackToLexical ?? DEFAULT_CONFIG.embedding.fallbackToLexical
  if (embedding.enabled) {
    const result = await scoreEmbedding({ prompt: promptText, skills, embedding, host })
    if (result.ok) {
      const ranked = Array.isArray(result.ranked) ? result.ranked : []
      const confidence = result.confidence ?? "none"
      const top = ranked[0]
      if (!top || confidence === "none") {
        if (!allowLexical) return done("embedding", "none", [], "", ranked)
      } else {
        // Medium tier prefers an unambiguous lexical winner over the embedding pick.
        if (confidence === "medium" && allowLexical) {
          const lexical = evaluateLexical(promptText, skills, cfg)
          if (lexical.winner && !lexical.ambiguous) {
            if (state.injected[lexical.winner.skill.id]) return done("lexical", "none", [], "", lexical.scored)
            const pickedLexical = pickLexicalSkills(lexical.candidates, lexical.winner, state, maxSkills)
            return emit(pickedLexical, "lexical", "high", lexical.scored)
          }
        }
        if (state.injected[top.skill.id]) return done("embedding", "none", [], "", ranked)
        const floor = confidence === "high"
          ? (Number.isFinite(embedding.highThreshold) ? embedding.highThreshold : DEFAULT_CONFIG.embedding.highThreshold)
          : (Number.isFinite(embedding.mediumThreshold) ? embedding.mediumThreshold : DEFAULT_CONFIG.embedding.mediumThreshold)
        const picked = [top.skill]
        for (const entry of ranked.slice(1)) {
          if (picked.length >= maxSkills) break
          if (Number.isFinite(floor) && entry.score < floor) continue
          if (state.injected[entry.skill.id]) continue
          picked.push(entry.skill)
        }
        // Close-margin medium tier: ask the optional LLM tie-breaker before
        // falling back to the embedding pick.
        if (confidence === "medium" && cfg.llm?.enabled) {
          const mediumFloor = Number.isFinite(embedding.mediumThreshold)
            ? embedding.mediumThreshold
            : DEFAULT_CONFIG.embedding.mediumThreshold
          const mediumCandidates = ranked
            .filter((entry) => entry.score >= mediumFloor)
            .slice(0, 3)
          if (mediumCandidates.length >= 2) {
            const choice = await llmRoute({ prompt: promptText, candidates: mediumCandidates, llm: cfg.llm })
            if (choice?.skill && !state.injected[choice.skill.id]) {
              return emit([choice.skill], "embedding", "medium", ranked)
            }
          }
        }
        return emit(picked, "embedding", confidence, ranked)
      }
    } else if (!allowLexical) return done("embedding", "none")
  }

  // Layer 2: lexical scorer, the default and the embedding fallback.
  const lexical = evaluateLexical(promptText, skills, cfg)
  const { scored, candidates, winner, ambiguous } = lexical
  if (!winner) return done("lexical", "none", [], "", scored)

  // Winner-first dedupe: the top ranked skill is final before any tier check.
  if (state.injected[winner.skill.id]) return done("lexical", "none", [], "", scored)

  let picked = [winner.skill]
  if (ambiguous) {
    if (!cfg.llm?.enabled) return done("lexical", "none", [], "", scored)
    const choice = await llmRoute({ prompt: promptText, candidates: candidates.slice(0, 3), llm: cfg.llm })
    if (!choice?.skill) return done("lexical", "none", [], "", scored)
    if (state.injected[choice.skill.id]) return done("lexical", "none", [], "", scored)
    picked = [choice.skill]
  } else if (maxSkills > 1) {
    picked = pickLexicalSkills(candidates, winner, state, maxSkills)
  }
  return emit(picked, "lexical", "high", scored)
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

function inputCwd(input) {
  const cwd = pickInputField(input, ["cwd"])
  if (cwd) return cwd
  if (Array.isArray(input.workspacePaths) && typeof input.workspacePaths[0] === "string") {
    return input.workspacePaths[0]
  }
  return process.cwd()
}

export async function routeFromStdin({
  format = "text",
  home = os.homedir(),
  promptFields = ["prompt", "text", "lastUserInput"],
  sessionFields = ["session_id", "sessionID", "sessionId", "conversationId"],
  host = "",
} = {}) {
  let input = {}
  try {
    const raw = fs.readFileSync(0, "utf8")
    if (raw.trim()) input = JSON.parse(raw)
  } catch {
    input = {}
  }

  const config = loadConfig()
  const eventName = String(input.hook_event_name ?? input.hookEventName ?? "")
  if (eventName === "SessionStart") {
    resetSession({
      sessionId: pickInputField(input, sessionFields),
      cwd: inputCwd(input),
      home,
      config,
    })
    if (format !== "antigravity") {
      process.stdout.write("")
      return
    }
    let message = ""
    if (config.switcher?.enabled) {
      try {
        message = buildSessionStartMessage({ home, config, cwd: inputCwd(input) })
      } catch {
        message = ""
      }
    }
    process.stdout.write(message ? formatOutput("antigravity", { injection: message }) : "{}")
    return
  }

  if (eventName === "Stop") {
    try {
      processStopEvent({ input, dataDir: resolveDataDir({ config, home }), config, home })
    } catch {
      // Stop tracking fails open; the hook still acknowledges.
    }
    process.stdout.write("{}")
    return
  }

  const result = await route({
    prompt: pickInputField(input, promptFields),
    cwd: inputCwd(input),
    sessionId: pickInputField(input, sessionFields),
    format,
    home,
    config,
    host,
    debug: process.env.SKILLS_AUTO_DEBUG === "1",
  })
  if (result.output) process.stdout.write(result.output)
  return result
}

async function main() {
  const argv = parseArgv(process.argv.slice(2))
  const command = argv._[0] || "route"
  const allowedHosts = ["opencode", "antigravity", "default"]
  if (argv.host !== undefined && argv.host !== false) {
    if (argv.host === true || !allowedHosts.includes(argv.host)) {
      const detail = argv.host === true ? "requires a value" : `invalid value "${argv.host}"`
      process.stderr.write(`skills-route: --host ${detail}; allowed: ${allowedHosts.join(", ")}\n`)
      process.exitCode = 2
      return
    }
  }
  const host = argv.host ?? ""

  if (command === "list") {
    const config = loadConfig()
    const skills = discoverSkills({
      cwd: argv.cwd || process.cwd(),
      config,
      includeGlobal: !argv["no-global"],
      host,
    })
    for (const s of skills) {
      process.stdout.write(`${s.id}\t${s.name}\t${s.description.slice(0, 100)}\n`)
    }
    return
  }

  if (command === "reset") {
    resetSession({
      sessionId: argv.session,
      cwd: argv.cwd || process.cwd(),
      stateDir: typeof argv["state-dir"] === "string" ? argv["state-dir"] : undefined,
      config: loadConfig(),
    })
    return
  }

  if (command === "route") {
    const format = argv.format || "text"
    if (argv.stdin) {
      await routeFromStdin({ format, host })
      return
    }
    let prompt = typeof argv.prompt === "string" ? argv.prompt : ""
    if (!prompt && !process.stdin.isTTY) {
      try {
        const raw = fs.readFileSync(0, "utf8")
        if (raw.trim()) {
          try {
            const input = JSON.parse(raw)
            prompt = pickInputField(input, ["prompt", "text", "lastUserInput"]) || String(raw)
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
      stateDir: typeof argv["state-dir"] === "string" ? argv["state-dir"] : null,
      maxChars: argv["max-chars"] ? Number(argv["max-chars"]) : null,
      debug: Boolean(argv.debug) || process.env.SKILLS_AUTO_DEBUG === "1",
      host,
    })
    if (result.output) process.stdout.write(result.output)
    return
  }

  if (command === "setup") {
    const allowed = ["model", "base-url", "config", "skip-pull", "dry-run"]
    for (const key of Object.keys(argv)) {
      if (key === "_") continue
      if (!allowed.includes(key)) {
        process.stderr.write(`skills-route: unknown option "--${key}" for setup\n`)
        process.exitCode = 2
        return
      }
    }
    for (const key of ["model", "base-url", "config"]) {
      if (argv[key] === true) {
        process.stderr.write(`skills-route: --${key} requires a value\n`)
        process.exitCode = 2
        return
      }
    }
    const result = await runSetup({
      model: argv.model,
      baseUrl: argv["base-url"],
      configPath: argv.config,
      skipPull: Boolean(argv["skip-pull"]),
      dryRun: Boolean(argv["dry-run"]),
    })
    process.exitCode = result.exitCode
    return
  }

  if (command === "scan") {
    const allowed = []
    for (const key of Object.keys(argv)) {
      if (key === "_") continue
      if (!allowed.includes(key)) {
        process.stderr.write(`skills-route: unknown option "--${key}" for scan\n`)
        process.exitCode = 2
        return
      }
    }
    const config = loadConfig()
    const scan = scanPlugins({ switcher: config.switcher })
    process.stdout.write(
      `${formatScanReport(scan, { thresholdTokens: config.switcher.thresholdTokens })}\n`,
    )
    return
  }

  process.stderr.write(`skills-route: unknown command "${command}"\n`)
  process.exitCode = 2
}

// Compare real paths so a symlinked bin entrypoint still runs the CLI.
function resolveReal(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

if (process.argv[1] && resolveReal(process.argv[1]) === resolveReal(fileURLToPath(import.meta.url))) {
  // Exit quietly when the consumer closes the pipe early (for example, piping into head).
  process.stdout.on("error", (err) => {
    if (err?.code === "EPIPE") process.exit(0)
  })
  main().catch((err) => {
    process.stderr.write(`skills-route: ${err?.stack || err}\n`)
    process.exitCode = 1
  })
}
