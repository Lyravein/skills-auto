#!/usr/bin/env node
// Native Antigravity hook entry for skills-auto.
//
// Native Antigravity plugins have no UserPromptSubmit event; PreInvocation runs
// before each model call with `lastUserInput`. The core dedupes per
// conversation, so a skill is injected at most once per session.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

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
const corePath = candidates.find((candidate) => fs.existsSync(candidate))

if (!corePath) {
  process.stdout.write("{}")
} else {
  try {
    const { routeFromStdin } = await import(pathToFileURL(corePath).href)
    await routeFromStdin({ format: "antigravity", host: "antigravity" })
  } catch {
    process.stdout.write("{}")
  }
}
