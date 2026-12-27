import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline/promises"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { detectHosts, formatManualHostInstructions } from "./init-hosts.mjs"
import { buildInitPlan, formatInitPlan } from "./init-plan.mjs"
import { applyInitPlan } from "./init-apply.mjs"
import { runSetup } from "./setup.mjs"

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const HOSTS = new Set(["opencode", "antigravity", "claude", "portable"])
const VALUE_FLAGS = new Set([
  "host", "llm-base-url", "llm-model", "llm-api-key-env", "system-one-endpoint",
  "system-one-model", "system-one-api-key-env", "config", "home",
])
const BOOL_FLAGS = new Set(["dry-run", "yes", "lexical-only", "embedding", "pull-model", "summary", "switcher", "force-symlink"])

export function parseInitArgs(rawArgs) {
  const values = { hosts: [] }
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i]
    if (!arg.startsWith("--")) return { ok: false, error: `Unexpected argument "${arg}"` }
    const name = arg.slice(2)
    if (BOOL_FLAGS.has(name)) { values[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true; continue }
    if (!VALUE_FLAGS.has(name)) return { ok: false, error: `Unknown option "--${name}"` }
    const value = rawArgs[++i]
    if (!value || value.startsWith("--")) return { ok: false, error: `--${name} requires a value` }
    if (name === "host") {
      const hosts = value.split(",").map((host) => host.trim()).filter(Boolean)
      const invalid = hosts.find((host) => !HOSTS.has(host))
      if (invalid) return { ok: false, error: `Invalid host "${invalid}"; allowed: ${[...HOSTS].join(", ")}` }
      values.hosts.push(...hosts)
    } else values[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value
  }
  values.hosts = [...new Set(values.hosts)]
  return { ok: true, values }
}

function which(command) {
  const result = spawnSync("which", [command], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], shell: false })
  return result.status === 0 ? result.stdout.trim() : null
}

function createIO(input, output) {
  const lines = String(input ?? "").split(/\r?\n/)
  let index = 0
  return {
    ask: async (question, fallback = "") => {
      if (input === undefined && process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output })
        try { return (await rl.question(`${question}${fallback ? ` [${fallback}]` : ""}: `)).trim() || fallback }
        finally { rl.close() }
      }
      output.write(`${question}${fallback ? ` [${fallback}]` : ""}: `)
      const answer = lines[index++] ?? ""
      output.write(`${answer}\n`)
      return answer.trim() || fallback
    },
    close: () => rl?.close(),
  }
}

const enabled = (answer) => /^(y|yes)$/i.test(answer)

export async function runInitWizard(options = {}) {
  const { rawArgs = [], input, output = process.stdout, doctorFn, route, setupFn = runSetup, whichFn = which, now = () => Date.now() } = options
  const parsed = parseInitArgs(rawArgs)
  if (!parsed.ok) { output.write(`skills-route init: ${parsed.error}\n`); return { exitCode: 2, ok: false } }
  const flags = parsed.values
  const home = path.resolve(flags.home || os.homedir())
  const configPath = path.resolve(flags.config || path.join(PKG_ROOT, "config.json"))
  const stamp = String(now())
  const io = createIO(input, output)
  const interactive = !flags.yes && !flags.dryRun
  let hosts = flags.hosts.length ? flags.hosts : detectHosts({ home, env: options.env ?? process.env, whichFn })
  if (!hosts.length && !flags.hosts.length) {
    output.write("No supported host detected. Manual setup options:\n")
    output.write(`${formatManualHostInstructions("claude", PKG_ROOT)}\n${formatManualHostInstructions("portable", PKG_ROOT)}\n`)
    output.write(`${formatManualHostInstructions("antigravity-app", PKG_ROOT)} ${formatManualHostInstructions("antigravity-ide", PKG_ROOT)}\n`)
    return { exitCode: 0, ok: true, wrote: false, hosts: [] }
  }
  if (interactive && !flags.hosts.length) {
    const answer = await io.ask(`Detected ${hosts.join(", ")}. Select hosts (comma-separated, blank keeps detected)`, hosts.join(","))
    hosts = answer.split(",").map((host) => host.trim()).filter((host) => HOSTS.has(host))
  }

  const routing = {}
  if (flags.lexicalOnly) routing.lexicalOnly = true
  else {
    if (flags.embedding) routing.embedding = true
    else if (interactive && enabled(await io.ask("Enable optional Ollama embeddings? y/N", "n"))) routing.embedding = true
    for (const [key, question] of [["llmBaseUrl", "Optional LLM base URL"], ["llmModel", "Optional LLM model"], ["llmApiKeyEnv", "Optional LLM API key environment variable"]]) {
      const flag = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^-/, "")
      if (flags[key] !== undefined) routing[key] = flags[key]
      else if (interactive) { const answer = await io.ask(`${question} (blank disables)`, ""); if (answer) routing[key] = answer }
    }
    for (const [key, question] of [["systemOneEndpoint", "Optional System One endpoint (shadow only)"], ["systemOneModel", "Optional System One model"], ["systemOneApiKeyEnv", "Optional System One API key environment variable"]]) {
      if (flags[key] !== undefined) routing[key] = flags[key]
      else if (interactive) { const answer = await io.ask(`${question} (blank disables)`, ""); if (answer) routing[key] = answer }
    }
    if (flags.summary) routing.summary = true
    else if (interactive && enabled(await io.ask("Enable summary injection? y/N", "n"))) routing.summary = true
    if (flags.switcher) routing.switcher = true
    else if (interactive && enabled(await io.ask("Enable Antigravity plugin switcher? y/N", "n"))) routing.switcher = true
  }

  let plan = buildInitPlan({ hosts, routing, configPath, home, pkgRoot: PKG_ROOT, forceSymlink: flags.forceSymlink, stamp })
  output.write(`${formatInitPlan(plan)}\n`)
  if (!plan.ok) return { exitCode: 1, ok: false, plan, wrote: false }
  if (flags.dryRun) return { exitCode: 0, ok: true, plan, wrote: false }
  const confirmed = flags.yes || enabled(await io.ask("Apply these changes? y/N", "n"))
  if (!confirmed) { output.write("Cancelled; no files were changed.\n"); return { exitCode: 0, ok: true, plan, wrote: false } }

  if (plan.conflicts?.length && !flags.forceSymlink) {
    output.write("Apply stopped: resolve the symlink conflicts or rerun with --force-symlink and confirm.\n")
    return { exitCode: 1, ok: false, plan, wrote: false }
  }

  if (routing.embedding) {
    const pullModel = flags.pullModel && (flags.yes || enabled(await io.ask("Confirm downloading the configured Ollama model? y/N", "n")))
    const isolatedConfig = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "skills-init-")), "config.json")
    let embeddingSetup
    try {
      embeddingSetup = await setupFn({
        configPath: isolatedConfig, model: plan.config.embedding.model,
        baseUrl: plan.config.embedding.baseUrl, skipPull: !pullModel, dryRun: false,
        log: (line) => output.write(`${line}\n`),
      })
    } catch (error) { embeddingSetup = { ok: false, error: error.message } }
    try { fs.rmSync(path.dirname(isolatedConfig), { recursive: true, force: true }) } catch { /* temporary setup state */ }
    if (!embeddingSetup?.ok) {
      routing.embedding = false
      output.write("Ollama is unavailable or embedding setup failed; continuing with lexical routing and embedding inactive.\n")
      plan = buildInitPlan({ hosts, routing, configPath, home, pkgRoot: PKG_ROOT, forceSymlink: flags.forceSymlink, stamp })
      output.write(`${formatInitPlan(plan)}\n`)
    }
  }

  const result = applyInitPlan(plan, { confirmOverwrite: Boolean(flags.forceSymlink && confirmed), stamp })
  if (!result.ok) output.write(`Apply failed: ${result.failed}\n`)
  else output.write("Wizard file operations completed; host verification follows.\n")
  for (const step of result.applied) output.write(`Succeeded step: ${step.type} ${step.path ?? step.linkPath} (${step.action ?? "created"})\n`)
  if (!result.ok) output.write(`Failed step: ${result.failed}\n`)
  if (result.backups.length) output.write(`Backups: ${result.backups.map((item) => item.backupPath).join(", ")}\n`)
  if (result.rollbackInstructions.length) output.write(`Manual rollback commands:\n${result.rollbackInstructions.map((line) => `  ${line}`).join("\n")}\n`)
  const supported = hosts.filter((host) => host === "opencode" || host === "antigravity")
  const doctorResults = []
  if (result.ok && supported.length) {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "skills-init-doctor-"))
    const runDoctor = doctorFn ?? (async ({ host }) => {
      const old = {
        config: process.env.SKILLS_AUTO_CONFIG, state: process.env.SKILLS_AUTO_STATE_DIR,
        trace: process.env.SKILLS_AUTO_TRACE_DIR, cache: process.env.SKILLS_AUTO_CACHE_DIR,
        data: process.env.SKILLS_AUTO_DATA_DIR, xdg: process.env.XDG_CONFIG_HOME, home: process.env.HOME,
      }
      process.env.SKILLS_AUTO_CONFIG = configPath
      process.env.SKILLS_AUTO_STATE_DIR = isolated
      process.env.SKILLS_AUTO_TRACE_DIR = path.join(isolated, "trace")
      process.env.SKILLS_AUTO_CACHE_DIR = path.join(isolated, "cache")
      process.env.SKILLS_AUTO_DATA_DIR = path.join(isolated, "data")
      process.env.XDG_CONFIG_HOME = path.join(home, ".config")
      process.env.HOME = home
      try {
        const { doctor } = await import("./doctor.mjs")
        return await doctor({ host, route })
      }
      finally {
        if (old.config === undefined) delete process.env.SKILLS_AUTO_CONFIG; else process.env.SKILLS_AUTO_CONFIG = old.config
        if (old.state === undefined) delete process.env.SKILLS_AUTO_STATE_DIR; else process.env.SKILLS_AUTO_STATE_DIR = old.state
        if (old.trace === undefined) delete process.env.SKILLS_AUTO_TRACE_DIR; else process.env.SKILLS_AUTO_TRACE_DIR = old.trace
        if (old.cache === undefined) delete process.env.SKILLS_AUTO_CACHE_DIR; else process.env.SKILLS_AUTO_CACHE_DIR = old.cache
        if (old.data === undefined) delete process.env.SKILLS_AUTO_DATA_DIR; else process.env.SKILLS_AUTO_DATA_DIR = old.data
        if (old.xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = old.xdg
        if (old.home === undefined) delete process.env.HOME; else process.env.HOME = old.home
      }
    })
    for (const host of supported) {
      try {
        const report = await runDoctor({ host, stateDir: isolated, configPath })
        const ok = typeof report === "string" ? !report.split("\n").some((line) => line.startsWith("FAILED ")) : report?.ok === true
        doctorResults.push({ host, ok, report })
        output.write(`Doctor ${host}: ${ok ? "passed" : "failed"}\n${typeof report === "string" ? report : JSON.stringify(report)}\n`)
      } catch (error) { doctorResults.push({ host, ok: false, report: error.message }); output.write(`Doctor ${host}: failed (${error.message})\n`) }
    }
    try { fs.rmSync(isolated, { recursive: true, force: true }) } catch { /* best effort */ }
  }
  output.write(`Follow-up: skills-route status --last; skills-route doctor --host opencode; skills-route doctor --host antigravity. Disable cache with cache.enabled=false or SKILLS_AUTO_DISCOVERY_CACHE=0.\n`)
  output.write("Manual rollback: restore config backups with cp BACKUP ORIGINAL; restore a replaced symlink with mv BACKUP LINK; remove newly created links with rm LINK.\n")
  const doctorFailed = doctorResults.some((item) => !item.ok)
  if (doctorFailed) output.write("Initialization incomplete: at least one doctor check failed. Review the successful steps, failures, and backups above.\n")
  return { exitCode: result.ok && !doctorFailed ? 0 : 1, ok: result.ok && !doctorFailed, plan, result, doctorResults, wrote: result.applied.length > 0 }
}
