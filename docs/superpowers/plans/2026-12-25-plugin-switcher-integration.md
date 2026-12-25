# Plugin Switcher Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Merge all core `agy-plugin-switcher` (plugin-switch v3) capabilities into `skills-auto` in pure Node.js: read Antigravity plugin enabled state, classify and estimate plugins, include disabled plugin skills in routing when `switcher.enabled` is true, inject `<auto_switch_plugin>` blocks for disabled enable-subagent plugins, track real usage from Stop transcripts with a byte cursor, and emit concise SessionStart alerts with optional idle auto-disable.

**Architecture:** Three new focused modules under `lib/` (`plugins.mjs`, `usage.mjs`, `session-start.mjs`) plus small integrations in `discovery.mjs`, `injection.mjs`, and `bin/skills-route.mjs`. `bin/skills-route.mjs` stays the single public entrypoint and adds `scan` plus additive re-exports. All switcher behavior is opt-in through `switcher.enabled` or Antigravity-specific hooks; OpenCode and Claude Code outputs stay unchanged.

**Tech Stack:** Node.js >= 20 (ESM, zero dependencies, node:test), `node:child_process` `spawnSync` with `shell: false`, `node:crypto` sha256, `node:fs` byte cursors.

**Spec:** docs/superpowers/specs/2026-12-25-plugin-switcher-integration-design.md

## Global Constraints

- Runtime: Node.js >= 20, ESM (`.mjs`), zero npm dependencies, no Python.
- Line budgets: every `lib/*.mjs` module strictly under 300 lines; `lib/setup.mjs` under 250 lines; `lib/plugins.mjs` under 280; `lib/usage.mjs` under 220; `lib/session-start.mjs` under 180.
- SonarQube clean: `crypto.createHash("sha256")` only, no `sha1`; no backtracking regexes (anchored char classes and linear `indexOf` / `slice` / `split` only).
- Never use em dashes (U+2014) in code, comments, docs, skills, or messages.
- All 107 existing tests MUST keep passing with no weakened assertions: `config-state` 8, `discovery` 10, `embedding` 13, `eval` 8, `injection` 7, `lexical` 9, `opencode-adapter` 5, `routing` 18, `setup` 20, `skills-route` 9. Existing test files are modified only additively in `tests/routing.test.mjs` and `tests/eval.test.mjs`.
- Public exports of `bin/skills-route.mjs` are preserved; new re-exports are additive. Existing CLI subcommands `list`, `route`, `reset`, `setup` keep working unchanged; `scan` is additive.
- Every switcher function fails open and never throws to SessionStart, PreInvocation, or Stop.
- Switcher features are inert for OpenCode and Claude Code; only Antigravity hooks emit SessionStart alerts and process Stop events.
- Never read or log non-plugin keys from `~/.gemini/config/config.json`; only the `plugins` map is accessed.
- Never call `agy` through a shell: `spawnSync("agy", ["plugin", "disable", name], { encoding: "utf8", shell: false, timeout: 5000 })` only.

## Review Focus

Five failure modes from the spec that are easy to miss and each has an owning test:

1. Disabled plugins in `~/.gemini/config/config.json` leaking into the skill index when `switcher.enabled` is false (only `plugin.json` was checked before).
   Owning test: `tests/plugin-discovery.test.mjs` "disabled plugin is skipped when switcher.enabled is false" (Task 3).
2. Path traversal in Stop hook `transcriptPath` outside allowed roots, including `..` segments and symlinks that escape, being rejected safely without reading the file.
   Owning tests: `tests/usage.test.mjs` "processStopEvent rejects transcriptPath outside allowed roots" and "processStopEvent rejects symlink escaping allowed roots" (Task 2).
3. Disabled enable-subagent plugins emitting `<auto_switch_plugin>` instead of the full `SKILL.md` body, while disabled direct-read plugins inject the full `SKILL.md` body directly.
   Owning tests: `tests/plugin-injection.test.mjs` "disabled enable-subagent emits auto_switch_plugin not skill body", "disabled enable-subagent medium confidence still emits activation block", "disabled direct-read injects full body at high confidence" (Task 3).
4. Idle auto-disable respecting `idleMinutes` grace period and `keep` list, using `spawnSync` with `shell: false`, and never disabling active or recent plugins or doing anything on Stop.
   Owning tests: `tests/usage.test.mjs` "sweepIdlePlugins respects idleMinutes grace period", "sweepIdlePlugins respects keep and ignore lists", "sweepIdlePlugins disables idle tracked plugins with shell disabled", "processStopEvent never disables plugins"; `tests/session-start.test.mjs` "manual mode never spawns agy" (Tasks 2 and 4).
5. Malformed or corrupt `usage.json` or `~/.gemini/config/config.json` failing open cleanly without crashing SessionStart, PreInvocation, or Stop.
   Owning tests: `tests/plugins.test.mjs` "readEnabledPlugins fails open on missing or corrupt config", `tests/usage.test.mjs` "loadUsage returns defaults for missing or corrupt usage.json", `tests/session-start.test.mjs` "corrupt usage and config fail open", `tests/routing.test.mjs` "routeFromStdin Stop fails open on corrupt usage" (Tasks 1, 2, 4, 5).

## File Structure

Create:

| File | Single responsibility |
| --- | --- |
| `lib/plugins.mjs` | `readEnabledPlugins`, `classifyPluginMode`, `estimatePlugin`, `scanPlugins`, `formatScanReport`, `disablePlugin` (Task 1) |
| `lib/usage.mjs` | `resolveDataDir`, `usageFilePath`, `loadUsage`, `saveUsageAtomic`, `recordOnDemand`, `sweepIdlePlugins`, `processStopEvent` (Task 2) |
| `lib/session-start.mjs` | `buildSessionStartMessage`: sweep, reconcile tracking, grace, alert formatting (Task 4) |
| `tests/plugins.test.mjs` | Pins config switcher defaults and all `lib/plugins.mjs` behavior (Task 1) |
| `tests/usage.test.mjs` | Pins usage I/O, Stop cursor and traversal guard, detection, idle sweep (Task 2) |
| `tests/plugin-discovery.test.mjs` | Pins disabled plugin filtering and plugin metadata (Task 3) |
| `tests/plugin-injection.test.mjs` | Pins `<auto_switch_plugin>` and direct-read tiers (Task 3) |
| `tests/session-start.test.mjs` | Pins alerts, grace, ordering, silent output, fail-open (Task 4) |
| `adapters/antigravity-native/skills/switch-use/SKILL.md` | Clean Antigravity skill for enabling one plugin on demand (Task 6) |
| `adapters/antigravity-native/skills/switch-reset/SKILL.md` | Clean Antigravity skill for resetting tracked on-demand plugins (Task 6) |

Modify:

| File | Change |
| --- | --- |
| `lib/config.mjs` | Add `switcher` defaults and deep-merge `switcher` plus `switcher.overrides` (Task 1) |
| `config.example.json` | Mirror the `switcher` block exactly (Task 1) |
| `lib/discovery.mjs` | Use `scanPlugins`; skip disabled plugins when switcher disabled; include non-ui-only disabled plugins when enabled; attach `skill.plugin`; skip `upstream` and `inactive-skills` (Task 3) |
| `lib/injection.mjs` | Emit `<auto_switch_plugin>` blocks for disabled enable-subagent skills; keep direct-read full/hint behavior (Task 3) |
| `bin/skills-route.mjs` | Re-exports, embedding close-margin LLM tie-breaker, `recordOnDemand`, SessionStart/Stop handling, `scan` CLI (Task 5) |
| `package.json` | Add `"scan": "node bin/skills-route.mjs scan"` only (Task 5) |
| `adapters/antigravity-native/hooks.json` | Register SessionStart, PreInvocation, and Stop all calling `node ./route.mjs` (Task 6) |
| `docs/ARCHITECTURE.md` | Add 3 module rows, switcher flow, `usage.json` location (Task 6) |
| `README.md` | Add Plugin switcher (Antigravity) section, `switcher` config keys, `scan` (Task 6) |
| `tests/routing.test.mjs` | Append tests for embedding LLM tie-breaker, trackedOnDemand, SessionStart/Stop, scan, scripts (Task 5) |
| `tests/eval.test.mjs` | Extend module guard; add line budget, shell/sha1, hooks, switch skills, README guards (Task 6) |

## Tasks

### Task 1: Config Switcher Block and `lib/plugins.mjs`

**Files:**
- Create: `lib/plugins.mjs`, `tests/plugins.test.mjs`
- Modify: `lib/config.mjs`, `config.example.json`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG` and `isObject`-style config merging from `lib/config.mjs`; `node:fs`, `node:os`, `node:path`, `node:child_process` `spawnSync`.
- Produces:
  - `DEFAULT_CONFIG.switcher = { enabled: false, autoDisable: "manual", idleMinutes: 30, thresholdTokens: 800, staleDays: 14, emitCatalog: false, keep: ["skills-auto"], ignore: [], overrides: {}, dataDir: "" }`.
  - `mergeConfig(base, override)` deep-merges `switcher` and `switcher.overrides`; `loadConfig` clones switcher defaults including fresh arrays and `overrides`.
  - `lib/plugins.mjs` exact exports and signatures:
    - `readEnabledPlugins({ home = os.homedir(), configPath = null } = {})` -> `{ [name]: boolean }`.
    - `classifyPluginMode({ pluginDir, manifest = null } = {})` -> `"direct-read" | "enable-subagent" | "ui-only"`.
    - `estimatePlugin({ pluginDir, name = null, manifestPath = null } = {})` -> `{ name, dir, manifestPath, mode, autoMode, modeSource, skillIds, bytes, tokens }`.
    - `scanPlugins({ home = os.homedir(), configPath = null, switcher = DEFAULT_CONFIG.switcher } = {})` -> `{ ok: true, plugins }` with entries adding `{ enabled, ignored }`, sorted by name.
    - `formatScanReport(scan, { thresholdTokens = DEFAULT_CONFIG.switcher.thresholdTokens } = {})` -> Markdown string, no trailing newline.
    - `disablePlugin(name, { spawnImpl = spawnSync } = {})` -> `{ ok, name, status, error }`.

**Steps:**

- [ ] Step 1: Write `tests/plugins.test.mjs` with these tests and assertions:
  - "DEFAULT_CONFIG pins switcher defaults": `assert.deepEqual(DEFAULT_CONFIG.switcher, { enabled: false, autoDisable: "manual", idleMinutes: 30, thresholdTokens: 800, staleDays: 14, emitCatalog: false, keep: ["skills-auto"], ignore: [], overrides: {}, dataDir: "" })`.
  - "mergeConfig deep merges switcher and switcher.overrides": `loadConfig({ switcher: { enabled: true, overrides: { alpha: "direct-read" } } })` has `switcher.enabled === true`, `switcher.autoDisable === "manual"`, `switcher.keep` deepEqual `["skills-auto"]`, and `switcher.overrides` deepEqual `{ alpha: "direct-read" }`; a second override with `overrides: { beta: "ui-only" }` replaces the key set as merged on top of defaults.
  - "config.example.json matches DEFAULT_CONFIG": parse `config.example.json` and deepEqual its `switcher` with `DEFAULT_CONFIG.switcher` (and keep the existing whole-object test in `tests/config-state.test.mjs` passing).
  - "readEnabledPlugins reads the plugins map only": temp home with `.gemini/config/config.json` `{ "theme": "dark", "model": "x", "plugins": { "alpha": { "enabled": false }, "beta": { "enabled": true }, "gamma": true } }`; result deepEqual `{ alpha: false, beta: true, gamma: true }`, no `theme` or `model` key.
  - "readEnabledPlugins fails open on missing or corrupt config": missing file, `{not json`, `{"plugins": []}`, and `{"plugins": "x"}` all return `{}` without throwing.
  - "classifyPluginMode detects direct-read, enable-subagent, and ui-only": skills-only fixture returns `direct-read`; separate fixtures with `agents/task.md`, `mcp_config.json`, `mcp.json`, `rules/AGENTS.md`, `rules/GEMINI.md`, `hooks.json`, and `hooks/hooks.json` return `enable-subagent`; empty directory returns `ui-only`.
  - "classifyPluginMode ignores upstream and inactive-skills": skills only under `skills/upstream/x/SKILL.md` and `skills/inactive-skills/y/SKILL.md` returns `ui-only`.
  - "estimatePlugin counts skill tokens and skips upstream and inactive-skills": `skills/a/SKILL.md` 400 bytes, `skills/b/SKILL.md` 800 bytes, `rules/AGENTS.md` 200 bytes -> `bytes === 1400`, `tokens === 350`, `skillIds` deepEqual `["a", "b"]`, `mode === "enable-subagent"`; moving skills under `upstream/` gives `bytes === 0`, `tokens === 0`, `skillIds` `[]`.
  - "scanPlugins merges enabled state and overrides sorted by name": fixture with `beta` and `alpha`; config.json disables `alpha`; `switcher: { overrides: { beta: "ui-only" }, ignore: ["alpha"] }` -> names deepEqual `["alpha", "beta"]`, `alpha.enabled === false`, `alpha.ignored === true`, `beta.mode === "ui-only"`, `beta.modeSource === "override"`, `beta.autoMode === "direct-read"`; an unknown override value leaves `modeSource === "auto"`.
  - "formatScanReport renders markdown table with totals": assert first line equals `| Plugin | Enabled | Mode | Tokens | Skills |`, second equals `| --- | --- | --- | --- | --- |`, contains `| alpha | no | enable-subagent | 1200 | alpha-skill |`, contains `| Total | 2 plugins | | 1500 | |`, and ends with `Heavy plugins over 800 tokens: alpha` when over threshold; omitted when none are heavy; ignored mode cell contains `direct-read (ignored)`.
  - "disablePlugin uses argument array with shell disabled": fake `spawnImpl` returns `{ status: 0 }`; assert captured call is `("agy", ["plugin", "disable", "alpha"], { encoding: "utf8", shell: false, timeout: 5000 })` and result deepEqual `{ ok: true, name: "alpha", status: 0, error: null }`.
  - "disablePlugin rejects unsafe names and nonzero exit": `disablePlugin("x; rm -rf ~")`, `disablePlugin("")`, `disablePlugin("..")` return `ok: false` with `error: "invalid-name"` and fake spawn count 0; `disablePlugin("alpha", { spawnImpl: () => ({ status: 1 }) })` returns `ok: false`, `status: 1`; a throwing spawn returns `ok: false` with `status: null`.
- [ ] Step 2: Run `node --test tests/plugins.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND` for `../lib/plugins.mjs`, and the switcher defaults test fails because `DEFAULT_CONFIG.switcher` is undefined.
- [ ] Step 3: Implement:
  - `lib/config.mjs`: add the `switcher` block to `DEFAULT_CONFIG`; extend `mergeConfig` to merge `switcher` and `switcher.overrides`; clone switcher containers in `loadConfig` defaults. Update `config.example.json` with the identical `switcher` block.
  - `lib/plugins.mjs`: constants `SKIP_DIRS = new Set(["upstream", "inactive-skills"])`, `MAX_DEPTH = 6`, `SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/`, `BYTES_PER_TOKEN = 4`, `DISABLE_TIMEOUT_MS = 5000`; read `~/.gemini/config/config.json` `plugins` map only, treating a plugin as disabled when its value is `false` or an object with `enabled === false` or `disabled === true` (any other shape counts as enabled); manifest resolution prefers `.antigravity-plugin/plugin.json`, falls back to `plugin.json`; enabled precedence config map, then `manifest.disabled === true`, then enabled; capability checks in spec 4.2; skills walk bounded depth 6 skipping hidden, `node_modules`, `upstream`, `inactive-skills`; tokens `Math.ceil(bytes / 4)` including existing rule files; `scanPlugins` applies overrides, ignore, sorts by name; `formatScanReport` exact table; `disablePlugin` validates and spawns with `shell: false`; every export fail-open.
  - Keep `lib/plugins.mjs` strictly under 280 lines.
- [ ] Step 4: Run `node --test tests/plugins.test.mjs`, then `npm test`. Expected: new tests pass and all 107 existing tests still pass. Count `lib/plugins.mjs` lines and assert `< 280`.
- [ ] Step 5: Commit: `git add lib/config.mjs lib/plugins.mjs config.example.json tests/plugins.test.mjs && git commit -m "feat(switcher): add switcher config and plugin scanner"`

### Task 2: `lib/usage.mjs` Atomic Usage, Stop Tracker, and Idle Sweep

**Files:**
- Create: `lib/usage.mjs`, `tests/usage.test.mjs`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG` from `lib/config.mjs`; `sessionKey` from `lib/state.mjs`; `scanPlugins` and `disablePlugin` from `lib/plugins.mjs`; `node:crypto` sha256; `node:fs`, `node:path`, `node:os`, `node:child_process` `spawnSync`.
- Produces exact exports:
  - `resolveDataDir({ config = DEFAULT_CONFIG, env = process.env, home = null } = {})` -> absolute path (`config.switcher.dataDir` with `~` expansion, then `env.SKILLS_AUTO_DATA_DIR`, then `path.join(env.HOME || home || os.homedir(), ".cache", "skills-auto")`).
  - `usageFilePath(dir)` -> `path.join(dir, "usage.json")`.
  - `loadUsage(dataDir)` -> normalized `{ version: 1, cursors: {}, plugins: {}, trackedOnDemand: {} }`, fail-open.
  - `saveUsageAtomic(dataDir, usage)` -> boolean, temp file plus rename.
  - `recordOnDemand(dataDir, pluginName, { now = Date.now() } = {})` -> boolean.
  - `sweepIdlePlugins({ dataDir, config = DEFAULT_CONFIG, now = Date.now(), spawnImpl = spawnSync, home = os.homedir(), configPath = null } = {})` -> `{ disabled, pending, kept, cleaned, errors }`.
  - `processStopEvent({ input = {}, dataDir, config = DEFAULT_CONFIG, home = os.homedir(), now = Date.now(), allowedRoots = null } = {})` -> `{ ok: true, skipped, recorded, offset }`.

**Steps:**

- [ ] Step 1: Write `tests/usage.test.mjs` with these tests and assertions:
  - "resolveDataDir precedence expands home": config dataDir `"~/data"` with `env: { HOME: "/home/t" }` returns `"/home/t/data"`; empty config dataDir with `SKILLS_AUTO_DATA_DIR: "/tmp/d"` returns `"/tmp/d"`; both empty returns `"/home/t/.cache/skills-auto"`.
  - "loadUsage returns defaults for missing or corrupt usage.json": missing dir, `{not json`, `[]`, and `{"plugins": []}` all return `{ version: 1, cursors: {}, plugins: {}, trackedOnDemand: {} }` with no throw.
  - "saveUsageAtomic writes atomically with no temp leftovers": round trip a usage object; directory files deepEqual `["usage.json"]` (no `.tmp`).
  - "recordOnDemand sets firstSeen once and updates lastUsed": call with `now: 100`, then `now: 200` for `"alpha"`; `trackedOnDemand.alpha` deepEqual `{ firstSeen: 100, lastUsed: 200 }`; `plugins.alpha` deepEqual `{ firstSeen: 100, lastUsed: 200, uses: 2 }`; empty or unsafe name returns `false` and writes nothing.
  - "processStopEvent rejects transcriptPath outside allowed roots": allowed root `<home>/.gemini`; `transcriptPath` values `"../../etc/passwd"`, `"/etc/passwd"`, `"~/.gemini/../.ssh/id_rsa"`, and a NUL-containing string all return `{ ok: true, skipped: "transcript-outside-allowed-roots", recorded: [], offset: null }`; `usage.json` does not exist afterward. Review Focus 2.
  - "processStopEvent rejects symlink escaping allowed roots": create `<home>/.gemini/link.jsonl` symlink to `/etc/hosts` (or a temp file outside roots); assert `skipped === "transcript-outside-allowed-roots"` and no usage write. Review Focus 2.
  - "processStopEvent advances byte cursor incrementally": transcript in `<home>/.gemini/antigravity/conversations/chat.jsonl` with one line `{"type":"tool_call","name":"read_file","input":{"path":"/plugins/alpha/SKILL.md"}}\n`; first call returns `recorded` deepEqual `["alpha"]` and `offset` equal to the exact byte length; a second call at a later `now` with no new bytes returns the same offset and does not change `lastUsed`; appending a second line processes only the new line and `uses` becomes 2.
  - "processStopEvent handles truncated transcripts": after recording, truncate the file to a shorter line; the next call resets offset to 0 and reprocesses the new content without throwing.
  - "processStopEvent detects plugin tool calls": transcript with four lines: `call_mcp_tool` `{"server":"alpha"}`, `tool_name: "mcp_beta_search"` for known `beta`, `invoke_subagent` `{"plugin":"alpha"}`, and `read_file` path `/plugins/gamma/SKILL.md`; assert `recorded` deepEqual `["alpha", "beta", "gamma"]` (sorted) and each has `lastUsed === now`.
  - "processStopEvent skips partial trailing line": append a JSON line without `\n`; offset stays at previous value and nothing is recorded; append `\n`; next call processes it.
  - "processStopEvent fails open on malformed lines and corrupt usage": transcript line `{not json` plus a valid line; corrupt `usage.json`; returns `ok: true` without throwing, records the valid line; missing transcript path returns `skipped: "no-transcript"`. Review Focus 5.
  - "processStopEvent never disables plugins": use a tracked plugin `alpha` and a fake spawn injected through options or monkey patched `disablePlugin` path; assert no call to `spawnSync` occurs during Stop (no disable behavior exists in `processStopEvent`). Review Focus 4.
  - "sweepIdlePlugins respects autoDisable manual mode": `autoDisable: "manual"` returns all empty arrays, zero spawn calls, and does not modify usage.
  - "sweepIdlePlugins disables idle tracked plugins with shell disabled": usage with tracked `alpha` (`lastUsed: now - 31 * 60000`) and scan says enabled; fake spawn returns `{ status: 0 }`; result `disabled` deepEqual `["alpha"]`; captured args deepEqual `("agy", ["plugin", "disable", "alpha"], { encoding: "utf8", shell: false, timeout: 5000 })`; `trackedOnDemand.alpha` is removed and `plugins.alpha.disabledAt === now`. Review Focus 4.
  - "sweepIdlePlugins respects idleMinutes grace period": tracked `alpha` last used 29 minutes ago -> `pending` deepEqual `["alpha"]`, spawn count 0, tracking intact. Review Focus 4.
  - "sweepIdlePlugins respects keep and ignore lists": tracked `skills-auto` in `keep` and `ignored-one` in `ignore` are in `kept`, spawn count 0, tracking intact. Review Focus 4.
  - "sweepIdlePlugins clears already disabled plugins without spawn": tracked plugin whose scan entry has `enabled: false` moves to `cleaned`, tracking removed, spawn count 0.
  - "sweepIdlePlugins keeps plugin tracked when disable fails": fake spawn returns `{ status: 1 }` -> `errors` has `{ name: "alpha", error: ... }`, `trackedOnDemand.alpha` remains, `disabled` is `[]`.
- [ ] Step 2: Run `node --test tests/usage.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND` for `../lib/usage.mjs`.
- [ ] Step 3: Implement `lib/usage.mjs` per spec 4.3:
  - Usage shape and fail-open normalization; atomic write with temp cleanup.
  - `recordOnDemand` timestamps.
  - Allowed-roots guard order: missing path, NUL or `..` segment reject, resolve plus realpath when exists, prefix check with `root + path.sep`.
  - Cursor key `sha256(sessionKey({ sessionId, cwd })).slice(0, 16)`; incremental read only up to last newline; truncation resets to 0.
  - Tool record stack walk for `tool_calls`, `type` values, `tool_name`; detection for read tools, `mcp_<name>_*`, `call_mcp_tool`, subagent tools; keep `trackedOnDemand` entries and update `lastUsed`; update `plugins` firstSeen/lastUsed/uses.
  - `sweepIdlePlugins` idle policy with `keep`, `ignore`, already disabled cleanup, `idleMinutes` grace, single `saveUsageAtomic` when mutated, `disablePlugin` with `shell: false`.
  - Keep `lib/usage.mjs` strictly under 220 lines.
- [ ] Step 4: Run `node --test tests/usage.test.mjs`, then `npm test`. Expected: new tests pass and all 107 existing tests still pass. Count `lib/usage.mjs` lines and assert `< 220`.
- [ ] Step 5: Commit: `git add lib/usage.mjs tests/usage.test.mjs && git commit -m "feat(switcher): add usage tracker and idle auto-disable"`

### Task 3: Discovery and Injection Integration

**Files:**
- Create: `tests/plugin-discovery.test.mjs`, `tests/plugin-injection.test.mjs`
- Modify: `lib/discovery.mjs`, `lib/injection.mjs`

**Interfaces:**
- Consumes: `scanPlugins` from `lib/plugins.mjs`; existing `collectFromRoot`, `parseSkillFile`, `discoverSkills` in `lib/discovery.mjs`; `escapeXmlAttr`, `buildInjection`, `formatOutput` in `lib/injection.mjs`.
- Produces:
  - `discoverSkills` behavior per spec 4.5: skip disabled plugins when `switcher.enabled !== true`; include non-ui-only disabled plugins when `switcher.enabled === true`; attach `skill.plugin = { name, enabled, mode }`; skip `upstream/` and `inactive-skills/`; keep existing return fields and signature.
  - `buildInjection` behavior per spec 4.6: disabled enable-subagent emits `<auto_switch_plugin plugin="..." skill="..." id="..." path="..." mode="enable-subagent" confidence="...">` with exact 4 line body and closing tag, never the skill body; disabled direct-read uses existing full/hint paths; enabled and non-plugin skills unchanged; whole-block skip on tight `maxChars`.

**Steps:**

- [ ] Step 1: Write `tests/plugin-discovery.test.mjs` with these tests and assertions:
  - "disabled plugin is skipped when switcher.enabled is false": temp home, `~/.gemini/config/config.json` `{"plugins":{"alpha":{"enabled":false},"beta":{"enabled":true}}}`, `alpha/skills/alpha-skill/SKILL.md` with no `plugin.json`, `beta/skills/beta-skill/SKILL.md`; `discoverSkills({ cwd, home, config: { ...DEFAULT_CONFIG, switcher: { ...DEFAULT_CONFIG.switcher, enabled: false } } })` ids include `beta-skill` and exclude `alpha-skill`. Review Focus 1.
  - "disabled direct-read and enable-subagent plugins are included with metadata": same fixture with `switcher.enabled: true`; ids include both; `alpha-skill.plugin` deepEqual `{ name: "alpha", enabled: false, mode: "direct-read" }`; add a disabled plugin `gamma` with `skills/gamma-skill/SKILL.md` and `mcp.json`; `gamma-skill.plugin` deepEqual `{ name: "gamma", enabled: false, mode: "enable-subagent" }`.
  - "disabled ui-only plugin stays excluded when switcher is enabled": disabled plugin with no skills and no capability files is excluded; enabled ui-only plugin also produces no skills.
  - "upstream and inactive-skills plugin folders are not indexed": plugin `alpha/skills/upstream/x/SKILL.md`, `alpha/skills/inactive-skills/y/SKILL.md`, and `alpha/skills/alpha-skill/SKILL.md`; ids deepEqual include `alpha-skill` and not `x` or `y`.
  - "plugin.json disabled true is skipped when switcher is disabled": no config.json; `plugin.json {"disabled":true}` plugin excluded; default config.
  - "disabled plugin from plugin.json only is included when switcher is enabled": same fixture with switcher enabled includes the skill with `plugin.enabled === false`.
  - "enabled plugin skills carry enabled true metadata": enabled plugin skill has `plugin` deepEqual `{ name: "beta", enabled: true, mode: "direct-read" }`.
- [ ] Step 2: Write `tests/plugin-injection.test.mjs` with these tests and assertions:
  - "disabled enable-subagent emits auto_switch_plugin not skill body": skill fixture `{ name: "alpha-skill", id: "alpha-skill", filePath: "/x/SKILL.md", body: "BODY_MARKER_UNIQUE", plugin: { name: "alpha", enabled: false, mode: "enable-subagent" } }`; high confidence output includes `<auto_switch_plugin plugin="alpha"`, `id="alpha-skill"`, `mode="enable-subagent"`, `confidence="high"`, `agy plugin enable alpha (BypassSandbox)`, `fresh "self" subagent`, `</auto_switch_plugin>`, and does not include `BODY_MARKER_UNIQUE`. Review Focus 3.
  - "disabled enable-subagent medium confidence still emits activation block": medium confidence output includes `<auto_switch_plugin` and not `<suggested_skill` and not `BODY_MARKER_UNIQUE`. Review Focus 3.
  - "disabled direct-read injects full body at high confidence": plugin `{ name: "beta", enabled: false, mode: "direct-read" }`; high confidence contains `<auto_selected_skill`, `BODY_MARKER_UNIQUE`, and not `<auto_switch_plugin`. Review Focus 3.
  - "disabled direct-read emits two-line hint at medium confidence": medium output contains `<suggested_skill` and the existing hint tail and not `BODY_MARKER_UNIQUE`.
  - "enabled enable-subagent injects full body": `enabled: true` mode `enable-subagent` contains `<auto_selected_skill` and `BODY_MARKER_UNIQUE` and not `<auto_switch_plugin`.
  - "auto_switch_plugin escapes attribute values": skill name/id/path containing `"` and `<` are escaped with `&quot;` and `&lt;`; plugin name `evil"name` (fails safe name check) causes injection to be `""` and no partial tag is emitted.
  - "auto_switch_plugin is skipped whole when maxChars is too small": tiny `maxChars: 40` returns `""`; no `<auto_switch_plugin` without closing tag.
- [ ] Step 3: Run `node --test tests/plugin-discovery.test.mjs tests/plugin-injection.test.mjs`. Expected: both fail because disabled plugin filtering and the new block do not exist yet.
- [ ] Step 4: Implement:
  - `lib/discovery.mjs`: import `scanPlugins`; delete `pluginSkillRoots`; build plugin roots from `scanPlugins({ home, switcher: config.switcher ?? DEFAULT_CONFIG.switcher })`; skip `ui-only`; skip the self-plugin `plugin.name === "skills-auto"` so its own switch-use and switch-reset skills never hijack unrelated user prompts (Antigravity loads them natively as slash commands); skip `!enabled` when `switcher.enabled !== true`; add `skipNames` support to `collectFromRoot` with a `new Set(["upstream", "inactive-skills"])` for plugin roots; filter items by `plugin.skillIds`; attach `plugin: { name, enabled, mode }`; keep non-plugin skills without the property; keep file under 300 lines.
  - `lib/injection.mjs`: add `AUTO_SWITCH_CLOSE`, activation block builder, safe name check `/^[A-Za-z0-9._-]{1,100}$/`; route disabled enable-subagent skills to the block in both full and hint builders; leave direct-read and enabled paths unchanged; count block length against `maxChars` and skip whole if it does not fit; keep file under 300 lines.
- [ ] Step 5: Run `node --test tests/plugin-discovery.test.mjs tests/plugin-injection.test.mjs tests/discovery.test.mjs tests/injection.test.mjs`, then `npm test`. Expected: all pass, including the existing 10 discovery tests and 7 injection tests. Count `lib/discovery.mjs` and `lib/injection.mjs` lines: both `< 300`.
- [ ] Step 6: Commit: `git add lib/discovery.mjs lib/injection.mjs tests/plugin-discovery.test.mjs tests/plugin-injection.test.mjs && git commit -m "feat(switcher): integrate plugin state into discovery and injection"`

### Task 4: `lib/session-start.mjs` Alerts

**Files:**
- Create: `lib/session-start.mjs`, `tests/session-start.test.mjs`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG` from `lib/config.mjs`; `loadUsage`, `resolveDataDir`, `saveUsageAtomic`, `sweepIdlePlugins` from `lib/usage.mjs`; `scanPlugins` from `lib/plugins.mjs`; `DAY_MS = 86400000`.
- Produces: `buildSessionStartMessage({ home = os.homedir(), config = DEFAULT_CONFIG, cwd = process.cwd(), dataDir = null, now = Date.now(), spawnImpl = spawnSync, configPath = null } = {})` -> string (`""` when clean or disabled), exact wrapper and lines from spec 4.4.

**Steps:**

- [ ] Step 1: Write `tests/session-start.test.mjs` with these tests and assertions:
  - "disabled switcher returns empty message": `switcher.enabled: false` returns `""` even with a forgotten plugin fixture; no spawn.
  - "clean state returns empty message": enabled switcher, enabled plugin with tokens below threshold and no stale usage, or no plugins -> `""`.
  - "forgotten on-demand plugin alerts with switch-reset hint": tracked enabled `alpha` with last used 40 minutes ago, `autoDisable: "manual"`, `idleMinutes: 30`; message includes `- [forgotten-on-demand] alpha enabled since ` and `/switch-reset`, wrapped exactly as `<skills_auto_switcher>\n...\n</skills_auto_switcher>`. Review Focus 4.
  - "missing firstSeen records grace without alerting": tracked entry with no timestamps returns `""` and persists `firstSeen === now` and `lastUsed === now` in `usage.json`.
  - "heavy active plugin over thresholdTokens alerts": enabled plugin with estimated 900 tokens, `thresholdTokens: 800`; message includes `- [heavy-active] alpha uses ~900 tokens (> 800); consider: agy plugin disable alpha`.
  - "plugin at exactly thresholdTokens is not heavy": 800 tokens returns `""`.
  - "stale active plugin over staleDays alerts": enabled plugin with `usage.plugins.alpha.lastUsed = now - 15 * DAY_MS`, `staleDays: 14`; message includes `- [stale-active] alpha unused for 15 days; consider disabling`; 13 days returns `""`; no `lastUsed` returns `""`.
  - "mode drift between override and auto mode alerts": scan entry `autoMode: "enable-subagent"` with override `"direct-read"` -> line `- [mode-drift] alpha auto=enable-subagent override=direct-read`.
  - "override for unknown plugin alerts drift": overrides `{ ghost: "direct-read" }` with no scan entry -> `- [mode-drift] ghost override=direct-read plugin=missing`.
  - "idle auto-disable reports disabled plugin": `autoDisable: "idle"`, tracked `alpha` idle 31 minutes, fake spawn status 0 -> message includes `- [auto-disabled] alpha (idle >= 30m)`, spawn called once; spawn failure -> `- [idle-disable-failed] alpha`.
  - "manual mode never spawns agy": `autoDisable: "manual"` with idle tracked plugin; fake spawn count 0. Review Focus 4.
  - "catalog lines only appear when emitCatalog is true": disabled non-ui-only plugin `alpha`; `emitCatalog: false` gives `""`; `emitCatalog: true` gives `- [disabled-plugin] alpha mode=direct-read tokens=<n> skill=<first-id>`; ignored and ui-only plugins never appear.
  - "corrupt usage and config fail open": corrupt `usage.json` and corrupt `~/.gemini/config/config.json` return a string or `""` with no throw. Review Focus 5.
  - "alerts render in deterministic order inside wrapper": fixture producing auto-disabled, forgotten, heavy, stale, drift, and catalog lines; assert line order matches spec 4.4 group order and each group is sorted by plugin name.
- [ ] Step 2: Run `node --test tests/session-start.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND` for `../lib/session-start.mjs`.
- [ ] Step 3: Implement `lib/session-start.mjs` per spec 4.4:
  - try/catch whole body returning `""`.
  - Return early when switcher disabled.
  - Sweep when `autoDisable === "idle"`; reconcile tracked entries (drop missing or disabled; keep enabled); apply missing timestamp grace; build alert groups in exact order with exact strings; include catalog only when `emitCatalog`; save usage when mutated; return `""` when no lines, else wrapped block; keep file under 180 lines.
- [ ] Step 4: Run `node --test tests/session-start.test.mjs`, then `npm test`. Expected: all pass, 107 existing tests included. Count `lib/session-start.mjs` lines: `< 180`.
- [ ] Step 5: Commit: `git add lib/session-start.mjs tests/session-start.test.mjs && git commit -m "feat(switcher): add session start alerts"`

### Task 5: Orchestrator, CLI `scan`, Stop/SessionStart Hooks, Embedding LLM Tie-Breaker

**Files:**
- Modify: `bin/skills-route.mjs`, `package.json`, `tests/routing.test.mjs`

**Interfaces:**
- Consumes: all exports from Tasks 1 to 4; `llmRoute` from `lib/llm.mjs`; `formatOutput` from `lib/injection.mjs`; `resetSession` from `lib/state.mjs`.
- Produces:
  - Additive re-exports: `readEnabledPlugins`, `classifyPluginMode`, `estimatePlugin`, `scanPlugins`, `formatScanReport`, `disablePlugin`, `resolveDataDir`, `usageFilePath`, `loadUsage`, `saveUsageAtomic`, `recordOnDemand`, `sweepIdlePlugins`, `processStopEvent`, `buildSessionStartMessage`.
  - Embedding tie-breaker for `confidence === "medium"` when `llm.enabled` and at least 2 ranked candidates at or above `mediumThreshold`.
  - `route` calls `recordOnDemand` for disabled enable-subagent picks only when injection is non-empty.
  - `routeFromStdin` handles `SessionStart` (reset plus optional antigravity alert), `Stop` (process and write `{}`), and `PreInvocation` / `UserPromptSubmit` (route).
  - CLI `scan` prints `formatScanReport(scan, { thresholdTokens: config.switcher.thresholdTokens }) + "\n"`; unknown option exits 2 with `skills-route: unknown option "--<key>" for scan`.
  - `package.json` scripts gains `"scan": "node bin/skills-route.mjs scan"`.

**Steps:**

- [ ] Step 1: Append tests to `tests/routing.test.mjs` with these names and assertions:
  - "embedding medium close margin uses LLM tie-breaker": local HTTP server for embeddings returning near-tied vectors for two skills with `highThreshold: 0.9`, `mediumThreshold: 0.5`, `margin: 0.06`, `mediumMargin: 0.03` so confidence is `medium`; local fake chat completions server returns `{"skill":"<runner-up id>"}`; `route` with `llm.enabled: true` injects the runner-up skill id and returns `confidence: "medium"`, `layer: "embedding"`.
  - "embedding medium falls back to top when LLM declines": fake LLM returns `{"skill": null}`; route injects the top embedding skill; with `llm.enabled: false` no LLM request is recorded.
  - "disabled enable-subagent emission records trackedOnDemand": temp home fixture with config.json plugin `alpha` enabled false, `mcp.json`, `skills/alpha-skill/SKILL.md` whose description matches the prompt tokens; config `{ switcher: { enabled: true }, extraSkillDirs: ... }` plus `switcher.dataDir` or `SKILLS_AUTO_DATA_DIR`; route with prompt matching (or exact `/alpha-skill`) returns an injection containing `<auto_switch_plugin`; assert `usage.json` has `trackedOnDemand.alpha` with numeric `firstSeen` and `lastUsed`. A separate disabled `direct-read` route does not add `trackedOnDemand`.
  - "routeFromStdin SessionStart emits switcher alert on antigravity": fixture home with forgotten tracked plugin; capture stdout like the existing SessionStart test; call `routeFromStdin({ format: "antigravity", home })` with `{ hook_event_name: "SessionStart", workspacePaths: [root] }` and env config path; parsed stdout has `injectSteps[0].systemMessage.systemMessage` containing `[forgotten-on-demand]`; session state file removed.
  - "routeFromStdin SessionStart stays silent when clean": clean fixture writes exactly `"{}"`.
  - "routeFromStdin Stop writes empty object and updates cursor": transcript under `<home>/.gemini/antigravity/conversations/c.jsonl` with read_file `/plugins/alpha/SKILL.md`; input `{ hook_event_name: "Stop", transcriptPath, session_id: "s1", workspacePaths: [root] }`; stdout exactly `"{}"`; `usage.json` cursor offset equals byte length and `plugins.alpha.lastUsed` is set.
  - "routeFromStdin Stop rejects transcript traversal": `transcriptPath: "../../etc/passwd"`; stdout `"{}"`; no `usage.json` created or changed.
  - "routeFromStdin Stop fails open on corrupt usage": write `usage.json` with `{not json`; Stop writes `"{}"` and does not throw. Review Focus 5.
  - "scan CLI prints markdown audit report": run `execFileSync(process.execPath, ["bin/skills-route.mjs", "scan"], { cwd: ROOT, env: { ...process.env, HOME: fixtureHome, SKILLS_AUTO_CONFIG: configPath } })`; stdout includes `| Plugin | Enabled | Mode | Tokens | Skills |` and `| Total |`; unknown flag `--nope` exits 2.
  - "package.json includes scan script": `scripts.scan === "node bin/skills-route.mjs scan"`.
- [ ] Step 2: Run `node --test tests/routing.test.mjs`. Expected: new tests fail; embedding medium tie-breaker, `trackedOnDemand`, Stop handling, and `scan` are missing.
- [ ] Step 3: Implement in `bin/skills-route.mjs`:
  - Import and re-export the new functions without changing existing exports.
  - In the embedding branch, when `confidence === "medium"` and `cfg.llm?.enabled`, filter `ranked` by `mediumThreshold` fallback `DEFAULT_CONFIG.embedding.mediumThreshold`, slice 3, require at least 2, call `llmRoute`, and choose the returned candidate when not already injected; otherwise keep existing pick logic.
  - In `emit`, after non-empty injection, call `recordOnDemand(resolveDataDir({ config: cfg }), skill.plugin.name)` for each picked disabled enable-subagent skill; ignore failures.
  - In `routeFromStdin`, load config once; handle `SessionStart` (reset always; antigravity with switcher enabled emits `formatOutput("antigravity", { injection: message })` or `"{}"`, other formats write `""`), `Stop` (call `processStopEvent`, always write `"{}"`, catch to `"{}"`), and route fallback. Never write stdout twice for one event.
  - In `main()`, add the `scan` command with strict option allowlist (`allowed = []`), write report plus newline, set exit code 2 on unknown option.
  - Update `package.json` scripts with `scan` only.
- [ ] Step 4: Run `node --test tests/routing.test.mjs`, then `npm test`. Expected: all pass, including the existing 18 routing tests and all 107 existing tests. Re-check `lib/*.mjs` line counts.
- [ ] Step 5: Commit: `git add bin/skills-route.mjs package.json tests/routing.test.mjs && git commit -m "feat(switcher): wire routing, stop tracking, and scan command"`

### Task 6: Antigravity Hooks, Switch Skills, Docs, and Eval Guards

**Files:**
- Create: `adapters/antigravity-native/skills/switch-use/SKILL.md`, `adapters/antigravity-native/skills/switch-reset/SKILL.md`
- Modify: `adapters/antigravity-native/hooks.json`, `docs/ARCHITECTURE.md`, `README.md`, `tests/eval.test.mjs`

**Interfaces:**
- Consumes: `parseFrontmatter` from `bin/skills-route.mjs` in tests; existing em dash and line budget guards in `tests/eval.test.mjs`.
- Produces:
  - `hooks.json` exact JSON from spec 4.8 with SessionStart, PreInvocation, and Stop each calling `node ./route.mjs` with timeout 10.
  - Two Antigravity skills with frontmatter names `switch-use` and `switch-reset` and bodies documented in spec 4.8.
  - `docs/ARCHITECTURE.md` module table rows for `plugins.mjs`, `usage.mjs`, `session-start.mjs`, switcher flow, usage data location.
  - `README.md` "Plugin switcher (Antigravity)" section with `switcher` keys, `scan`, Stop/SessionStart behavior, and non-Antigravity isolation note.
  - `tests/eval.test.mjs` guards listed below.

**Steps:**

- [ ] Step 1: Update `tests/eval.test.mjs` with these additions:
  - Modify "ARCHITECTURE.md lists every lib module" to include `plugins.mjs`, `usage.mjs`, `session-start.mjs`.
  - "switcher lib modules stay under their line budgets": assert `plugins.mjs` lines `< 280`, `usage.mjs` lines `< 220`, `session-start.mjs` lines `< 180`; existing all-`lib` `< 300` and `setup.mjs` `< 250` tests stay untouched.
  - "switcher modules never use shell true or sha1": walk `lib/` and `bin/` `.mjs` files; assert content does not include `shell: true`, `shell:true`, or `createHash("sha1")`.
  - "antigravity hooks register SessionStart PreInvocation and Stop": parse `adapters/antigravity-native/hooks.json`; assert `skills-auto.enabled === true`; for each of `SessionStart`, `PreInvocation`, `Stop` assert an entry with `type === "command"` and `command === "node ./route.mjs"`.
  - "antigravity switch skills exist with valid frontmatter": read both `SKILL.md` files; `parseFrontmatter(...).data.name` equals `switch-use` and `switch-reset`; `switch-use` body includes `agy plugin enable` and `BypassSandbox`; `switch-reset` body includes `agy plugin disable`, `trackedOnDemand`, and `keep`.
  - "README documents switcher keys and scan": README includes `switcher.enabled`, `autoDisable`, `idleMinutes`, `emitCatalog`, `skills-route scan`, and `npm run scan`.
  - Existing "no em dashes in generated docs and source" test must still pass with `offenders` deepEqual `[]`.
- [ ] Step 2: Run `node --test tests/eval.test.mjs`. Expected: new tests fail on missing module rows, hooks entries, skill files, and README terms.
- [ ] Step 3: Implement:
  - Write `adapters/antigravity-native/hooks.json` exactly as spec 4.8. Do not change `route.mjs`.
  - Write `adapters/antigravity-native/skills/switch-use/SKILL.md` with frontmatter `name: switch-use`, description mentioning `/switch-use` and enabling a disabled Antigravity plugin on demand, and body steps: validate plugin name with `[A-Za-z0-9._-]` length 1 to 100; run `agy plugin enable <plugin>` as one command with `BypassSandbox`; never interpolate user text into a shell string; delegate to a fresh `self` subagent; summarize. No em dashes.
  - Write `adapters/antigravity-native/skills/switch-reset/SKILL.md` with frontmatter `name: switch-reset`, description mentioning `/switch-reset` and resetting on-demand plugins, and body steps: read `trackedOnDemand` names from `~/.cache/skills-auto/usage.json` (or configured data dir); skip `switcher.keep` (default `skills-auto`) and `switcher.ignore`; run one `agy plugin disable <name>` per plugin; never disable untracked plugins; summarize disabled count. No em dashes.
  - Update `docs/ARCHITECTURE.md`: add the 3 module rows with exports, a "Plugin switcher (Antigravity)" flow block matching spec section 5, and `usage.json` location under state locations.
  - Update `README.md`: add "Plugin switcher (Antigravity)" section with the config block, `skills-route scan` / `npm run scan`, Stop and SessionStart descriptions, and the OpenCode/Claude isolation note.
- [ ] Step 4: Run `node --test tests/eval.test.mjs`, then `npm test`. Expected: all tests pass, existing 107 tests plus all new tests, and the em dash guard reports no offenders. Verify all line budgets and run `grep -R "shell: true" lib bin` returns nothing.
- [ ] Step 5: Commit: `git add adapters/antigravity-native/hooks.json adapters/antigravity-native/skills/switch-use/SKILL.md adapters/antigravity-native/skills/switch-reset/SKILL.md docs/ARCHITECTURE.md README.md tests/eval.test.mjs && git commit -m "feat(switcher): add antigravity hooks, switch skills, and docs"`
