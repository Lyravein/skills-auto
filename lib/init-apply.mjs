import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"

export function backupFile(filePath, stamp) {
  const backup = `${filePath}.bak.${stamp}`
  fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL)
  fs.chmodSync(backup, 0o600)
  return backup
}

export function writeFileAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode })
    fs.renameSync(tmp, filePath)
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* best effort cleanup */ }
    throw error
  }
}

function rollbackCommands(applied, backups) {
  const commands = []
  for (const item of applied.filter((entry) => entry.type === "symlink")) {
    commands.push(`rm ${JSON.stringify(item.linkPath)}  # remove the symlink created by init`)
  }
  for (const backup of backups) {
    commands.push(backup.kind === "symlink"
      ? `mv ${JSON.stringify(backup.backupPath)} ${JSON.stringify(backup.filePath)}`
      : `cp ${JSON.stringify(backup.backupPath)} ${JSON.stringify(backup.filePath)}`)
  }
  return commands
}

export function applyInitPlan(plan, { confirmOverwrite = false, stamp = String(Date.now()) } = {}) {
  const applied = [], backups = []
  if (!plan?.ok) return { ok: false, applied, failed: plan?.errors?.join("; ") || "Invalid setup plan", backups, rollbackInstructions: [] }
  const unresolved = (plan.symlinks ?? []).filter((item) =>
    item.kind === "conflict-file" || item.kind === "conflict-symlink" && !confirmOverwrite)
  if (unresolved?.length) return { ok: false, applied, failed: `Unresolved conflicts: ${unresolved.map((item) => item.linkPath).join(", ")}`, backups, rollbackInstructions: [] }
  try {
    if (plan.configAction !== "noop") {
      if (plan.configAction === "update") backups.push({ filePath: plan.configPath, backupPath: backupFile(plan.configPath, stamp) })
      writeFileAtomic(plan.configPath, plan.configContent)
      applied.push({ type: "config", path: plan.configPath, action: plan.configAction })
    }
    for (const action of plan.symlinks ?? []) {
      if (action.kind === "noop") continue
      if (action.kind === "conflict-file") throw new Error(`Refusing to replace regular file ${action.linkPath}`)
      if (action.kind === "conflict-symlink") {
        if (!confirmOverwrite) throw new Error(`Confirmation required to replace symlink ${action.linkPath}`)
        const backupPath = `${action.linkPath}.bak.${stamp}`
        fs.renameSync(action.linkPath, backupPath)
        backups.push({ filePath: action.linkPath, backupPath, kind: "symlink" })
      }
      fs.mkdirSync(path.dirname(action.linkPath), { recursive: true })
      fs.symlinkSync(action.targetPath, action.linkPath)
      applied.push({ type: "symlink", linkPath: action.linkPath, targetPath: action.targetPath })
    }
    return { ok: true, applied, failed: null, backups, rollbackInstructions: rollbackCommands(applied, backups) }
  } catch (error) {
    return { ok: false, applied, failed: error.message, backups, rollbackInstructions: rollbackCommands(applied, backups) }
  }
}
