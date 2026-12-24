// OpenCode V2 plugin adapter for skills-auto.
//
// This file is a thin transport: it asks the shared core which skill matches
// the prompt, then attaches that skill to the prompt (or falls back to
// injecting the skill text when OpenCode does not know the skill).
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

async function knownSkillIds(ctx) {
  try {
    const listed = await ctx?.skill?.list?.()
    const data = Array.isArray(listed) ? listed : (listed?.data ?? [])
    return new Set(data.map((s) => String(s?.id ?? "")))
  } catch {
    return new Set()
  }
}

const SkillsAutoPlugin = {
  id: "skills-auto",

  async setup(ctx) {
    const { route } = await loadCore()
    const cwd = ctx?.location?.directory || process.cwd()

    await ctx?.session?.hook?.("prompt", async (event) => {
      const prompt = event?.prompt?.text ?? ""
      if (!prompt.trim()) return

      let result
      try {
        result = await route({
          prompt,
          cwd,
          sessionId: String(event?.sessionID ?? ""),
          format: "json",
        })
      } catch {
        return
      }
      if (!result?.skill || !result.injection) return

      const id = result.skill.id
      const known = await knownSkillIds(ctx)
      if (known.has(id)) {
        event.prompt.skills ??= []
        if (!event.prompt.skills.some((s) => String(s?.id ?? "") === id)) {
          event.prompt.skills.push({ id })
        }
        return
      }
      event.prompt.text = `${result.injection}\n\n${prompt}`
    })
  },
}

export default SkillsAutoPlugin
export { SkillsAutoPlugin }
