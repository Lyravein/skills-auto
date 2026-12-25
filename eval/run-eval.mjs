#!/usr/bin/env node
// Mini eval benchmark for skills-auto. Runs the labeled prompts in
// eval/prompts.json through the router with isolated state and reports
// precision, recall, false-positive rate, and average latency.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"

import { DEFAULT_CONFIG, loadConfig, route } from "../bin/skills-route.mjs"

const EVAL_DIR = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES_DIR = path.join(EVAL_DIR, "fixtures", "skills")
const PROMPTS_FILE = path.join(EVAL_DIR, "prompts.json")
const MODES = new Set(["lexical", "ollama", "all"])

function parseArgs(argv) {
  const args = { json: false, mode: "all" }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--json") {
      args.json = true
      continue
    }
    if (arg === "--mode") {
      const value = argv[i + 1]
      if (!value || value.startsWith("--")) return { error: "missing value for --mode" }
      args.mode = value
      i += 1
      continue
    }
    if (arg.startsWith("--mode=")) {
      args.mode = arg.slice("--mode=".length)
      continue
    }
    return { error: `unknown argument: ${arg}` }
  }
  if (!MODES.has(args.mode)) return { error: `invalid mode: ${args.mode}` }
  return args
}

function round(value, digits = 3) {
  return Number(Number(value).toFixed(digits))
}

function summarize(predictions, prompts) {
  const expectedNonNull = prompts.filter((entry) => entry.expected !== null).length
  const expectedNull = prompts.filter((entry) => entry.expected === null).length
  let predictedNonNull = 0
  let correct = 0
  let truePositive = 0
  let falsePositive = 0
  for (const item of predictions) {
    const predicted = item.predicted !== null
    if (predicted) predictedNonNull += 1
    if (item.predicted === item.expected) correct += 1
    if (item.expected !== null && item.predicted === item.expected) truePositive += 1
    if (item.expected === null && predicted) falsePositive += 1
  }
  const latencies = predictions.map((item) => item.latencyMs)
  const totalLatency = latencies.reduce((sum, value) => sum + value, 0)
  return {
    precision: round(predictedNonNull ? truePositive / predictedNonNull : 0),
    recall: round(expectedNonNull ? truePositive / expectedNonNull : 0),
    falsePositiveRate: round(expectedNull ? falsePositive / expectedNull : 0),
    avgLatencyMs: round(latencies.length ? totalLatency / latencies.length : 0, 2),
    predicted: predictedNonNull,
    correct,
  }
}

async function evaluate({ prompts, workspace, stateDir, mode }) {
  const config = loadConfig({
    extraSkillDirs: [FIXTURES_DIR],
    disabledSkills: [...DEFAULT_CONFIG.disabledSkills],
    llm: { enabled: false },
    embedding: {
      enabled: mode === "ollama",
      cacheDir: path.join(workspace, "cache"),
      // Ollama failures must surface as no-match, never as lexical fallback.
      fallbackToLexical: mode !== "ollama",
    },
  })
  const predictions = []
  for (const entry of prompts) {
    const started = performance.now()
    const result = await route({
      prompt: entry.prompt,
      cwd: workspace,
      home: workspace,
      sessionId: `eval-${mode}-${entry.id}`,
      config,
      includeGlobal: false,
      extraSkillDirs: [FIXTURES_DIR],
      stateDir,
      format: "json",
    })
    const latencyMs = performance.now() - started
    const predicted = result.confidence !== "none" && result.skill ? result.skill.id : null
    predictions.push({
      id: entry.id,
      expected: entry.expected,
      predicted,
      predictedMode: result.confidence,
      latencyMs,
    })
  }
  return summarize(predictions, prompts)
}

async function probeOllama(embedding = {}) {
  const rawBaseUrl = String(embedding.baseUrl || DEFAULT_CONFIG.embedding.baseUrl)
  let end = rawBaseUrl.length
  while (end > 0 && rawBaseUrl[end - 1] === "/") end -= 1
  const baseUrl = rawBaseUrl.slice(0, end)
  const model = String(embedding.model || DEFAULT_CONFIG.embedding.model)
  const configured = Number.isFinite(embedding.timeoutMs) ? embedding.timeoutMs : 1000
  const timeoutMs = Math.min(Math.max(200, configured), 1000)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${baseUrl}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: "skills-auto eval probe" }),
      signal: controller.signal,
    })
    if (!response.ok) return false
    const data = await response.json()
    return Array.isArray(data?.embeddings) && Array.isArray(data.embeddings[0])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function metricLine(name, metrics) {
  return `${name} precision=${metrics.precision} recall=${metrics.recall} falsePositiveRate=${metrics.falsePositiveRate} avgLatencyMs=${metrics.avgLatencyMs}`
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.error) {
    process.stderr.write(`run-eval: ${args.error}\n`)
    process.exitCode = 2
    return
  }

  const prompts = JSON.parse(fs.readFileSync(PROMPTS_FILE, "utf8"))
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "skills-auto-eval-"))
  const report = {}
  const lines = []

  try {
    if (args.mode === "lexical" || args.mode === "all") {
      const lexical = await evaluate({
        prompts,
        workspace,
        stateDir: path.join(workspace, "state-lexical"),
        mode: "lexical",
      })
      report.lexical = lexical
      lines.push(metricLine("lexical", lexical))
    }

    if (args.mode === "ollama" || args.mode === "all") {
      const config = loadConfig()
      const available = await probeOllama(config.embedding)
      if (!available) {
        report.ollama = { skipped: true }
        lines.push("ollama: skipped (unavailable)")
      } else {
        const ollama = await evaluate({
          prompts,
          workspace,
          stateDir: path.join(workspace, "state-ollama"),
          mode: "ollama",
        })
        report.ollama = {
          precision: ollama.precision,
          recall: ollama.recall,
          falsePositiveRate: ollama.falsePositiveRate,
          avgLatencyMs: ollama.avgLatencyMs,
        }
        lines.push(metricLine("ollama", ollama))
      }
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }

  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else process.stdout.write(`${lines.join("\n")}\n`)
}

main().catch((error) => {
  process.stderr.write(`run-eval: ${error?.stack || error}\n`)
  process.exitCode = 1
})
