# Plugin Switcher Integration Design

- Date: 2026-12-25
- Status: Approved for implementation
- Repo: skills-auto
- Plan: docs/superpowers/plans/2026-12-25-plugin-switcher-integration.md
- Baseline: zero-dependency Node.js router with 9 `lib/*.mjs` modules, opt-in Ollama embeddings, and 107 passing tests (config-state 8, discovery 10, embedding 13, eval 8, injection 7, lexical 9, opencode-adapter 5, routing 18, setup 20, skills-route 9). Current line counts: `config.mjs` 81, `discovery.mjs` 293, `embedding.mjs` 297, `injection.mjs` 118, `lexical.mjs` 185, `llm.mjs` 85, `setup.mjs` 235, `state.mjs` 103, `bin/skills-route.mjs` 350.

## 1. Intent and Why

Unify two plugins that solve adjacent halves of the same Antigravity problem:

- `skills-auto` routes prompt text to the right skill using a fast local lexical or embedding scorer plus an optional LLM tie-breaker.
- `agy-plugin-switcher` (plugin-switch v3) manages the Antigravity 20,000-token plugin budget by keeping rarely used plugins disabled and enabling them on demand.

Today the switcher pushes a statically generated disabled-plugin catalog (about 500 tokens) at every SessionStart and relies on the model remembering to invoke `/switch-use` before a disabled plugin can help. That catalog costs permanent context on every session, goes stale when plugins change, and only works if the model notices the right catalog line.

The merged design keeps one zero-dependency Node.js plugin and one routing pipeline. `PreInvocation` matches the prompt against both enabled and disabled plugin skills automatically: enabled skills inject normally, disabled direct-read skills inject `SKILL.md` directly at prompt time (0 permanent token budget), and disabled enable-subagent skills emit a tiny activation block that tells the agent to enable the plugin and delegate to a fresh `self` subagent. The `Stop` hook tracks real tool activity from the transcript into `usage.json` with a byte cursor, and `SessionStart` reports only actionable alerts, or nothing at all. Idle auto-disable is opt-in and runs only from `SessionStart` (never from `Stop`, because usage state is shared across parallel chats).

OpenCode and Claude Code stay untouched. Every switcher behavior is gated by `switcher.enabled` or by Antigravity-specific hooks and paths.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals

- Read true Antigravity plugin enabled state from `~/.gemini/config/config.json` (`plugins` map ONLY) plus `plugin.json` and `.antigravity-plugin/plugin.json`.
- Classify each plugin as `direct-read` (skills only), `enable-subagent` (`agents/`, `mcp_config.json` or `mcp.json`, `rules/AGENTS.md` or `rules/GEMINI.md`, `hooks.json` or `hooks/hooks.json`), or `ui-only`. Skip `upstream/` and `inactive-skills/` everywhere.
- Tag every discovered plugin skill with `plugin: { name, enabled, mode }`.
- When `switcher.enabled` is `false`: strictly skip disabled plugins. This fixes the real bug where Antigravity plugins disabled in `~/.gemini/config/config.json` still polluted the skill index because only `plugin.json` was consulted.
- When `switcher.enabled` is `true`: include disabled plugins whose mode is not `ui-only`. Enabled skills inject normally. Disabled `direct-read` skills inject `SKILL.md` directly (full body for high confidence, 2-line hint for medium). Disabled `enable-subagent` skills never inject their body; they emit a compact `<auto_switch_plugin ...>` activation block and are recorded in `usage.json` `trackedOnDemand`.
- Allow the optional LLM tie-breaker to resolve ambiguous embedding candidates in the close-margin `medium` tier too, for example active skill versus disabled plugin skill.
- `Stop` hook reads `transcriptPath` incrementally through a byte cursor with a strict allowed-roots traversal guard and updates `usage.json` (`plugins.firstSeen`, `plugins.lastUsed`, `plugins.uses`, `trackedOnDemand.lastUsed`, `cursors`).
- Safe auto-disable policy: `switcher.autoDisable` is `"manual"` (default, SessionStart alerts with `/switch-reset` guidance) or `"idle"` (runs `agy plugin disable <name>` via `spawnSync` with `shell: false` only when a `trackedOnDemand` plugin has had no tool calls for at least `switcher.idleMinutes`, default 30, and is not in `keep` or `ignore`).
- `SessionStart` emits concise Markdown alerts only when needed: auto-disabled plugins, failed idle disables, forgotten on-demand plugins, heavy active plugins (`tokens > thresholdTokens`, default 800), stale active plugins (last used at least `staleDays` ago, default 14), and mode override drift. Optional disabled catalog only when `switcher.emitCatalog` is `true`. Returns `""` silently when clean.
- CLI `skills-route scan` (and `npm run scan`) prints a Markdown token and mode audit report.
- Ship `switch-use` and `switch-reset` skills under `adapters/antigravity-native/skills/`. Keep `skills/auto-skill-router` untouched.

### Non-Goals

- Zero npm dependencies and zero Python runtime dependency.
- No breaking changes to `adapters/opencode/skills-auto.js`, Claude Code output formats, existing public exports, or existing CLI subcommands.
- No disable action on `Stop`. Usage state is global across parallel conversations; disabling on a single chat's Stop could break another chat that is actively using the plugin.
- No catalog emission by default. `emitCatalog` exists only as an explicit opt-in.

### Anti-Goals

- Never read, print, log, or return non-plugin keys from `~/.gemini/config/config.json`. Only `parsed.plugins` is accessed.
- Never run `agy plugin enable` or `agy plugin disable` through a shell string or with `shell: true`. Always pass an argument array with `shell: false`.
- Never inject the full `SKILL.md` body for a disabled `enable-subagent` plugin, because its MCP server, hooks, or agents are not active.
- Never read a transcript path outside the allowed roots, including through `..` segments or a symlink that escapes the roots.

## 3. Global Constraints

- Runtime: Node.js >= 20, ESM (`.mjs`), zero npm dependencies.
- Line budgets: every `lib/*.mjs` module strictly under 300 lines; `lib/setup.mjs` under 250 lines; new modules `lib/plugins.mjs` under 280, `lib/usage.mjs` under 220, `lib/session-start.mjs` under 180.
- SonarQube clean: `sha256` only via `crypto.createHash("sha256")`; no `sha1`; no backtracking regexes (allowed: anchored character classes such as `/^[A-Za-z0-9._-]{1,100}$/`, simple single-quantifier literals; scanning uses `indexOf`, `slice`, `split`, and character loops).
- Zero em dashes (U+2014) anywhere in code, comments, docs, skills, or messages.
- All 107 existing tests MUST remain passing without weakening any assertion. Existing `tests/config-state.test.mjs` "config.example.json matches DEFAULT_CONFIG" stays valid because `config.example.json` gains the same `switcher` block as `DEFAULT_CONFIG`.
- Existing public exports of `bin/skills-route.mjs` stay intact. New exports are additive.
- Existing CLI subcommands `list`, `route`, `reset`, `setup` keep working unchanged. `scan` is additive.
- Switcher features are inert unless `switcher.enabled` is `true` (routing/discovery injection) or the caller is the Antigravity hook (SessionStart/Stop). OpenCode and Claude Code outputs are byte-for-byte unchanged.
- All switcher functions fail open: no throwing to `SessionStart`, `PreInvocation`, or `Stop`; corrupt JSON or unreadable files degrade to empty defaults.

## 4. Detailed Design Decisions

### 4.1 Config Schema

`lib/config.mjs` `DEFAULT_CONFIG` gains one top-level block, and `config.example.json` mirrors it exactly:

```json
"switcher": {
  "enabled": false,
  "autoDisable": "manual",
  "idleMinutes": 30,
  "thresholdTokens": 800,
  "staleDays": 14,
  "emitCatalog": false,
  "keep": ["skills-auto"],
  "ignore": [],
  "overrides": {},
  "dataDir": ""
}
```

Rules:

- `mergeConfig(base, override)` deep-merges `switcher` and `switcher.overrides`:
  - `merged.switcher = { ...(base.switcher ?? {}), ...(isObject(override.switcher) ? override.switcher : {}) }`.
  - `merged.switcher.overrides = { ...(base.switcher?.overrides ?? {}), ...(isObject(override.switcher?.overrides) ? override.switcher.overrides : {}) }`.
  - Arrays (`keep`, `ignore`) replace, they do not concatenate.
- `loadConfig` clones the `switcher` defaults, including fresh `keep`, `ignore`, and `overrides` containers, so callers cannot mutate `DEFAULT_CONFIG`.
- `overrides` maps plugin name to a forced mode string (`"direct-read"`, `"enable-subagent"`, `"ui-only"`). Unknown values are ignored during classification and surfaced as mode drift.
- `dataDir` empty resolves as described in 4.3. `keep` and `ignore` entries are exact plugin directory names.

Pinned assertions:

- `assert.deepEqual(DEFAULT_CONFIG.switcher, { enabled: false, autoDisable: "manual", idleMinutes: 30, thresholdTokens: 800, staleDays: 14, emitCatalog: false, keep: ["skills-auto"], ignore: [], overrides: {}, dataDir: "" })`.
- `loadConfig({ switcher: { enabled: true, overrides: { alpha: "direct-read" } } }).switcher` keeps `autoDisable === "manual"`, `idleMinutes === 30`, and `keep` deepEqual `["skills-auto"]`, while `overrides` deepEqual `{ alpha: "direct-read" }`.
- `JSON.parse(fs.readFileSync("config.example.json", "utf8")).switcher` deepEquals `DEFAULT_CONFIG.switcher`.

### 4.2 `lib/plugins.mjs` (< 280 lines)

Constants:

- `CONFIG_REL = ".gemini/config/config.json"`, `PLUGINS_REL = ".gemini/config/plugins"`.
- `SKIP_DIRS = new Set(["upstream", "inactive-skills"])`.
- `MAX_DEPTH = 6`, `MAX_NAME_LENGTH = 100`, `BYTES_PER_TOKEN = 4`, `DISABLE_TIMEOUT_MS = 5000`.
- `SAFE_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/`, used as a whole-string test only.

Exports and exact signatures:

```js
export function readEnabledPlugins({ home = os.homedir(), configPath = null } = {})
// -> { [pluginName: string]: boolean }

export function classifyPluginMode({ pluginDir, manifest = null } = {})
// -> "direct-read" | "enable-subagent" | "ui-only"

export function estimatePlugin({ pluginDir, name = null, manifestPath = null } = {})
// -> { name, dir, manifestPath, mode, autoMode, modeSource, skillIds, bytes, tokens }

export function scanPlugins({ home = os.homedir(), configPath = null, switcher = DEFAULT_CONFIG.switcher } = {})
// -> { ok: true, plugins: PluginEstimate[] } where each entry also has { enabled, ignored }

export function formatScanReport(scan, { thresholdTokens = DEFAULT_CONFIG.switcher.thresholdTokens } = {})
// -> Markdown string without a trailing newline

export function disablePlugin(name, { spawnImpl = spawnSync } = {})
// -> { ok: boolean, name: string, status: number | null, error: string | null }
```

Behavior:

- `readEnabledPlugins`:
  - Config path is `configPath` when given, else `path.join(home, ".gemini", "config", "config.json")`.
  - Parses JSON. If the file is missing, invalid JSON, not a plain object, or `parsed.plugins` is not a plain object, return `{}`. Never throw.
  - For each own key of `parsed.plugins`: `out[name] = !(value === false || (isObject(value) && (value.enabled === false || value.disabled === true)))`. All other shapes count as enabled.
  - No non-plugin key is read, logged, or added to any returned object.
- Manifest resolution for a plugin directory: `.antigravity-plugin/plugin.json` if it is a file, otherwise `plugin.json`; `manifestPath` is the chosen file path or `""`; unparseable manifest returns `null` (treated as enabled).
- Enabled precedence in `scanPlugins`: if the name is an own key of the map from `readEnabledPlugins`, use that boolean; otherwise `manifest?.disabled === true` means `false`; otherwise `true`. Invalid manifest counts as enabled (preserves existing behavior).
- `classifyPluginMode` capability checks, all at plugin root and ignoring hidden entries and `SKIP_DIRS`:
  - `enable-subagent` when any of: `agents/` contains at least one non-hidden entry; `mcp_config.json` or `mcp.json` is a file; `rules/AGENTS.md` or `rules/GEMINI.md` is a file; `hooks.json` is a file or `hooks/hooks.json` is a file.
  - Otherwise `direct-read` when the plugin has at least one skill file.
  - Otherwise `ui-only`.
- Skill collection for a plugin: walk `skills/` from `pluginDir` (depth cap 6), skipping hidden entries, `node_modules`, `upstream`, and `inactive-skills`. A directory containing `SKILL.md` is one skill (`id` = directory name); a depth 0 `.md` file is one skill (`id` = basename without `.md`). `skillIds` is sorted ascending.
- `estimatePlugin` bytes = sum of file sizes of collected skill files plus `rules/AGENTS.md` and `rules/GEMINI.md` when present. `tokens = Math.ceil(bytes / 4)`. `autoMode` is `classifyPluginMode`; `mode` initially equals `autoMode` and `modeSource` is `"auto"`.
- `scanPlugins` enumerates directories directly under `<home>/.gemini/config/plugins` sorted by name, builds an estimate for each, then applies `switcher.overrides`: when the override value is one of the three modes, `mode = override` and `modeSource = "override"`; unknown override values are ignored and `modeSource` stays `"auto"`. `ignored` is true when the name is in `switcher.ignore`. Missing plugins directory returns `{ ok: true, plugins: [] }`. Never throws.
- `formatScanReport`:
  - Header lines exactly: `| Plugin | Enabled | Mode | Tokens | Skills |` then `| --- | --- | --- | --- | --- |`.
  - Row: `| <name> | <yes|no> | <mode>[ (ignored)] | <tokens> | <skillIds.join(", ") or -> |`.
  - Total row: `| Total | <count> plugins | | <totalTokens> | |`.
  - When any plugin has `tokens > thresholdTokens`, append a blank line then `Heavy plugins over <thresholdTokens> tokens: <names joined ", ">` sorted by name.
- `disablePlugin`:
  - Rejects with `{ ok: false, name: String(name), status: null, error: "invalid-name" }` when `name` is not a string, fails `SAFE_NAME_RE`, or is `.` or `..`. `spawnImpl` is not called.
  - Otherwise calls `spawnImpl("agy", ["plugin", "disable", name], { encoding: "utf8", shell: false, timeout: 5000 })`.
  - Status `0` returns `{ ok: true, name, status: 0, error: null }`. A nonzero status or `result.error` returns `{ ok: false, name, status: result.status ?? null, error: String(result.error?.message ?? result.error ?? "exit-" + result.status) }`. Wrapped in try/catch; spawn throws map to `{ ok: false, name, status: null, error: String(err?.message ?? err) }`.
- Every export is wrapped so malformed input or filesystem errors return the empty/error shape instead of throwing.

Pinned assertions:

- `readEnabledPlugins` on `{ "theme": "dark", "plugins": { "alpha": { "enabled": false }, "beta": { "enabled": true }, "gamma": true } }` deepEquals `{ alpha: false, beta: true, gamma: true }`; corrupt file and `plugins: []` both return `{}`.
- `classifyPluginMode` returns `direct-read` for skills only; `enable-subagent` for each of `agents/task.md`, `mcp_config.json`, `mcp.json`, `rules/GEMINI.md`, `hooks/hooks.json`; `ui-only` for a skills folder containing only `upstream/x/SKILL.md` and `inactive-skills/y/SKILL.md`.
- `estimatePlugin` with one 400-byte and one 800-byte `SKILL.md` plus a 200-byte `rules/AGENTS.md` returns `tokens === 350`, `bytes === 1400`, and sorted `skillIds`; the same fixture with those skills under `upstream/` returns `tokens === 0` and `skillIds` `[]`.
- `scanPlugins` returns entries sorted by name, with `modeSource === "override"` for an override, and `enabled: false` for a config.json disabled plugin.
- `formatScanReport` starts with the exact header, contains `| alpha | no | enable-subagent | 1200 | alpha-skill |`, ends with the heavy plugins line when over threshold, and omits that line when all plugins are at or below threshold.
- `disablePlugin("x; rm -rf ~")` returns `ok: false` with `error: "invalid-name"` and the fake spawn is never called. `disablePlugin("alpha", { spawnImpl })` passes `("agy", ["plugin", "disable", "alpha"], { encoding: "utf8", shell: false, timeout: 5000 })`.

### 4.3 `lib/usage.mjs` (< 220 lines)

Constants: `USAGE_FILE = "usage.json"`, `USAGE_VERSION = 1`, `DAY_MS = 86400000`, `DEFAULT_ALLOWED_ROOTS_REL = [".gemini", ".antigravity", ".claude"]`, `TRACKED_TOOL_HINTS = ["mcp_", "call_mcp_tool", "invoke_subagent"]`.

Exports and exact signatures:

```js
export function resolveDataDir({ config = DEFAULT_CONFIG, env = process.env, home = null } = {})
// -> absolute directory path

export function usageFilePath(dir)
// -> path.join(dir, "usage.json")

export function loadUsage(dataDir)
// -> { version: 1, cursors: {}, plugins: {}, trackedOnDemand: {} }

export function saveUsageAtomic(dataDir, usage)
// -> boolean

export function recordOnDemand(dataDir, pluginName, { now = Date.now() } = {})
// -> boolean

export function sweepIdlePlugins({ dataDir, config = DEFAULT_CONFIG, now = Date.now(), spawnImpl = spawnSync, home = os.homedir(), configPath = null } = {})
// -> { disabled: string[], pending: string[], kept: string[], cleaned: string[], errors: { name: string, error: string }[] }

export function processStopEvent({ input = {}, dataDir, config = DEFAULT_CONFIG, home = os.homedir(), now = Date.now(), allowedRoots = null } = {})
// -> { ok: true, skipped: string | null, recorded: string[], offset: number | null }
```

`usage.json` shape:

```json
{
  "version": 1,
  "cursors": {
    "<sha256(sessionKey).slice(0,16)>": {
      "transcriptPath": "/home/u/.gemini/antigravity/conversations/abc.jsonl",
      "offset": 2048,
      "updatedAt": 1766620800000
    }
  },
  "plugins": {
    "alpha": { "firstSeen": 1766620000000, "lastUsed": 1766620800000, "uses": 2 }
  },
  "trackedOnDemand": {
    "alpha": { "firstSeen": 1766620000000, "lastUsed": 1766620800000 }
  }
}
```

Behavior:

- `resolveDataDir`: `config.switcher.dataDir` when a non-empty string (expand leading `~` or `~/` using `env.HOME || os.homedir()`, relative paths resolve against `os.homedir()`), else `env.SKILLS_AUTO_DATA_DIR` when non-empty, else `path.join(env.HOME || home || os.homedir(), ".cache", "skills-auto")`. Returns `path.resolve` result.
- `loadUsage`: reads `usageFilePath(dataDir)`, parses JSON. Any missing, unreadable, corrupt, or wrong-type section returns a fresh normalized object with plain containers and `version: 1`; never throws. Non-object entries inside `plugins`, `cursors`, or `trackedOnDemand` are dropped. Non-finite timestamps are dropped on load.
- `saveUsageAtomic`: creates the directory recursively, writes `JSON.stringify(usage)` to `<usageFile>.<pid>.<4 random bytes hex>.tmp`, renames onto `usage.json`, removes the temp file on failure, returns `false` on any error, `true` on success. Never throws.
- `recordOnDemand(dataDir, pluginName, { now })`: empty or unsafe name (not matching `SAFE_NAME_RE` semantics: non-empty string, 1 to 100 chars of `[A-Za-z0-9._-]`, not `.` or `..`) returns `false` without touching disk. Otherwise loads usage, sets `usage.plugins[name].firstSeen ||= now`, `lastUsed = now`, `uses = (prev.uses ?? 0) + 1`, sets `usage.trackedOnDemand[name] = { firstSeen: prevTracked.firstSeen ?? now, lastUsed: now }`, saves atomically, returns the save result.
- Allowed roots for `processStopEvent`: `allowedRoots` option when provided (array of absolute paths, used by tests); otherwise `[path.join(home, ".gemini"), path.join(home, ".antigravity"), path.join(home, ".claude")]`. Each root resolves through `realpathSync` when it exists, else `path.resolve`.
- Transcript guard, strictly in this order:
  1. Read `input.transcriptPath ?? input.transcript_path`; if not a non-empty string, return `{ ok: true, skipped: "no-transcript", recorded: [], offset: null }`.
  2. Reject with `skipped: "transcript-outside-allowed-roots"` when the raw string contains a NUL byte or any path segment equal to `..` after splitting on `/` and `\\`.
  3. Resolve with `path.resolve`; if the file exists, resolve its real path with `realpathSync`; unreadable or nonexistent path returns `skipped: "unreadable-transcript"` when inside roots, and outside-root candidates return `transcript-outside-allowed-roots`.
  4. Accept only when the real candidate is equal to a real root or starts with `root + path.sep` (linear `startsWith`, no regex).
- Cursor key: `sha256(sessionKey({ sessionId, cwd })).slice(0, 16)` reusing `sessionKey` from `lib/state.mjs`; session id input fields are `session_id`, `sessionID`, `sessionId`, `conversationId`, and cwd is `input.cwd ?? input.workspacePaths?.[0] ?? process.cwd()`.
- Incremental read:
  - Previous cursor is reused only when `cursor.transcriptPath === resolvedPath` and `cursor.offset` is a non-negative integer; otherwise start at `0`.
  - If file size is less than the previous offset, treat the transcript as truncated and restart at `0`.
  - Read bytes from offset to EOF with `fs.openSync`, `Buffer.alloc`, and `fs.readSync`. Decode only up to and including the last `\n` byte. When no newline exists, do not advance the cursor and process nothing.
  - New offset is `startOffset + lastNewlineIndex + 1`. Bytes after the last newline stay unconsumed. Update `cursors[key] = { transcriptPath: resolvedPath, offset, updatedAt: now }`.
- Tool call detection, per complete JSONL line (invalid JSON lines are ignored):
  - Collect tool records from parsed objects with a stack walk:
    - `tool_calls` array items: name `item.function?.name ?? item.name`, args `item.function?.arguments ?? item.arguments ?? item.input ?? {}`.
    - Objects with `type` in `["tool_call", "tool_use", "function_call"]`: name `o.name ?? o.function?.name`, args `o.input ?? o.arguments ?? o.args ?? {}`.
    - Objects with string `tool_name`: name `o.tool_name`, args `o.args ?? o.input ?? o.arguments ?? {}`.
  - For a record: `lowerName = name.toLowerCase()`; `argsText` is the raw string when args is a string, else `JSON.stringify(args ?? {})`; normalize backslashes to `/`.
  - Path segments: loop `indexOf("/plugins/")` over `argsText`; the plugin name runs to the next `/`, `"`, `'`, space, tab, newline, `,`, `}`, `]`, or `:`; empty segments are ignored.
  - Match rules:
    - Read tools: `lowerName` includes `"read"`: every `/plugins/<name>/` segment marks `<name>`.
    - MCP shortcut tools: `lowerName.startsWith("mcp_")`: for every known plugin name (keys of `usage.plugins`, keys of `usage.trackedOnDemand`, and path-derived names) mark it when `lowerName.startsWith("mcp_" + name.toLowerCase() + "_")` or equals `"mcp_" + name.toLowerCase()`.
    - `call_mcp_tool`: `args.server`, `args.plugin`, or `args.name` string equal to a plugin name, plus path segments, marks matching names.
    - Subagent tools: `lowerName` includes `"subagent"`: path segments and `args.plugin` equal to a name mark it.
  - For each detected name: set `usage.plugins[name] = { firstSeen: prev.firstSeen ?? now, lastUsed: now, uses: (prev.uses ?? 0) + 1 }`; when `usage.trackedOnDemand[name]` exists, set its `lastUsed = now` and keep the tracking entry (used plugins stay tracked until disabled because idle auto-disable must still be able to disable them). `recorded` contains sorted unique names.
  - Save atomically when the cursor changed or any name was recorded. Return `{ ok: true, skipped: null, recorded, offset }`. Any internal error returns `{ ok: true, skipped: "error", recorded: [], offset: null }`.
  - `processStopEvent` never calls `disablePlugin`, never spawns a process, and never throws.
- `sweepIdlePlugins`:
  - Returns all empty arrays immediately when `config.switcher?.autoDisable !== "idle"`; performs no read, write, or spawn.
  - Loads usage, runs `scanPlugins({ home, configPath, switcher: config.switcher })`; map entries by name.
  - Iterates `Object.keys(usage.trackedOnDemand).sort()`:
    - In `switcher.keep` or `switcher.ignore`, or not present in scan, or scan `enabled === false`: for keep/ignore add to `kept`; for missing or already disabled, delete the tracking entry and add to `cleaned`; no spawn. (A tracked plugin that is already disabled is done, not an alert target.)
    - Recent check: `lastUsed = max(usage.plugins[name]?.lastUsed, entry.lastUsed, entry.firstSeen)`; non-finite values fall back to `now` (grace). When `now - lastUsed < idleMinutes * 60000`, add to `pending`; no spawn.
    - Otherwise call `disablePlugin(name, { spawnImpl })`. On `ok`: delete `usage.trackedOnDemand[name]`, set `usage.plugins[name] = { ...prev, lastUsed, disabledAt: now }`, push to `disabled`. On failure: keep the tracking entry and push `{ name, error }` to `errors`.
  - Saves usage atomically at most once when mutated. Never throws.

Pinned assertions:

- `resolveDataDir({ config: { switcher: { dataDir: "~/data" } }, env: { HOME: "/home/t" } }) === "/home/t/data"`; with `dataDir: ""` and `env: { HOME: "/home/t", SKILLS_AUTO_DATA_DIR: "/tmp/d" }` returns `"/tmp/d"`; with both empty returns `"/home/t/.cache/skills-auto"`.
- `loadUsage` on a corrupt file returns `{ version: 1, cursors: {}, plugins: {}, trackedOnDemand: {} }`; after `saveUsageAtomic` no `.tmp` sibling remains.
- `recordOnDemand(dir, "alpha", { now: 100 })` twice with `now: 200` yields `trackedOnDemand.alpha` deepEqual `{ firstSeen: 100, lastUsed: 200 }` and `plugins.alpha` deepEqual `{ firstSeen: 100, lastUsed: 200, uses: 2 }`.
- `processStopEvent` with `transcriptPath: "../../etc/passwd"`, `"/etc/passwd"`, or a symlink inside `<home>/.gemini` pointing to `/etc/hosts` returns `skipped: "transcript-outside-allowed-roots"`, `recorded: []`, and leaves `usage.json` untouched.
- Incremental cursor test: transcript line `{"type":"tool_call","name":"read_file","input":{"path":"/plugins/alpha/SKILL.md"}}` yields `recorded: ["alpha"]`, offset equals byte length of the line with newline; a second Stop with no new bytes keeps the same offset and `lastUsed`; appending a second line processes only that line; truncating the file to fewer bytes resets offset to 0 and reprocesses.
- Partial trailing line test: append JSON without `\n`; offset does not move and nothing is recorded. After appending `\n`, the line is processed.
- Detection test: lines with `call_mcp_tool` `{ server: "alpha" }`, tool name `mcp_alpha_search`, `invoke_subagent` `{ plugin: "alpha" }`, and read path for `beta` record `alpha` and `beta`.
- `processStopEvent` never calls a spawn function and returns `ok: true` with `skipped: "error"` or defaults when `usage.json` is corrupt.
- Sweep tests: manual mode returns empty lists and fake spawn count 0. Idle mode with tracked `alpha` last used 31 minutes ago calls `("agy", ["plugin", "disable", "alpha"], { encoding: "utf8", shell: false, timeout: 5000 })`, moves `alpha` from `trackedOnDemand` to `disabled`, and writes `disabledAt`. At 29 minutes `alpha` is in `pending` and spawn count 0. `alpha` in `keep` is in `kept` and spawn count 0. Already disabled `alpha` is in `cleaned` and spawn count 0. Spawn failure leaves tracking intact and adds `{ name: "alpha", error: ... }` to `errors`.

### 4.4 `lib/session-start.mjs` (< 180 lines)

Export:

```js
export function buildSessionStartMessage({
  home = os.homedir(),
  config = DEFAULT_CONFIG,
  cwd = process.cwd(),
  dataDir = null,
  now = Date.now(),
  spawnImpl = spawnSync,
  configPath = null,
} = {})
// -> string, "" when silent
```

Behavior:

- Whole body wrapped in try/catch; any error returns `""`. Never throws.
- If `!config.switcher?.enabled`, return `""` immediately.
- `dir = dataDir || resolveDataDir({ config })`; load usage.
- When `config.switcher.autoDisable === "idle"`, call `sweepIdlePlugins({ dataDir: dir, config, now, spawnImpl, home, configPath })` before scanning; capture `disabled` and `errors`.
- `scan = scanPlugins({ home, configPath, switcher: config.switcher })`; map by name; `ignored` plugins are excluded from alerts and catalog.
- Reconciliation (mutates usage, saved at end): for each name in `trackedOnDemand`: if the plugin is not in the scan or its `enabled === false`, delete `trackedOnDemand[name]` and do not alert. Tracked enabled plugins in `keep` are never alerted or swept.
- Grace: for a tracked plugin missing both `lastUsed` and `firstSeen`, set `plugins[name].firstSeen = now`, `trackedOnDemand[name].firstSeen = now`, and `trackedOnDemand[name].lastUsed = now`; skip alerting this run.
- Alert lines, grouped and each group sorted by plugin name, in this exact order and format:
  1. `- [auto-disabled] <name> (idle >= <idleMinutes>m)` from sweep `disabled`.
  2. `- [idle-disable-failed] <name> (idle disable failed; retry or run /switch-reset)` from sweep `errors`.
  3. `- [forgotten-on-demand] <name> enabled since <ISO>; run /switch-reset or disable it` only when `autoDisable === "manual"`, for tracked plugins that are enabled, not ignored, not in `keep`, and whose `now - max(lastUsed, firstSeen) >= idleMinutes * 60000`. ISO is `new Date(firstSeen).toISOString()`.
  4. `- [heavy-active] <name> uses ~<tokens> tokens (> <thresholdTokens>); consider: agy plugin disable <name>` for enabled non-ignored plugins with `tokens > thresholdTokens`. Exactly equal is not heavy.
  5. `- [stale-active] <name> unused for <days> days; consider disabling` for enabled non-ignored plugins with finite `usage.plugins[name].lastUsed` and `now - lastUsed >= staleDays * DAY_MS`; `days = Math.floor((now - lastUsed) / DAY_MS)`. Never-used plugins are not stale.
  6. `- [mode-drift] <name> auto=<autoMode> override=<override>` for each own key of `switcher.overrides` where the scan entry exists and `autoMode !== override`; `- [mode-drift] <name> override=<override> plugin=missing` when no scan entry exists.
  7. Catalog, only when `switcher.emitCatalog === true`: `- [disabled-plugin] <name> mode=<mode> tokens=<tokens> skill=<first skillId or ->` for disabled, non-ui-only, non-ignored plugins sorted by name.
- If no lines: save usage when mutated, return `""`.
- Otherwise return exactly:

```text
<skills_auto_switcher>
<lines joined by "\n">
</skills_auto_switcher>
```

- Save usage atomically before returning when mutated. Alert content is deterministic for a fixed `now` and fixtures.

Pinned assertions:

- `buildSessionStartMessage` with `switcher.enabled: false` returns `""`; with `switcher.enabled: true` and clean fixtures returns `""`.
- Tracked enabled `alpha` disabled 40 minutes ago with `autoDisable: "manual"` returns a message containing `- [forgotten-on-demand] alpha enabled since ` and `/switch-reset`; `firstSeen`/`lastUsed` are persisted in `usage.json`.
- Tracked entry with no timestamps and `autoDisable: "manual"` returns `""` and persists `firstSeen === now`.
- Enabled plugin with `tokens` 900 returns `[heavy-active]`; with `tokens` 800 returns no heavy line.
- Enabled plugin with `lastUsed` 15 days before `now` and `staleDays: 14` returns `[stale-active]` with `unused for 15 days`; 13 days returns none; no `lastUsed` returns none.
- Override `direct-read` on an `enable-subagent` plugin returns `- [mode-drift] alpha auto=enable-subagent override=direct-read`; override for a name not in the scan returns `- [mode-drift] ghost override=direct-read plugin=missing`.
- `autoDisable: "idle"` with an eligible tracked plugin returns `[auto-disabled] alpha` and calls the fake spawn once; `autoDisable: "manual"` never calls spawn.
- `emitCatalog: false` never emits `[disabled-plugin]`; `emitCatalog: true` emits sorted lines for disabled non-ui-only plugins and excludes ignored and ui-only plugins.
- Corrupt `usage.json` and corrupt `~/.gemini/config/config.json` return a string or `""` without throwing.
- Wrapper is exactly `<skills_auto_switcher>\n...\n</skills_auto_switcher>` and lines follow the group order above.

### 4.5 Discovery Integration (`lib/discovery.mjs`)

- Replace `pluginSkillRoots` with `scanPlugins` from `lib/plugins.mjs`. `discoverSkills` reads `const switcher = config.switcher ?? DEFAULT_CONFIG.switcher` and calls `scanPlugins({ home, switcher })`.
- For each plugin entry in scan order (sorted by name):
  - Skip when `mode === "ui-only"`.
  - Skip the self-plugin `plugin.name === "skills-auto"` when scanning `~/.gemini/config/plugins`: its own switch-use and switch-reset skills never hijack unrelated user prompts because Antigravity loads them natively as slash commands.
  - When `switcher.enabled !== true`, skip when `enabled === false`. This is the fix for the `~/.gemini/config/config.json` disabled-plugin leak: enabled state now comes from the config `plugins` map first, with `plugin.json` as fallback.
  - When `switcher.enabled === true`, include disabled plugins with mode `direct-read` or `enable-subagent`.
  - Root is `path.join(plugin.dir, "skills")`. Reuse the existing bounded collector with `skipNames = new Set(["upstream", "inactive-skills"])`, and index only collected items whose `id` is in `plugin.skillIds` (guarantees scanner and discovery agree on skipped folders).
  - Attach `skill.plugin = { name: plugin.name, enabled: plugin.enabled, mode: plugin.mode }` to every skill discovered from that plugin. Skills from non-plugin roots omit the `plugin` property entirely.
- Existing behaviors preserved: symlink cycles, max depth 6, `disabledSkills`, `autoInvoke`, description requirement, `plugin.json` `disabled: true` fallback, invalid manifest counts as enabled.
- Return shape per skill stays `{ id, name, description, triggers, autoInvoke, filePath, dir, body }` plus optional `plugin`.
- Line budget: `discovery.mjs` is at 293 lines; removing `pluginSkillRoots` and keeping the plugin loop compact must leave it under 300 lines (target 295 or fewer).

Pinned assertions:

- Fixture with `~/.gemini/config/config.json` `{ "plugins": { "alpha": { "enabled": false }, "beta": { "enabled": true } } }`, plugin `alpha/skills/alpha-skill/SKILL.md` with no `plugin.json`: default config (`switcher.enabled: false`) discovers `beta-skill` and not `alpha-skill`. This is the disabled-plugin leak guard.
- Same fixture with `switcher: { enabled: true }` discovers `alpha-skill` and `beta-skill`; `alpha-skill` skill has `plugin` deepEqual `{ name: "alpha", enabled: false, mode: "direct-read" }`; `beta-skill` has `plugin.enabled === true`.
- Disabled `enable-subagent` plugin (has `mcp.json` plus skill) is included with `mode: "enable-subagent"` when switcher is enabled.
- Disabled `ui-only` plugin (no skills, no capabilities) produces no skills even with switcher enabled.
- `alpha/skills/upstream/x/SKILL.md` and `alpha/skills/inactive-skills/y/SKILL.md` are not indexed; `alpha/skills/alpha-skill/SKILL.md` is.
- Existing test "skips disabled plugin skills and includes enabled ones" keeps passing unchanged: with default config and no config.json, `foo` with `plugin.json {"disabled": true}` is skipped, `bar` and invalid-manifest `baz` are included.

### 4.6 Injection Integration (`lib/injection.mjs`)

- Add constants `AUTO_SWITCH_CLOSE = "</auto_switch_plugin>"` and:
  - Open tag: `<auto_switch_plugin plugin="<plugin>" skill="<skill.name>" id="<skill.id>" path="<skill.filePath>" mode="enable-subagent" confidence="<confidence>">`, all attribute values escaped with `escapeXmlAttr`.
  - Body lines exactly:
    - `This skill belongs to the disabled Antigravity plugin "<plugin>". To use it:`
    - `1. Run: agy plugin enable <plugin> (BypassSandbox)`
    - `2. Delegate the task to a fresh "self" subagent; it loads the plugin skill after activation.`
    - `Do not apply the skill body before the plugin is enabled.`
  - Closing tag `AUTO_SWITCH_CLOSE`.
- Classification per skill:
  - Disabled `enable-subagent` (`skill.plugin?.enabled === false && skill.plugin.mode === "enable-subagent"`): build the activation block in every confidence tier (`high` and `medium`). The skill body is never included. If `skill.plugin.name` does not match `/^[A-Za-z0-9._-]{1,100}$/`, skip the skill entirely.
  - Disabled `direct-read`: use the existing full (`<auto_selected_skill>`) and hint (`<suggested_skill>`) paths unchanged. This injects `SKILL.md` directly at prompt time with 0 permanent token budget.
  - Enabled skills and non-plugin skills: unchanged.
- Budgeting: activation blocks count against `maxChars` using the existing remaining-budget pattern. When a block does not fit, skip it whole. Never truncate an activation block and never emit a partial custom tag without `</auto_switch_plugin>`.
- `buildInjection(skills, { maxChars, confidence })` and `formatOutput(format, ...)` signatures are unchanged.

Pinned assertions:

- High confidence with disabled `enable-subagent` `alpha`: output contains `<auto_switch_plugin plugin="alpha"`, `id="alpha-skill"`, `mode="enable-subagent"`, `confidence="high"`, `agy plugin enable alpha (BypassSandbox)`, `fresh "self" subagent`, `</auto_switch_plugin>`, and does not contain the fixture body marker string.
- Medium confidence with the same skill still emits the activation block (not `<suggested_skill>`).
- Disabled `direct-read` at high confidence contains `<auto_selected_skill` and the full body marker; at medium confidence contains `<suggested_skill` and the 2-line hint tail.
- Enabled plugin skill emits normal full body.
- Plugin name with a quote or space in `plugin` is skipped; path and name attributes are escaped with `escapeXmlAttr`.
- `maxChars` smaller than the block returns `""` with no partial `auto_switch_plugin` opening tag.

### 4.7 Orchestrator, CLI, and Hooks (`bin/skills-route.mjs`)

Imports and additive re-exports:

- Re-export from `lib/plugins.mjs`: `readEnabledPlugins`, `classifyPluginMode`, `estimatePlugin`, `scanPlugins`, `formatScanReport`, `disablePlugin`.
- Re-export from `lib/usage.mjs`: `resolveDataDir`, `usageFilePath`, `loadUsage`, `saveUsageAtomic`, `recordOnDemand`, `sweepIdlePlugins`, `processStopEvent`.
- Re-export from `lib/session-start.mjs`: `buildSessionStartMessage`.
- All existing exports stay unchanged.

Embedding close-margin LLM tie-breaker:

- After `scoreEmbedding` returns `ok: true` with `confidence === "medium"` and `cfg.llm?.enabled`:
  - Build `mediumCandidates = ranked.filter((entry) => entry.score >= mediumFloor).slice(0, 3)` where `mediumFloor` is `Number.isFinite(embedding.mediumThreshold) ? embedding.mediumThreshold : DEFAULT_CONFIG.embedding.mediumThreshold`.
  - If `mediumCandidates.length >= 2`, call `llmRoute({ prompt: promptText, candidates: mediumCandidates, llm: cfg.llm })`.
  - When the response is a candidate object whose skill is not in `state.injected`, pick only `[choice.skill]` and emit with layer `"embedding"` and confidence `"medium"`.
  - When the LLM returns `undefined` or `null` or a skill already injected, keep the existing embedding pick logic unchanged.
- Existing lexical LLM tie-breaker behavior is unchanged.

Record on-demand emission:

- In the `emit` helper, after `buildInjection` returns a non-empty injection and before writing state, for each picked skill where `skill.plugin?.enabled === false && skill.plugin.mode === "enable-subagent"`, call `recordOnDemand(resolveDataDir({ config: cfg }), skill.plugin.name)`. Failures are ignored. Enabled skills and `direct-read` skills never call `recordOnDemand`.

`routeFromStdin` event routing:

- Load `config = loadConfig()` once per call. Existing prompt/session/cwd field resolution unchanged.
- `eventName === "SessionStart"`:
  - Always `resetSession(...)` with the resolved session id, cwd, home, and config.
  - If `format === "antigravity"`: when `config.switcher?.enabled`, compute `message = buildSessionStartMessage({ home, config, cwd: inputCwd(input) })`, then output `message ? formatOutput("antigravity", { injection: message }) : "{}"`; otherwise output `"{}"`. Write exactly once.
  - Other formats write `""` (preserves existing Claude test).
- `eventName === "Stop"`:
  - Resolve `dataDir = resolveDataDir({ config })`, call `processStopEvent({ input, dataDir, config, home })`, write `"{}"` exactly once. Any error still writes `"{}"`. Never throws, always exit 0.
- `PreInvocation` and `UserPromptSubmit` (and any other event): existing `route(...)` with prompt from `promptFields`, format, home, debug.

CLI `scan`:

- `command === "scan"`: `config = loadConfig()`, `scan = scanPlugins({ switcher: config.switcher })`, write `formatScanReport(scan, { thresholdTokens: config.switcher.thresholdTokens }) + "\n"` to stdout. Unexpected `--option` prints `skills-route: unknown option "--<key>" for scan` to stderr and sets `process.exitCode = 2`, matching `setup`.
- `package.json` gains `"scan": "node bin/skills-route.mjs scan"` in `scripts`. No other package.json change.

Pinned assertions:

- Embedding `medium` with two candidates above `mediumThreshold` and `llm.enabled: true` calls the fake LLM endpoint, injects the chosen skill with `confidence: "medium"` and `layer: "embedding"`; when the LLM returns `{"skill": null}` the top embedding candidate is used; with `llm.enabled: false` no LLM request is made.
- Routing a prompt that matches a disabled `enable-subagent` plugin skill writes `trackedOnDemand.<plugin>` into `usage.json` under `SKILLS_AUTO_DATA_DIR` (or `switcher.dataDir`); routing a disabled `direct-read` skill does not.
- `routeFromStdin({ format: "antigravity" })` with SessionStart and a forgotten on-demand fixture writes JSON with `injectSteps[0].systemMessage.systemMessage` containing `[forgotten-on-demand]`; clean fixtures write exactly `{}`; `switcher.enabled: false` writes `{}`.
- `routeFromStdin({ format: "antigravity" })` with Stop writes exactly `{}` and updates the transcript cursor in `usage.json`; traversal input writes `{}` and leaves usage unchanged; corrupt usage writes `{}` with exit code 0.
- `node bin/skills-route.mjs scan` with a fixture HOME prints the Markdown table containing `| Plugin | Enabled | Mode | Tokens | Skills |` and `| Total |`; exit code 0.
- `package.json` scripts includes `"scan": "node bin/skills-route.mjs scan"`.

### 4.8 Antigravity Native Adapter

`adapters/antigravity-native/hooks.json` registers all three hooks:

```json
{
  "skills-auto": {
    "enabled": true,
    "SessionStart": [
      { "type": "command", "command": "node ./route.mjs", "timeout": 10 }
    ],
    "PreInvocation": [
      { "type": "command", "command": "node ./route.mjs", "timeout": 10 }
    ],
    "Stop": [
      { "type": "command", "command": "node ./route.mjs", "timeout": 10 }
    ]
  }
}
```

`adapters/antigravity-native/route.mjs` needs no logic change: it already imports `routeFromStdin` and calls it with `format: "antigravity"`, and its catch-all writes `{}`.

New skill files (both zero em dashes, clean frontmatter):

- `adapters/antigravity-native/skills/switch-use/SKILL.md`:
  - Frontmatter `name: switch-use`; description mentions enabling a disabled Antigravity plugin on demand and `/switch-use`.
  - Body instructs: extract the plugin name; validate it against `[A-Za-z0-9._-]` with length 1 to 100; check `agy plugin list` when unsure; run `agy plugin enable <plugin>` as a single command with sandbox bypass (`BypassSandbox`); never interpolate user text into a shell string; delegate the task to a fresh `self` subagent after enabling; summarize which plugin was enabled.
- `adapters/antigravity-native/skills/switch-reset/SKILL.md`:
  - Frontmatter `name: switch-reset`; description mentions turning off on-demand plugins and `/switch-reset`.
  - Body instructs: read `trackedOnDemand` names from `~/.cache/skills-auto/usage.json` (fallback `usage.json` in configured data dir) and `agy plugin list`; skip names in `switcher.keep` (default `skills-auto`) and `switcher.ignore`; disable each remaining tracked plugin with one `agy plugin disable <name>` command per plugin; never disable untracked plugins; summarize disabled count and freed token budget.
- `skills/auto-skill-router/SKILL.md` is not modified.

### 4.9 Docs and Guard Updates

- `docs/ARCHITECTURE.md`: add `lib/plugins.mjs`, `lib/usage.mjs`, `lib/session-start.mjs` rows to the module table with exports; add a "Plugin switcher (Antigravity)" flow section and the `usage.json` location (`switcher.dataDir`, `SKILLS_AUTO_DATA_DIR`, `~/.cache/skills-auto`).
- `README.md`: add a "Plugin switcher (Antigravity)" section documenting the `switcher` config block, `skills-route scan` / `npm run scan`, the Stop and SessionStart behavior, and that OpenCode and Claude Code are unaffected.
- `tests/eval.test.mjs`:
  - Extend "ARCHITECTURE.md lists every lib module" with `plugins.mjs`, `usage.mjs`, `session-start.mjs`.
  - Add "switcher lib modules stay under their line budgets": `plugins.mjs` < 280, `usage.mjs` < 220, `session-start.mjs` < 180, plus the existing all-modules < 300 and `setup.mjs` < 250 checks.
  - Add "switcher modules never use shell true or sha1": scan `lib/` and `bin/` text for `shell: true`, `shell:true`, and `createHash("sha1")`; assert none.
  - Add "antigravity hooks register SessionStart PreInvocation and Stop": parse `adapters/antigravity-native/hooks.json`, assert each key has a command entry `node ./route.mjs`.
  - Add "antigravity switch skills exist with valid frontmatter": read both `SKILL.md` files, assert `parseFrontmatter` `data.name` equals `switch-use` and `switch-reset`, body mentions `agy plugin enable` and `agy plugin disable` respectively.
  - Existing "no em dashes" test covers all new docs, skills, and code automatically.
- Existing 107 tests stay unmodified except additive changes to `tests/routing.test.mjs` and `tests/eval.test.mjs`.

## 5. Switcher Data Flow

```text
SessionStart (Antigravity)
  -> resetSession
  -> if switcher.enabled: buildSessionStartMessage
       -> autoDisable idle: sweepIdlePlugins (spawnSync agy plugin disable, shell:false)
       -> scanPlugins (config.json plugins map + manifests + capabilities + token estimate)
       -> reconcile trackedOnDemand, apply grace, format alert lines
       -> "" when clean, else <skills_auto_switcher> block
  -> formatOutput antigravity injectSteps or {}

PreInvocation / UserPromptSubmit
  -> route (unchanged layers)
  -> discoverSkills: plugin metadata, disabled plugins gated by switcher.enabled
  -> embedding/lexical (+ LLM tie-breaker for lexical and close-margin embedding medium)
  -> buildInjection:
       enabled or disabled direct-read -> full body or 2-line hint
       disabled enable-subagent -> <auto_switch_plugin> block
  -> recordOnDemand for disabled enable-subagent picks
  -> formatOutput

Stop (Antigravity)
  -> processStopEvent: allowed-roots guard, byte cursor, tool call detection
  -> update usage.json (cursors, plugins, trackedOnDemand); never disables anything
  -> stdout {}
```

## 6. Failure Modes and Owning Tests

| Failure mode | Owning test | Task |
| --- | --- | --- |
| Disabled plugin in `~/.gemini/config/config.json` leaking into the skill index when `switcher.enabled` is false | `tests/plugin-discovery.test.mjs` "disabled plugin is skipped when switcher.enabled is false" | 3 |
| Path traversal in Stop `transcriptPath` outside allowed roots, including symlink escape | `tests/usage.test.mjs` "processStopEvent rejects transcriptPath outside allowed roots" and "processStopEvent rejects symlink escaping allowed roots" | 2 |
| Disabled enable-subagent emitting full `SKILL.md` instead of `<auto_switch_plugin>`, or disabled direct-read failing to inject the body | `tests/plugin-injection.test.mjs` "disabled enable-subagent emits auto_switch_plugin not skill body" and "disabled direct-read injects full body at high confidence" | 3 |
| Idle auto-disable ignoring `idleMinutes`, `keep`, or using a shell; disabling active or recent plugins | `tests/usage.test.mjs` "sweepIdlePlugins respects idleMinutes grace period", "sweepIdlePlugins respects keep and ignore lists", "sweepIdlePlugins disables idle tracked plugins with shell disabled", "processStopEvent never disables plugins" | 2 |
| Corrupt `usage.json` or `~/.gemini/config/config.json` crashing SessionStart, PreInvocation, or Stop | `tests/plugins.test.mjs` "readEnabledPlugins fails open on missing or corrupt config", `tests/usage.test.mjs` "loadUsage returns defaults for missing or corrupt usage.json", `tests/session-start.test.mjs` "corrupt usage and config fail open", `tests/routing.test.mjs` "routeFromStdin Stop fails open on corrupt usage" | 1, 2, 4, 5 |

## 7. Compatibility and Budgets

- `lib/discovery.mjs` 293 lines before change, must end below 300 after moving plugin root logic to `scanPlugins`.
- `lib/injection.mjs` 118 lines, must end below 300.
- `lib/plugins.mjs` target under 280; `lib/usage.mjs` under 220; `lib/session-start.mjs` under 180.
- `bin/skills-route.mjs` 350 lines has no 300-line limit; keep changes additive and readable.
- `adapters/opencode/skills-auto.js` is not edited. Claude Code `UserPromptSubmit` output is unchanged. Antigravity `SessionStart` clean output remains `{}` for Antigravity and `""` for Claude.
- No new npm dependencies, no Python.
