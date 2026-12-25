// Session state persistence and pruning for skills-auto.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import crypto from "node:crypto"

const DEFAULT_MAX_AGE_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex")
}

export function sessionKey({ sessionId = "", cwd = process.cwd() } = {}) {
  if (sessionId) return String(sessionId)
  return `cwd:${sha256(path.resolve(cwd)).slice(0, 16)}`
}

export function stateFilePath(stateDir, sessionKeyValue) {
  return path.join(stateDir, `${sha256(sessionKeyValue).slice(0, 16)}.json`)
}

export function promptHash(prompt) {
  return sha256(String(prompt ?? "").trim())
}

export function readState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"))
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.injected &&
      typeof parsed.injected === "object" &&
      !Array.isArray(parsed.injected)
    ) {
      return parsed
    }
  } catch {
    // missing or corrupt state is treated as empty
  }
  return { injected: {} }
}

export function pruneState(dir, { maxAgeDays = DEFAULT_MAX_AGE_DAYS, now = Date.now() } = {}) {
  let removed = 0
  let entries
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return removed
  }
  const cutoff = now - maxAgeDays * DAY_MS
  for (const name of entries) {
    if (!name.endsWith(".json")) continue
    const file = path.join(dir, name)
    try {
      const st = fs.statSync(file)
      if (!st.isFile() || st.mtimeMs >= cutoff) continue
      fs.rmSync(file, { force: true })
      removed++
    } catch {
      // pruning is best effort
    }
  }
  return removed
}

export function writeState(file, state, { stateDir, stateMaxAgeDays = DEFAULT_MAX_AGE_DAYS } = {}) {
  try {
    const dir = stateDir || path.dirname(file)
    fs.mkdirSync(dir, { recursive: true })
    const payload = state && typeof state === "object" ? state : { injected: {} }
    const tmp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload))
    fs.renameSync(tmp, file)
    pruneState(dir, { maxAgeDays: stateMaxAgeDays })
  } catch {
    // state is an optimization; failing to persist must not break the prompt
  }
}

export function resetSession({
  sessionId = "",
  cwd = process.cwd(),
  stateDir,
  home = os.homedir(),
  config = null,
  env = process.env,
} = {}) {
  const dir =
    stateDir ||
    env?.SKILLS_AUTO_STATE_DIR ||
    config?.stateDir ||
    path.join(os.tmpdir(), "skills-auto")
  const key = sessionKey({ sessionId, cwd })
  try {
    fs.rmSync(stateFilePath(dir, key), { force: true })
  } catch {
    // ignore
  }
  return key
}