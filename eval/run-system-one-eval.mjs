#!/usr/bin/env node
// Provider-agnostic shadow eval for System One: compares baseline routing
// against the configured endpoint and model on curated ambiguous prompts.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import {
  DEFAULT_CONFIG,
  buildIndex,
  discoverSkills,
  loadConfig,
  route,
  scoreSkills,
} from "../bin/skills-route.mjs"
import { deriveProviderLabel, normalizeSystemOne, runSystemOneShadow } from "../lib/system-one.mjs"

const EVAL_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = path.join(EVAL_DIR, "fixtures", "skills")
const PROMPTS_FILE = path.join(EVAL_DIR, "system-one-prompts.json")

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function percentile(values, p) {
  if (values.length === 0) return null
  if (values.length === 1) return values[0]
  const idx = (values.length - 1) * (p / 100)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  return values[lo] + (values[hi] - values[lo]) * (idx - lo)
}

function rate(count, total) {
  return total > 0 ? `${((count / total) * 100).toFixed(1)}%` : "0.0%"
}

function mean(values) {
  if (!values.length) return "n/a"
  return (values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2)
}

function mockResponse(body) {
  const criteria = body?.questions?.skill?.criteria ?? {}
  const ids = Object.keys(criteria).filter((id) => id !== "none")
  const state = String(body?.state ?? "").toLowerCase()
  const noMatch = /weather|cuaca|relativitas|relativity/.test(state)
  const choice = noMatch || ids.length === 0 ? "none" : ids[0]
  const probabilities = choice === "none" ? { none: 0.9 } : { [choice]: 0.87, none: 0.13 }
  return {
    model: body?.model ?? "mock-model",
    answers: {
      skill: {
        type: "choice",
        choice,
        probabilities,
        confidence: 0.81,
      },
    },
    usage: {
      input_tokens: Math.max(1, Math.ceil(JSON.stringify(body ?? {}).length / 4)),
      output_tokens: 0,
    },
  }
}

function evalConfig(mock) {
  if (mock) {
    return normalizeSystemOne({
      enabled: true,
      endpoint: "https://mock.invalid/systemone",
      model: "mock-model",
      apiKeyEnv: "",
      timeoutMs: 500,
      maxCandidates: 5,
    })
  }
  const local = loadConfig().systemOne
  const cfg = normalizeSystemOne({ ...local, enabled: true })
  if (!cfg.endpoint || !cfg.model) {
    throw new Error(
      "systemOne.endpoint and systemOne.model are required in local config for live eval;" +
      " set both and retry, or run with --mock (no endpoint or model is guessed).",
    )
  }
  if (cfg.apiKeyEnv !== "") {
    const key = process.env[cfg.apiKeyEnv]
    if (typeof key !== "string" || key.trim().length === 0) {
      throw new Error(
        `environment variable ${cfg.apiKeyEnv} referenced by systemOne.apiKeyEnv is not set;` +
        " export it in this environment and retry, or run with --mock.",
      )
    }
  }
  return cfg
}

async function main() {
  const args = new Set(process.argv.slice(2))
  const mock = args.has("--mock")
  const prompts = JSON.parse(fs.readFileSync(PROMPTS_FILE, "utf8"))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-system-one-eval-"))
  const lines = []
  try {
    const cfg = evalConfig(mock)
    const provider = deriveProviderLabel(cfg.endpoint) ?? "unknown"
    if (mock) lines.push("Mode: mock (no network calls)")
    else lines.push(`Mode: live (provider=${provider}, model=${cfg.model})`)

    const baselineCfg = { ...clone(DEFAULT_CONFIG), stateDir: path.join(workspace, "state") }
    baselineCfg.systemOne = { ...baselineCfg.systemOne, enabled: false }

    const usage = { input: 0, output: 0, seen: false }
    const recordUsage = (data) => {
      const input = data?.usage?.input_tokens
      const output = data?.usage?.output_tokens
      if (typeof input === "number" && Number.isFinite(input) && input >= 0) {
        usage.input += input
        usage.seen = true
      }
      if (typeof output === "number" && Number.isFinite(output) && output >= 0) {
        usage.output += output
        usage.seen = true
      }
    }
    const mockFetch = async (_url, init) => {
      const body = JSON.parse(init?.body ?? "{}")
      const data = mockResponse(body)
      recordUsage(data)
      return { ok: true, status: 200, json: async () => data }
    }
    const liveFetch = async (url, init) => {
      const response = await fetch(url, init)
      try {
        recordUsage(await response.clone().json())
      } catch { /* usage accounting is best effort */ }
      return response
    }
    const fetchImpl = mock ? mockFetch : liveFetch
    const env = mock ? {} : process.env

    const skills = discoverSkills({
      cwd: workspace,
      home: workspace,
      config: baselineCfg,
      includeGlobal: false,
      extraSkillDirs: [FIXTURES_DIR],
    })
    const index = buildIndex(skills)
    const rows = []
    for (const entry of prompts) {
      const baseline = await route({
        prompt: entry.prompt,
        cwd: workspace,
        home: workspace,
        sessionId: `system-one-eval-${entry.id}`,
        config: baselineCfg,
        includeGlobal: false,
        extraSkillDirs: [FIXTURES_DIR],
        stateDir: baselineCfg.stateDir,
        format: "json",
      })
      const actual = baseline.confidence !== "none" && baseline.skill ? baseline.skill.id : "none"
      const scored = scoreSkills(entry.prompt, index, {
        minLexicalMatches: baselineCfg.minLexicalMatches,
      })
      const candidates = scored.slice(0, cfg.maxCandidates)
      const shadow = await runSystemOneShadow({
        prompt: entry.prompt,
        candidates,
        config: cfg,
        fetchImpl,
        env,
      })
      const usable = shadow.status === "ok" || shadow.status === "abstain"
      const choice = usable ? (shadow.choice ?? "none") : null
      const effectiveChoice = shadow.status === "abstain" ? "none" : choice
      rows.push({
        id: entry.id,
        expected: entry.expected,
        baseline: actual,
        status: shadow.status,
        choice,
        latency: shadow.latency,
        labelAgree: usable ? effectiveChoice === entry.expected : null,
        baselineAgree: actual === entry.expected,
        vsBaseline: usable ? effectiveChoice === actual : null,
      })
    }

    lines.push(`System One shadow eval (${rows.length} cases)`)
    for (const row of rows) {
      const latency = Number.isFinite(row.latency) ? row.latency.toFixed(2) : "n/a"
      lines.push(
        `  ${row.id}: expected=${row.expected} baseline=${row.baseline}` +
        ` shadow=${row.choice ?? "null"} status=${row.status}` +
        ` labelAgree=${row.labelAgree === null ? "n/a" : row.labelAgree}` +
        ` baselineAgree=${row.baselineAgree} vsBaseline=${row.vsBaseline === null ? "n/a" : row.vsBaseline}` +
        ` latencyMs=${latency}`,
      )
    }
    const total = rows.length
    const usable = rows.filter((row) => row.labelAgree !== null)
    const labelHits = usable.filter((row) => row.labelAgree === true).length
    const baselineHits = rows.filter((row) => row.baselineAgree).length
    const vsHits = usable.filter((row) => row.vsBaseline === true).length
    const statusCount = (name) => rows.filter((row) => row.status === name).length
    const latencies = rows
      .map((row) => row.latency)
      .filter((value) => Number.isFinite(value) && value >= 0)
      .sort((a, b) => a - b)
    const p50 = percentile(latencies, 50)
    const p95 = percentile(latencies, 95)
    const failed = statusCount("failed")
    const abstained = statusCount("abstain")
    const unavailable = statusCount("unavailable")
    lines.push("Summary:")
    lines.push(`  baseline label agreement: ${baselineHits}/${total} (${rate(baselineHits, total)})`)
    lines.push(`  shadow label agreement: ${labelHits}/${usable.length} (${rate(labelHits, usable.length)}) of usable responses`)
    lines.push(`  shadow vs baseline agreement: ${vsHits}/${usable.length} (${rate(vsHits, usable.length)}) of usable responses`)
    lines.push(`  statuses: ok=${statusCount("ok")} abstain=${abstained} unavailable=${unavailable} failed=${failed}`)
    lines.push(`  abstention rate: ${rate(abstained, total)}`)
    lines.push(`  failure rate: ${rate(failed, total)}`)
    lines.push(
      `  latency ms: n=${latencies.length} mean=${mean(latencies)}` +
      ` p50=${p50 === null ? "n/a" : p50.toFixed(2)}` +
      ` p95=${p95 === null ? "n/a" : p95.toFixed(2)}`,
    )
    lines.push(usage.seen
      ? `  tokens: input=${usage.input} output=${usage.output} (no cost estimate; pricing depends on the chosen endpoint)`
      : "  tokens: not reported in response (no cost estimate; pricing depends on the chosen endpoint)")
    if (statusCount("ok") + abstained === 0) {
      const check = cfg.apiKeyEnv !== ""
        ? `the ${cfg.apiKeyEnv} environment variable and network access`
        : "network access"
      lines.push(
        `  System One unavailable: no valid response from provider=${provider} using model=${cfg.model}.` +
        ` Check ${check}, then retry.`,
      )
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
  process.stdout.write(`${lines.join("\n")}\n`)
}

main().catch((error) => {
  process.stderr.write(`run-system-one-eval: ${error?.message ?? "failed"}\n`)
  process.exitCode = 1
})
