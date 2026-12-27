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
import { hydrateSkillBody, loadDiscoveryCache, saveDiscoveryCache } from "../lib/discovery-cache.mjs"
import { buildIndex, exactMatch, isChitchat, scoreSkills } from "../lib/lexical.mjs"
import { buildInjection, buildInjectionPlan, formatOutput } from "../lib/injection.mjs"
import { scoreEmbedding } from "../lib/embedding.mjs"
import { llmRoute } from "../lib/llm.mjs"
import { normalizeSystemOne, runSystemOneShadow } from "../lib/system-one.mjs"
import { runSetup } from "../lib/setup.mjs"
import { formatScanReport, scanPlugins } from "../lib/plugins.mjs"
import { processStopEvent, recordOnDemand, resolveDataDir } from "../lib/usage.mjs"
import { buildSessionStartMessage } from "../lib/session-start.mjs"

export { DEFAULT_CONFIG, loadConfig } from "../lib/config.mjs"
export { resetSession } from "../lib/state.mjs"
export { discoverSkills, parseFrontmatter, parseSkillFile } from "../lib/discovery.mjs"
export {
  CACHE_VERSION,
  cacheFingerprint,
  hydrateSkillBody,
  loadDiscoveryCache,
  resolveCacheDir,
  saveDiscoveryCache,
  scanSkillFiles,
} from "../lib/discovery-cache.mjs"
export { buildIndex, scoreSkills, tokenize, stem } from "../lib/lexical.mjs"
export { buildInjection, buildInjectionPlan, formatOutput } from "../lib/injection.mjs"
export {
  normalizeSystemOne,
  isSystemOneEndpoint,
  isSystemOneUrl,
  deriveProviderLabel,
  buildSystemOneRequest,
  parseSystemOneResponse,
  runSystemOneShadow,
} from "../lib/system-one.mjs"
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

import { decision, status } from "../lib/trace.mjs"
import { stats } from "../lib/trace-stats.mjs"

const HOST_COMMANDS = new Map([
  ["antigravity", new Set(["compact"])],
])

function isHostCommand(promptText, host) {
  const commands = HOST_COMMANDS.get(host)
  if (!commands) return false
  const match = /^\s*\/([a-z0-9][a-z0-9-]*)(?:\s|$)/i.exec(promptText)
  return Boolean(match && commands.has(match[1].toLowerCase()))
}

function evaluateLexical(promptText, skills, cfg, measure, prebuiltIndex = null) {
  const minLexicalMatches = Number.isFinite(cfg.minLexicalMatches) ? cfg.minLexicalMatches : DEFAULT_CONFIG.minLexicalMatches
  const threshold = Number.isFinite(cfg.threshold) ? cfg.threshold : DEFAULT_CONFIG.threshold
  const margin = Number.isFinite(cfg.margin) ? cfg.margin : DEFAULT_CONFIG.margin
  const index = prebuiltIndex ?? measure('index', () => buildIndex(skills))
  const scored = measure('scoring', () => scoreSkills(promptText, index, { minLexicalMatches }))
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

export async function route(options = {}) {
  const trace = decision(options)
  try {
    const result = await runRoute(options, trace)
    trace.finish(result)
    return result
  } catch (error) {
    trace.finish(null, error)
    throw error
  }
}

async function runRoute({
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
}, {record, measure, resolve, resolver}) {
  const cfg = config ?? loadConfig()
  const dir = stateDir || process.env.SKILLS_AUTO_STATE_DIR || cfg.stateDir || path.join(os.tmpdir(), "skills-auto")
  const stateFile = stateFilePath(dir, sessionKey({ sessionId, cwd }))
  record.stateFile = stateFile
  const budget = maxChars ?? cfg.maxInjectChars ?? 9500
  let skillCount = 0

  const done = (layer, confidence, picked = [], injection = "", scores = [], plan = null) => {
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
      injectionMode: plan?.mode ?? "none",
      summarySource: plan?.summarySource ?? null,
    }
  }

  const promptText = String(prompt ?? "")
  const hash = promptHash(promptText)
  const state = readState(stateFile)
  const remember = () => {
    state.lastPromptHash = hash
    state.updatedAt = Date.now()
    writeState(stateFile, state, { stateDir: dir, stateMaxAgeDays: cfg.stateMaxAgeDays })
  }
  const skip = (reason, layer = 'skip', scores = []) => {
    // PreInvocation repeats across tool calls. Remember misses without marking any skill emitted.
    if (host === "antigravity" && !reset && promptText.trim() && hash !== state.lastPromptHash && reason !== 'resolver-failed') {
      remember()
    }
    record.reason = reason
    return done(layer, 'none', [], '', scores)
  }
  if (reset) {
    try {
      fs.rmSync(stateFile, { force: true })
    } catch {
      // ignore
    }
    return skip('reset')
  }

  if (!promptText.trim()) return skip('empty')

  if (state.lastPromptHash === hash) return skip('repeated-prompt')
  if (isChitchat(promptText)) return skip('chitchat')
  if (isHostCommand(promptText, host)) return skip('host-command')

  const cacheEnabled = cfg.cache?.enabled !== false && process.env.SKILLS_AUTO_DISCOVERY_CACHE !== "0"
  let skills
  let lexicalIndex
  let cacheStatus = "disabled"
  if (cacheEnabled) {
    const lookup = measure('discovery', () => loadDiscoveryCache({
      cwd, home, config: cfg, includeGlobal, extraSkillDirs, host,
    }))
    if (lookup.status === "hit") {
      cacheStatus = "hit"
      skills = lookup.skills
      lexicalIndex = lookup.index
    } else {
      cacheStatus = lookup.status
      skills = measure('discovery', () => discoverSkills({ cwd, home, config: cfg, includeGlobal, extraSkillDirs, host }))
      lexicalIndex = measure('index', () => buildIndex(skills))
      saveDiscoveryCache({
        cacheDir: lookup.cacheDir,
        fingerprint: lookup.fingerprint,
        files: lookup.files,
        skills,
        index: lexicalIndex,
      })
    }
  } else {
    skills = measure('discovery', () => discoverSkills({ cwd, home, config: cfg, includeGlobal, extraSkillDirs, host }))
    lexicalIndex = measure('index', () => buildIndex(skills))
  }
  record.cache = cacheStatus
  record.skillCount = skills.length
  skillCount = skills.length
  const maxSkills = Math.max(1, cfg.maxSkills ?? 1)

  // Emit a match only when an injection is produced, recording the dedupe
  // markers and the last prompt hash in the same state write.
  const emit = (picked, layer, confidence, scores) => {
    const prepared = cacheStatus === "hit"
      ? picked.map((skill) => hydrateSkillBody(skill) ?? skill)
      : picked
    const summary = layer === "exact" ? null : cfg.injection?.summary
    const plan = measure('injection', () => buildInjectionPlan(prepared, { maxChars: budget, confidence, summary }))
    const injection = plan.text
    if (!injection) return skip('empty-injection', layer, scores)
    for (const skill of prepared) {
      if (confidence === "medium") continue
      if (skill.plugin?.enabled !== false || skill.plugin?.mode !== "enable-subagent") continue
      try {
        recordOnDemand(resolveDataDir({ config: cfg, home }), skill.plugin.name)
      } catch {
        // On-demand tracking is best effort and never blocks injection.
      }
    }
    const now = Date.now()
    for (const skill of prepared) state.injected[skill.id] = now
    remember()
    return done(layer, confidence, prepared, injection, scores, plan)
  }

  const systemOneCfg = normalizeSystemOne(cfg.systemOne)
  // Read-only shadow telemetry. It runs only on ambiguous paths and never
  // changes selection, confidence, injection, state, dedupe, or retry.
  const shadow = async (result, candidates) => {
    if (!systemOneCfg.enabled || !Array.isArray(candidates) || candidates.length < 2) return result
    try {
      const s = await runSystemOneShadow({ prompt: promptText, candidates, config: systemOneCfg })
      const usable = s.status === "ok" || s.status === "abstain"
      const choice = usable ? (s.choice ?? "none") : null
      const effectiveChoice = s.status === "abstain" ? "none" : choice
      const actualId = result?.skills?.[0]?.id ?? "none"
      const agreement = usable ? (effectiveChoice === actualId ? "agree" : "disagree") : null
      resolver("system-one", s.status, s.latency, {
        choice,
        topProb: s.topProb,
        confidence: s.confidence,
        agreement,
        provider: s.provider,
        model: s.model,
      })
    } catch {
      // Shadow failures are telemetry only.
    }
    return result
  }

  // Layer 1: exact match bypasses thresholds and min match units.
  const exact = measure('scoring', () => exactMatch(skills, promptText))
  if (exact?.skill) {
    record.exact = exact.skill.id
    if (state.injected[exact.skill.id]) return skip('dedupe', 'exact')
    return emit([exact.skill], "exact", "high", [])
  }

  const embedding = cfg.embedding ?? {}
  const allowLexical = embedding.fallbackToLexical ?? DEFAULT_CONFIG.embedding.fallbackToLexical
  if (embedding.enabled) {
    const result = await resolve('embedding', () => scoreEmbedding({ prompt: promptText, skills, embedding, host }))
    if (result.ok) {
      const ranked = Array.isArray(result.ranked) ? result.ranked : []
      const confidence = result.confidence ?? "none"
      const top = ranked[0]
      if (!top || confidence === "none") {
        if (!allowLexical) return skip(skills.length ? 'below-threshold' : 'no-skills', 'embedding', ranked)
      } else {
        // Medium tier prefers an unambiguous lexical winner over the embedding pick.
        if (confidence === "medium" && allowLexical) {
          const lexical = evaluateLexical(promptText, skills, cfg, measure, lexicalIndex)
          if (lexical.winner && !lexical.ambiguous) {
            if (state.injected[lexical.winner.skill.id]) return skip('dedupe', 'lexical', lexical.scored)
            const pickedLexical = pickLexicalSkills(lexical.candidates, lexical.winner, state, maxSkills)
            return emit(pickedLexical, "lexical", "high", lexical.scored)
          }
        }
        if (state.injected[top.skill.id]) return skip('dedupe', 'embedding', ranked)
        const floor = confidence === "high"
          ? (Number.isFinite(embedding.highThreshold) ? embedding.highThreshold : DEFAULT_CONFIG.embedding.highThreshold)
          : (Number.isFinite(embedding.mediumThreshold) ? embedding.mediumThreshold : DEFAULT_CONFIG.embedding.mediumThreshold)
        const shadowCandidates = confidence === "medium"
          ? ranked
            .filter((entry) => Number.isFinite(entry.score) && entry.score >= floor)
            .slice(0, systemOneCfg.maxCandidates)
          : []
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
            const choice = await resolve('llm', () => llmRoute({ prompt: promptText, candidates: mediumCandidates, llm: cfg.llm }))
            if (choice?.skill && !state.injected[choice.skill.id]) {
              record.llmPicked = true
              return shadow(emit([choice.skill], "embedding", "medium", ranked), shadowCandidates)
            }
          }
        }
        return shadow(emit(picked, "embedding", confidence, ranked), shadowCandidates)
      }
    } else if (!allowLexical) return skip('resolver-failed', 'embedding')
  }

  // Layer 2: lexical scorer, the default and the embedding fallback.
  const lexical = evaluateLexical(promptText, skills, cfg, measure, lexicalIndex)
  const { scored, candidates, winner, ambiguous } = lexical
  if (!winner) return skip(skills.length ? 'below-threshold' : 'no-skills', 'lexical', scored)

  // Winner-first dedupe: the top ranked skill is final before any tier check.
  if (state.injected[winner.skill.id]) return skip('dedupe', 'lexical', scored)

  let picked = [winner.skill]
  const shadowCandidates = ambiguous
    ? candidates.slice(0, systemOneCfg.maxCandidates)
    : []
  if (ambiguous) {
    const choice = await resolve('llm', () => llmRoute({ prompt: promptText, candidates: candidates.slice(0, 3), llm: cfg.llm }))
    if (choice === undefined) return shadow(skip('resolver-failed', 'lexical', scored), shadowCandidates)
    if (choice === null || choice === 'unavailable') {
      return shadow(skip('ambiguous', 'lexical', scored), shadowCandidates)
    }
    record.llmPicked = true
    if (state.injected[choice.skill.id]) return skip('dedupe', 'lexical', scored)
    picked = [choice.skill]
  } else if (maxSkills > 1) {
    picked = pickLexicalSkills(candidates, winner, state, maxSkills)
  }
  const result = emit(picked, "lexical", "high", scored)
  return ambiguous ? shadow(result, shadowCandidates) : result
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

  let report
  const result = await route({
    source: 'stdin',
    onDelivery: save => { report = save },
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
  report?.(result.injection ? (format === 'antigravity' ? 'systemMessage' : 'text') : 'none', result.injection.length)
  return result
}

async function main() {
  const raw = process.argv.slice(2)
  if (raw[0] === "init") {
    const { runInitWizard } = await import("../lib/init-wizard.mjs")
    const result = await runInitWizard({ rawArgs: raw.slice(1), route })
    process.exitCode = result.exitCode
    return
  }
  const argv = parseArgv(raw)
  const command = argv._[0] || "route"
  for (const key of ["state-dir", "cwd", "session", "format", "prompt", "max-chars"]) {
    if (argv[key] === true || argv[key] === "") {
      process.stderr.write(`skills-route: --${key} requires a value\n`)
      process.exitCode = 2
      return
    }
  }
  const allowedHosts = ["opencode", "antigravity", "default"]
  if (command === "status" || command === "stats") allowedHosts.push("claude", "portable")
  if (argv.host !== undefined && argv.host !== false) {
    if (argv.host === true || !allowedHosts.includes(argv.host)) {
      const detail = argv.host === true ? "requires a value" : `invalid value "${argv.host}"`
      process.stderr.write(`skills-route: --host ${detail}; allowed: ${allowedHosts.join(", ")}\n`)
      process.exitCode = 2
      return
    }
  }
  const host = argv.host ?? ""

  if (command === 'status') {
    console.log(status({host, stateDir: argv['state-dir'], config: loadConfig()}))
    return
  }
  if (command === 'stats') {
    console.log(stats({ host, stateDir: argv['state-dir'], config: loadConfig() }))
    return
  }
  if (command === 'doctor') {
    const {doctor} = await import('../lib/doctor.mjs')
    console.log(await doctor({host,route}))
    return
  }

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
      source: 'cli',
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
