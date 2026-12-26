// OpenCode V2 plugin adapter for skills-auto.
//
// This file is a thin transport: it asks the shared core which skills match
// the prompt, attaches the known ones to the prompt, and injects the text of
// unknown skills. Medium confidence results inject a hint and attach nothing.
//
// Load it by symlinking this file into ~/.config/opencode/plugins/ (or
// .opencode/plugins/), or by adding this package to `plugins` in opencode.json.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

let corePromise = null

function findCore() {
  let here = fileURLToPath(import.meta.url)
  try {
    here = fs.realpathSync(here)
  } catch {
    // keep the unresolved path
  }
  const candidates = [
    process.env.SKILLS_AUTO_CORE,
    path.resolve(path.dirname(here), "../../bin/skills-route.mjs"),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return ""
}

function loadCore() {
  if (!corePromise) {
    const corePath = findCore()
    if (!corePath) {
      throw new Error("skills-auto: core not found; set SKILLS_AUTO_CORE or keep the package layout intact")
    }
    corePromise = import(pathToFileURL(corePath).href)
  }
  return corePromise
}

async function knownSkillIds(ctx, onError) {
  if (typeof ctx?.skill?.list !== "function") return new Set()
  try {
    const listed = await ctx.skill.list()
    const data = Array.isArray(listed) ? listed : (listed?.data ?? [])
    return new Set(data.map((s) => String(s?.id ?? "")))
  } catch (err) {
    onError?.(err)
    return new Set()
  }
}

const SkillsAutoPlugin = {
  id: "skills-auto",

  async setup(ctx) {
    const { route, buildInjection, loadConfig } = await loadCore()
    const cwd = ctx?.location?.directory || process.cwd()
    let warnedSkillList = false
    const onError = () => {
      if (warnedSkillList) return
      warnedSkillList = true
      console.warn("[skills-auto] ctx.skill.list failed; using text injection")
    }
    await ctx?.session?.hook?.("prompt", async (event) => {
      const prompt = event?.prompt?.text ?? ""
      let result
      let report
      try {
        result = await route({
          source: "plugin",
          onDelivery: (save) => {
            report = save
          },
          prompt,
          cwd,
          sessionId: String(event?.sessionID ?? ""),
          format: "json",
          host: "opencode",
        })
      } catch {
        return
      }
      const native = []
      const existing = []
      let listFailed = false
      if (!result?.injection) return report?.("none", 0)
      try {
        await deliver()
      } catch {
        report?.("failed", 0, native, existing, listFailed)
      }

      async function deliver() {
        // Medium confidence is a hint only: prepend the hint text and never
        // attach hint-only skills to event.prompt.skills.
        if (result.confidence === "medium") {
          const current = event?.prompt?.text ?? ""
          event.prompt.text = current ? `${result.injection}\n\n${current}` : result.injection
          report?.("hint", result.injection.length)
          return
        }

        const chosen = Array.isArray(result.skills) ? result.skills : result.skill ? [result.skill] : []
        if (!chosen.length) return report?.("failed", 0)

        const known = await knownSkillIds(ctx, () => {
          listFailed = true
          onError()
        })
        const unknown = []
        for (const skill of chosen) {
          const id = String(skill?.id ?? "")
          if (known.has(id)) {
            event.prompt.skills ??= []
            if (!event.prompt.skills.some((s) => String(s?.id ?? "") === id)) {
              event.prompt.skills.push({ id })
              native.push(id)
            } else existing.push(id)
          } else {
            unknown.push(skill)
          }
        }
        if (!unknown.length) return report?.("native", 0, native, existing)
        const cfg = loadConfig()
        const injection = buildInjection(unknown, {
          maxChars: cfg.maxInjectChars,
          confidence: "high",
          summary: result.layer === "exact" ? null : cfg.injection?.summary,
          layer: result.layer,
        })
        if (injection) {
          const current = event?.prompt?.text ?? ""
          event.prompt.text = current ? `${injection}\n\n${current}` : injection
        }
        report?.(native.length || existing.length ? "mixed" : "text", injection.length, native, existing, listFailed)
      }
    })
  },
}

export default SkillsAutoPlugin
export { SkillsAutoPlugin }
