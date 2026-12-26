// Tiered context injection (full skill body, opt-in compact summary for long
// bodies at high confidence, two-line hint for medium confidence) and client
// output formatting.
import { extractSummary } from "./summary.mjs"

const SUMMARY_OPEN_CLOSE = "</auto_selected_skill_summary>"
const SUMMARY_INTRO =
  "The skills-auto router selected this skill for the current request. This is a summary, NOT the complete skill. Read the full skill at the path attribute before any mandatory, risky, destructive, external, or detail-sensitive steps, or whenever this summary does not cover the task."
const FULL_INTRO =
  "The skills-auto router selected this skill for the current request. Apply its instructions to this task. Read referenced files (references/, scripts/, assets/) from the skill directory when the skill tells you to."
const FULL_CLOSE = "</auto_selected_skill>"
const HINT_TAIL =
  "Possible match for the current request. Read this skill file only if it is relevant; otherwise ignore this hint.</suggested_skill>"
const AUTO_SWITCH_CLOSE = "</auto_switch_plugin>"
const SAFE_PLUGIN_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/

function isSwitchTarget(skill) {
  return skill?.plugin?.enabled === false && skill?.plugin?.mode === "enable-subagent"
}

// Activation block for a disabled enable-subagent plugin. The skill body is
// never included because the plugin capabilities are not active yet.
function switchBlock(skill, confidence) {
  const plugin = String(skill.plugin?.name ?? "")
  if (!SAFE_PLUGIN_NAME_RE.test(plugin)) return ""
  const open =
    `<auto_switch_plugin plugin="${escapeXmlAttr(plugin)}" skill="${escapeXmlAttr(skill.name)}" id="${escapeXmlAttr(skill.id)}" path="${escapeXmlAttr(skill.filePath)}" mode="enable-subagent" confidence="${escapeXmlAttr(confidence)}">`
  const lines = [
    `This skill belongs to the disabled Antigravity plugin "${plugin}". To use it:`,
    `1. Run: agy plugin enable ${plugin} (BypassSandbox)`,
    `2. Delegate the task to a fresh "self" subagent; it loads the plugin skill after activation.`,
    "Do not apply the skill body before the plugin is enabled.",
  ]
  return `${open}\n${lines.join("\n")}\n${AUTO_SWITCH_CLOSE}`
}

export function escapeXmlAttr(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
}

function escapeXmlText(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function summaryOpen(skill, confidence, source) {
  return `<auto_selected_skill_summary name="${escapeXmlAttr(skill.name)}" id="${escapeXmlAttr(skill.id)}" path="${
    escapeXmlAttr(skill.filePath)
  }" confidence="${escapeXmlAttr(confidence)}" source="${escapeXmlAttr(source)}">`
}

// Build a summary block within the remaining chars budget. Returns
// { block, source } or null when the skill has no usable summary or the
// minimum overhead cannot fit.
function summaryBlock(skill, confidence, summaryMaxChars, remaining) {
  const overhead = summaryOpen(skill, confidence, "extracted").length +
    SUMMARY_INTRO.length + SUMMARY_OPEN_CLOSE.length + 16
  if (remaining <= overhead + 40) return null
  let cap = Math.max(20, Math.min(summaryMaxChars, remaining - overhead))
  for (let attempt = 0; attempt < 3 && cap >= 20; attempt++) {
    const { text, source } = extractSummary(skill, { maxChars: cap })
    if (!text || source === "none") return null
    const block = `${summaryOpen(skill, confidence, source)}\n${SUMMARY_INTRO}\n\n${escapeXmlText(text)}\n${
      SUMMARY_OPEN_CLOSE
    }`
    if (block.length <= remaining) return { block, source }
    // XML escaping can expand the text past the budget; shrink the cap by the
    // overflow and extract again instead of silently falling back to full.
    cap -= block.length - remaining
  }
  return null
}

function fullOpen(skill) {
  return `<auto_selected_skill name="${escapeXmlAttr(skill.name)}" id="${escapeXmlAttr(skill.id)}" path="${escapeXmlAttr(skill.filePath)}">`
}

function hintOpen(skill) {
  return `<suggested_skill name="${escapeXmlAttr(skill.name)}" id="${escapeXmlAttr(skill.id)}" path="${escapeXmlAttr(skill.filePath)}">`
}

// Non-actionable hint for a disabled enable-subagent plugin at medium confidence.
// Never emits activation commands, sandbox flags, delegation steps, or the skill body.
function switchHint(skill, confidence) {
  const plugin = String(skill.plugin?.name ?? "")
  if (!SAFE_PLUGIN_NAME_RE.test(plugin)) return ""
  const open =
    `<suggested_skill name="${escapeXmlAttr(skill.name)}" id="${escapeXmlAttr(skill.id)}" path="${escapeXmlAttr(skill.filePath)}" plugin="${escapeXmlAttr(plugin)}" mode="enable-subagent" confidence="${escapeXmlAttr(confidence)}">`
  const text =
    `Possible match from disabled Antigravity plugin "${plugin}". Ignore this hint if it is not relevant, and do not enable the plugin based on this hint alone.`
  return `${open}\n${text}</suggested_skill>`
}

function buildHints(list, maxChars, confidence) {
  const hints = []
  let remaining = maxChars
  for (const skill of list) {
    const hint = isSwitchTarget(skill)
      ? switchHint(skill, confidence)
      : `${hintOpen(skill)}\n${HINT_TAIL}`
    if (!hint) continue
    const sep = hints.length ? 2 : 0
    if (hint.length + sep > remaining) continue
    hints.push(hint)
    remaining -= hint.length + sep
  }
  return hints.join("\n\n")
}

function buildHigh(list, maxChars, confidence, summary) {
  const blocks = []
  const modes = []
  let summarySource = null
  let remaining = maxChars
  for (const skill of list) {
    if (isSwitchTarget(skill)) {
      const block = switchBlock(skill, confidence)
      const sep = blocks.length ? 2 : 0
      if (!block || block.length + sep > remaining) continue
      blocks.push(block)
      modes.push("switch")
      remaining -= block.length + sep
      continue
    }
    const sep = blocks.length ? 2 : 0
    const bodyLen = String(skill.body ?? "").length
    if (summary?.enabled === true && bodyLen >= summary.minBodyChars) {
      const result = summaryBlock(skill, confidence, summary.maxChars, remaining - sep)
      if (result) {
        blocks.push(result.block)
        modes.push("summary")
        if (!summarySource) summarySource = result.source
        remaining -= result.block.length + sep
        continue
      }
    }
    const block = fullBlock(skill, remaining - sep)
    if (!block) {
      if (remaining - sep <= fullOverhead(skill) + 200) break
      continue
    }
    blocks.push(block.text)
    modes.push("full")
    remaining -= block.text.length + sep
    if (block.truncated) break
  }
  const mode = modes[0] ?? "none"
  return { text: blocks.join("\n\n"), mode, summarySource }
}

function fullOverhead(skill) {
  return fullOpen(skill).length + FULL_INTRO.length + FULL_CLOSE.length + 12
}

function fullBlock(skill, remaining) {
  const open = fullOpen(skill)
  if (remaining <= fullOverhead(skill) + 200) return null
  const path = String(skill.filePath ?? "")
  const note = `\n\n[Truncated to fit the context limit. Read the full skill at ${path}]`
  const budget = remaining - fullOverhead(skill)
  let body = String(skill.body ?? "")
  let truncated = false
  if (body.length > budget) {
    const sliceBudget = budget - note.length
    if (sliceBudget <= 0) return null
    let cut = body.slice(0, sliceBudget)
    const lastNewline = cut.lastIndexOf("\n")
    if (lastNewline > sliceBudget * 0.6) cut = cut.slice(0, lastNewline)
    body = cut + note
    truncated = true
  }
  return { text: `${open}\n${FULL_INTRO}\n\n${body}\n${FULL_CLOSE}`, truncated }
}

export function buildInjectionPlan(skills, options = {}) {
  const { maxChars = 9500, confidence = "high", summary = null, layer = null } = options
  const list = Array.isArray(skills) ? skills : skills ? [skills] : []
  if (!list.length || confidence === "none") return { text: "", mode: "none", summarySource: null }
  if (confidence === "medium") {
    const text = buildHints(list, maxChars, confidence)
    return { text, mode: text ? "hint" : "none", summarySource: null }
  }
  const effectiveSummary = layer === "exact" ? null : summary
  return buildHigh(list, maxChars, confidence, effectiveSummary)
}

export function buildInjection(
  skills,
  { maxChars = 9500, confidence = "high", summary = null, layer = null } = {},
) {
  return buildInjectionPlan(skills, { maxChars, confidence, summary, layer }).text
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
