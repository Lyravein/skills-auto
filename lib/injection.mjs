// Tiered context injection (full skill body for high confidence, two-line
// hint for medium confidence) and client output formatting.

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

function buildFull(list, maxChars, confidence) {
  const blocks = []
  let remaining = maxChars
  for (const skill of list) {
    if (isSwitchTarget(skill)) {
      const block = switchBlock(skill, confidence)
      const sep = blocks.length ? 2 : 0
      if (!block || block.length + sep > remaining) continue
      blocks.push(block)
      remaining -= block.length + sep
      continue
    }
    const open = fullOpen(skill)
    const overhead = open.length + FULL_INTRO.length + FULL_CLOSE.length + 12
    if (remaining <= overhead + 200) break

    const path = String(skill.filePath ?? "")
    const note = `\n\n[Truncated to fit the context limit. Read the full skill at ${path}]`
    const budget = remaining - overhead
    let body = String(skill.body ?? "")
    let truncated = false

    if (body.length > budget) {
      const sliceBudget = budget - note.length
      // Without room for even the note, skip this skill instead of emitting a
      // block that would overflow maxChars or lack a closing tag.
      if (sliceBudget <= 0) break
      let cut = body.slice(0, sliceBudget)
      const lastNewline = cut.lastIndexOf("\n")
      if (lastNewline > sliceBudget * 0.6) cut = cut.slice(0, lastNewline)
      body = cut + note
      truncated = true
    }

    const block = `${open}\n${FULL_INTRO}\n\n${body}\n${FULL_CLOSE}`
    blocks.push(block)
    remaining -= block.length + 2
    if (truncated) break
  }
  return blocks.join("\n\n")
}

export function buildInjection(skills, { maxChars = 9500, confidence = "high" } = {}) {
  const list = Array.isArray(skills) ? skills : skills ? [skills] : []
  if (!list.length || confidence === "none") return ""
  if (confidence === "medium") return buildHints(list, maxChars, confidence)
  return buildFull(list, maxChars, confidence)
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
