<div align="center">

# skills-auto

Automatic skill router for OpenCode, Claude Code, and Antigravity. It injects relevant
`SKILL.md` instructions before the model answers, and adds zero tokens otherwise.

![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-43853d?style=flat-square)
![Zero dependencies](https://img.shields.io/badge/dependencies-0-blue?style=flat-square)
![MIT license](https://img.shields.io/badge/license-MIT-green?style=flat-square)

[Quick Start](#quick-start) · [How It Works](#how-it-works) · [Local Embeddings](#local-ollama-embeddings) · [Plugin Switcher](#plugin-switcher-antigravity) · [Benchmark](#benchmark) · [Architecture](./docs/ARCHITECTURE.md)

</div>

## Example

```console
$ node bin/skills-route.mjs route --prompt "bikin banner promosi untuk diskon akhir tahun"
<auto_selected_skill name="banner-design" id="banner-design" path=".../banner-design/SKILL.md">
... intro sentence and the full SKILL.md body ...
</auto_selected_skill>
$ node bin/skills-route.mjs route --prompt "/caveman"
<auto_selected_skill name="caveman" id="caveman" path=".../caveman/SKILL.md">
... intro sentence and the full SKILL.md body ...
</auto_selected_skill>
$ node bin/skills-route.mjs route --prompt "ok thanks"
```

The first prompt clears the lexical threshold. `/caveman` needs the leading slash because single-word ids
match exactly only with one. The last prompt is chitchat: Layer 0 skips it, so stdout is empty, 0 tokens.

## Why

- **Offline lexical default, zero npm dependencies.** No model download, API key, or network call.
- **Strict false-positive controls.** One canonical stem per token, whole-word boundaries for name and triggers, `minLexicalMatches=2`, and an enforced `margin=1.3` against the runner-up.
- **Winner-first per-session dedupe.** An already emitted skill returns no match instead of leaking the runner-up. Antigravity also remembers misses so repeated `PreInvocation` calls skip discovery and scoring. Lexical ties stay `ambiguous` when the optional LLM is disabled or missing required configuration (`llm=unavailable`) or explicitly declines (`llm=abstain`). Active resolver failures (`resolver-failed`) remain retryable.
- **Tiered injection.** High confidence sends the full body, medium sends a 2-line hint, none sends 0 tokens.
- **Discovery that handles real skill folders.** Symlinked folders with a cycle guard, flat `skills/<name>.md` files, and active Antigravity plugin skills.

## Quick Start

Requires Node.js 20+ on `PATH`. Keep the package folder layout intact: adapters resolve the core relative to
their real path. If you move files around, set `SKILLS_AUTO_CORE=/absolute/path/to/bin/skills-route.mjs`.

### Setup wizard

`skills-route init` configures detected hosts and previews every planned change before writing. It is separate from
`skills-route setup`, which remains the Ollama embedding probe/pull/smoke-test command.

```bash
node bin/skills-route.mjs init --dry-run
node bin/skills-route.mjs init --host opencode,antigravity --yes
node bin/skills-route.mjs init --host claude --lexical-only
```

Host selection is repeatable or comma-separated: `opencode`, `antigravity`, `claude`, and `portable`. OpenCode and
Antigravity native integrations are installed with symlinks after confirmation. Existing config is preserved, invalid
config is never overwritten, updates create a `.bak.<timestamp>` backup, and repeated runs are idempotent. `--dry-run`
prints the preview without writing. Interactive runs ask before applying; `--yes` accepts the plan. Optional routing
flags include `--embedding` (Ollama is checked only after confirmation), `--llm-base-url`, `--llm-model`,
`--llm-api-key-env`, `--system-one-endpoint`, `--system-one-model`, `--system-one-api-key-env`, `--summary`, and
`--switcher`. API keys are referenced only by environment-variable name and are never stored. System One is shadow mode
and does not alter routing. Cache remains enabled by default; disable it with `cache.enabled: false` or
`SKILLS_AUTO_DISCOVERY_CACHE=0`.

OpenCode and the Antigravity native hook have doctor checks. Claude Code is manual: run `claude --plugin-dir <pkgRoot>`
using `.claude-plugin/plugin.json` and `hooks/hooks.json`. Portable installation is manual: add `<pkgRoot>` as a plugin
using `plugin.json` and `hooks.json`. Antigravity App and IDE are NOT verified; successful config or symlink creation
does not demonstrate compatibility. If a later step fails, init reports applied steps and backups. Roll back manually
with `cp <backup> <original>` for config backups, `mv <backup> <link>` for replaced symlinks, and `rm <link>` for new
symlinks created by init. Do not remove links that existed before the run.

### OpenCode

```bash
ln -s /path/to/skills-auto/adapters/opencode/skills-auto.js ~/.config/opencode/plugins/skills-auto.js
```

Or list the package in `plugins` in `opencode.json(c)`:

```jsonc
{ "plugins": ["/path/to/skills-auto"] }
```

Run `opencode plugin list` to confirm `skills-auto` is loaded. A skill OpenCode knows from `ctx.skill.list()` is attached
natively as `event.prompt.skills.push({ id })`, including multiple skills when `maxSkills` is greater than 1. An unknown
skill is prepended to `event.prompt.text` as an `<auto_selected_skill>` block; a medium hint goes to the text only, not to `skills`.

### Claude Code

```bash
claude --plugin-dir /path/to/skills-auto
```

Registers `SessionStart` and `UserPromptSubmit` hooks (`hooks/hooks.json`, format `claude`) and exposes the fallback skill `skills-auto:auto-skill-router` for clients without hooks.

### Antigravity App

Add the package folder as a plugin. The root `plugin.json` carries the `agent-plugins.org` schema (Agent Plugins
1.1.0), and the root `hooks.json` registers `SessionStart` and `UserPromptSubmit` in `portable` format. Portable
hooks need Antigravity App; the CLI and IDE use the native adapter below.

### Antigravity CLI / IDE

```bash
ln -s /path/to/skills-auto/adapters/antigravity-native ~/.gemini/config/plugins/skills-auto
```

Native hooks have `PreInvocation` (reads `lastUserInput`), `SessionStart`, and `Stop`, with no `UserPromptSubmit`.
The adapter also bundles the `switch-use` and `switch-reset` skills.
Dedupe is keyed by `conversationId`, so each skill is injected at most once per conversation.

## How It Works

```text
prompt
  -> Layer 0  skip     empty prompt, repeated lastPromptHash, or chitchat
  -> Layer 1  exact    skill id, name, or trigger phrase as whole words (single-word ids: /caveman)
  -> Layer 2  score    lexical TF-IDF (default) or Ollama embeddings (opt-in)
  -> dedupe            winner checked against session state first
  -> inject            high: full body or opt-in summary | medium: 2-line hint | none: 0 tokens
```

`SessionStart` resets session state. Oversized skills are truncated with a pointer to the full file, and every block keeps a valid closing tag.

### Discovery and lexical index cache

Discovery metadata and lexical index maps are cached locally to avoid rescanning
and rebuilding the index on every route. Skill bodies are never cached: the
selected skill file is read fresh when its injection is built. The default
location is `~/.cache/skills-auto`; override it with `SKILLS_AUTO_CACHE_DIR` or
`cache.dir` in config. Disable the discovery cache with `cache.enabled: false`
or `SKILLS_AUTO_DISCOVERY_CACHE=0`.

Entries are checked against each skill's file path, real path, plugin key, size,
nanosecond modification and change times, and inode, as well as a discovery
fingerprint covering cwd, host, roots, disabled skills, switcher settings, and
plugin state. Filesystems with coarse timestamp granularity can make rapid
same-size edits harder to distinguish, though size, change time, and inode are
also checked.

### Tiered injection

| Tier | When it applies | What gets injected | Size |
| --- | --- | --- | --- |
| high | exact match, lexical candidate above `threshold`, or embedding cosine at or above `highThreshold` with `margin` | Full skill body inside `<auto_selected_skill name="..." id="..." path="...">` with the intro sentence, or an opt-in summary block when `injection.summary.enabled` is true, the body reaches `injection.summary.minBodyChars`, and the match is not exact | Up to `maxInjectChars` (default 9,500 chars); summary capped by `injection.summary.maxChars` (default 1,200 chars) |
| medium | embedding cosine at or above `mediumThreshold` with `mediumMargin`, or at or above `highThreshold` when the top two scores are within `margin` | Two-line `<suggested_skill ...>` hint with the file path, no body | About 2 lines |
| none | skipped, ambiguous, below threshold, already injected, or error | Nothing | 0 tokens |

### Summary injection

Summary injection is opt-in and off by default. Enable it with:

```json
{ "injection": { "summary": { "enabled": true } } }
```

At high confidence, a skill whose body is at least `minBodyChars` characters uses `<auto_selected_skill_summary name="..." id="..." path="..." confidence="high" source="...">` instead of the full body. The block warns that it is a summary, not the complete skill, and points at the file path so the model can read the full skill when needed. `source` is `frontmatter` when the skill's `SKILL.md` declares a non-empty `summary` field, otherwise `extracted`. Extraction order is the frontmatter `summary`, then `description`, then the first paragraph outside headings and fenced code, then the top-level headings, always truncated to `maxChars`. Exact matches never use the summary tier, medium confidence still emits the hint, and disabled enable-subagent plugin skills still emit the switch block.

## Local Ollama Embeddings

Embedding mode matches prompts by meaning, including Indonesian to English requests. It talks to a local
Ollama server over `POST /api/embed`, caches skill vectors on disk, and needs Ollama installed and running.

**Fast path.** `npm run setup` probes Ollama, pulls `qwen3-embedding:0.6b` only when missing, smoke-tests
`POST /api/embed`, and atomically merges the result into `config.json` without dropping unrelated keys:

```bash
npm run setup
```

Flags: `--model NAME`, `--base-url URL`, `--config PATH`, `--skip-pull`, `--dry-run`.
Exit codes: `0` success (including dry runs), `1` a setup step failed (probe, model, pull, embed, or
config), `2` an unknown flag or a missing flag value.

**Manual path.** Run the pull yourself:

```bash
ollama pull qwen3-embedding:0.6b
```

Then enable it in `config.json` (copy `config.example.json` first) or in the file that `SKILLS_AUTO_CONFIG` points to:

```json
{ "embedding": { "enabled": true } }
```

The rest of the `embedding` block keeps its defaults; see the [full configuration reference](#configuration).
A local `config.json` is gitignored. Missing skill embeddings are filled in batches of 32 and cached on disk.

**Fail-open and local.** When Ollama is offline, slow past `timeoutMs`, or returns a bad response, routing falls back to
the lexical scorer if `embedding.fallbackToLexical` is true (the default) and returns no match if it is false. Failures
never throw to the agent. Prompts and skill descriptions go only to the Ollama instance at `embedding.baseUrl`; no cloud
service or telemetry is involved. The vector cache lives in `~/.cache/skills-auto` (override with `SKILLS_AUTO_CACHE_DIR` or `embedding.cacheDir`).

## CLI

```bash
node bin/skills-route.mjs list [--host HOST] [--cwd DIR] [--no-global]
node bin/skills-route.mjs route --prompt "bikin banner promosi" --format text [--host HOST]
node bin/skills-route.mjs status --last [--host HOST] [--state-dir DIR]
node bin/skills-route.mjs doctor [--host HOST]
echo '{"hook_event_name":"UserPromptSubmit","session_id":"s1","cwd":"/repo","prompt":"..."}' \
  | node bin/skills-route.mjs route --stdin --format claude
node bin/skills-route.mjs reset --session s1
node bin/skills-route.mjs scan
node bin/skills-route.mjs setup [--model NAME] [--base-url URL] [--config PATH] [--skip-pull] [--dry-run]
```

Options: `--cwd`, `--format`, `--stdin`, `--session`, `--state-dir`, `--max-chars`, `--reset`, `--no-global`, `--debug`, `--prompt`. Formats: `text`, `json`, `claude`, `portable`, `antigravity`, `opencode`.

`--host` accepts `opencode`, `antigravity` and `default`. `status` also accepts `claude` and `portable` to filter recorded decisions.

`setup` exits `0` on success (including dry runs), `1` on a failed setup step, and `2` on an unknown flag or missing value.

### Check a live installation

```sh
node bin/skills-route.mjs doctor
node bin/skills-route.mjs doctor --host antigravity
node bin/skills-route.mjs doctor --host opencode
node bin/skills-route.mjs status --last --host opencode
```

Doctor checks the current Node process, package, standard plugin locations, config types, discovery and storage permissions. `PROVEN` applies only to the named check. `CONFIGURED` still needs a live prompt. `MISSING` and `FAILED` include a next step. For custom OpenCode and JSONC registrations also check `opencode plugin list`. The isolated fixture probes use exact and lexical routing. Doctor only queries local Ollama model metadata and never calls the LLM, changes plugin settings or writes a routing trace.

Send a prompt in a fresh host session, then check the timestamp and source in `status --last`. Omit `--host` for the latest decision across hosts. `source=plugin` identifies the OpenCode callback, `stdin` a hook invocation, `cli` a direct route and `core` a library call. Replaying a hook manually produces the same source. Use a separate `SKILLS_AUTO_STATE_DIR` for replays. `sessionSkills` reads the latest available state for that session and includes medium hints. Session reset or pruning can clear it.

By default, the router keeps the latest 100 decision JSON files in `<stateDir>/trace` (normally `/tmp/skills-auto/trace` on Linux). Set `SKILLS_AUTO_TRACE_DIR` to override that directory or `SKILLS_AUTO_TRACE=0` to disable writes in the host process. Use the same environment for status. Files are created with mode 0600. Writes and pruning are best effort. No prompt text, skill bodies, request headers, endpoint URLs or exception messages are recorded. Skill IDs and stable hashes can reveal activity. Treat these files as private.

`node bin/skills-route.mjs stats [--host HOST] [--state-dir DIR]` aggregates the stored trace files into a read-only terminal report: host, source, reason, layer, confidence, delivery, injection mode and summary source breakdowns, selection and outcome counts, unique prompt/session groups (counts only), resolver statuses, latency percentiles, injection and delivered character summaries, top selected skills and warnings. Older records without injection mode are grouped as `unspecified` at display time. It respects `SKILLS_AUTO_TRACE_DIR` and never prints hashes, raw prompts, summary text or skill bodies. Warnings flag a small sample, a short span, skipped malformed records, the 100-record retention cap and missing delivery data.

Each record contains an ISO timestamp, host, source, session hash, SHA-256 prompt hash, skillCount (null before discovery), top five IDs and scores (null for exact), optional embeddingTop, layer, confidence, selected IDs, reason, dedupe, injectionChars, optional `injectionMode` (`full`, `summary`, `hint`, `switch`, `none`) and optional `summarySource` (`frontmatter` or `extracted`), optional error class, resolvers with status and latency, and `ms` for discovery including parsing, lexical indexing, scoring, resolver calls including embedding ranking, injection construction and total core time. Summary text is never recorded. Examples of reasons: `below-threshold`, `ambiguous`, `repeated-prompt`, `dedupe`. Repetition checks the last remembered prompt hash.

`injection` is the core text size. Adapter records also show `delivery`, actual text characters, native IDs added, existing IDs and list lookup failures. A native attachment can add zero text characters. `systemMessage` means the hook wrote its response. To test model adherence, use an isolated skill whose body asks for a unique reply, keep that reply out of the prompt and compare the model output with the body.

## Plugin switcher (Antigravity)

The optional plugin switcher keeps the Antigravity 20,000-token plugin budget under control. It reads plugin
enabled state from `~/.gemini/config/config.json`, routes prompts against enabled and disabled plugin skills,
tracks real usage from the `Stop` transcript, and emits concise `SessionStart` alerts.

Enable it in `config.json`:

```json
{ "switcher": { "enabled": true } }
```

- `PreInvocation` routes as usual. Disabled direct-read skills inject `SKILL.md` at prompt time with zero
  permanent context. Disabled enable-subagent skills at high confidence or exact match emit an
  `<auto_switch_plugin>` block that tells the agent to run `agy plugin enable <plugin> (BypassSandbox)` and
  delegate to a fresh `self` subagent, and record the plugin in `trackedOnDemand`. At medium confidence they emit
  a non-actionable `<suggested_skill>` hint (ignore if irrelevant, do not enable the plugin from the hint alone)
  and do not record `trackedOnDemand`.
- `Stop` reads new transcript bytes from a stored cursor and records plugin tool usage in `usage.json`. It always
  writes `{}` and never disables anything on its own.
- `SessionStart` resets session state, then (when `switcher.enabled` is true) emits alerts for idle-disabled
  plugins, forgotten on-demand plugins, heavy or stale active plugins, and mode drift. With
  `switcher.autoDisable: "idle"`, plugins tracked on demand and idle longer than `idleMinutes` are disabled
  during the sweep. `switcher.emitCatalog: true` adds a disabled plugin catalog, off by default to save context.

Inspect the plugin budget without a session:

```bash
skills-route scan
npm run scan
```

`skills-route scan` prints a markdown audit table with enabled state, mode, token estimate, and skill count per
plugin, plus a total. The `switch-use` and `switch-reset` skills in `adapters/antigravity-native/skills/` handle
`/switch-use` and `/switch-reset` requests.

Switcher keys: `switcher.enabled`, `switcher.autoDisable` (`manual` or `idle`), `switcher.idleMinutes`
(default `30`), `switcher.thresholdTokens` (default `800`), `switcher.staleDays` (default `14`),
`switcher.emitCatalog` (default `false`), `switcher.keep`, `switcher.ignore`, `switcher.overrides`, and
`switcher.dataDir` (default `~/.cache/skills-auto`, override with `SKILLS_AUTO_DATA_DIR`).

OpenCode and Claude Code are unaffected: the switcher is opt-in through `switcher.enabled` and the Antigravity
native hooks only.

## Benchmark

`npm run eval` runs 28 labeled prompts (11 Indonesian, 9 English, 4 mixed, 4 null) over 6 fixture skills, including one
body over 9,500 characters to exercise truncation. Null prompts cover chitchat, an unrelated coding request, a short ack, and punctuation.

```bash
npm run eval
node eval/run-eval.mjs --json --mode lexical
```

Flags: `--json` prints the raw report object, and `--mode lexical|ollama|all` selects the scorer (default `all`).
Each prompt runs in a fresh session with an isolated temporary state directory and `includeGlobal: false`.
Metrics per mode: `precision`, `recall`, `falsePositiveRate`, and `avgLatencyMs`.

Observed run with the default config and Ollama running (`qwen3-embedding:0.6b`, latency varies by machine):

```text
$ npm run eval
lexical precision=1 recall=1 falsePositiveRate=0 avgLatencyMs=0.95
ollama precision=1 recall=1 falsePositiveRate=0 avgLatencyMs=6.96
```

The lexical numbers need no tuning. When no Ollama server is running, the ollama mode prints `ollama: skipped (unavailable)` and the run still exits 0.

## Configuration

Defaults live in `lib/config.mjs` and are mirrored in [`config.example.json`](./config.example.json). Copy it to
`config.json` in the package root, or point `SKILLS_AUTO_CONFIG` at any JSON file. Precedence is defaults, then the
config file, then programmatic overrides; invalid JSON falls back to defaults.

Env vars: `SKILLS_AUTO_CONFIG`, `SKILLS_AUTO_STATE_DIR`, `SKILLS_AUTO_CACHE_DIR`, `SKILLS_AUTO_DATA_DIR`, `SKILLS_AUTO_CORE`, `SKILLS_AUTO_DEBUG=1`, `SKILLS_AUTO_TRACE=0` (disable trace writes), `SKILLS_AUTO_TRACE_DIR` (override trace storage for routing and status).

<details>
<summary>Full configuration reference</summary>

| Key | Default | Meaning |
| --- | --- | --- |
| `threshold` | `2.2` | Minimum lexical score required to inject |
| `margin` | `1.3` | Ambiguity factor: top score must be at least this many times the runner-up |
| `minLexicalMatches` | `2` | Minimum distinct matched units for a nonzero lexical score |
| `maxSkills` | `1` | Maximum skills injected per prompt |
| `maxInjectChars` | `9500` | Total injection budget in characters |
| `disabledSkills` | `["auto-skill-router"]` | Skill ids never discovered |
| `extraSkillDirs` | `[]` | Additional skill roots (`~` expanded) |
| `stateMaxAgeDays` | `7` | State files older than this are pruned on write |
| `stateDir` | `""` | State directory; empty uses `SKILLS_AUTO_STATE_DIR` or `os.tmpdir()/skills-auto` |
| `cache.enabled` | `true` | Enable metadata-only discovery and lexical index caching |
| `cache.dir` | `""` | Discovery cache directory; empty uses `SKILLS_AUTO_CACHE_DIR` or `~/.cache/skills-auto` |
| `llm.enabled` | `false` | Enable the optional LLM tie-breaker for ambiguous lexical candidates |
| `llm.baseUrl` | `""` | OpenAI-compatible base URL |
| `llm.model` | `""` | Tie-breaker model id |
| `llm.apiKeyEnv` | `SKILLS_AUTO_API_KEY` | Env var holding the API key; an empty key is allowed for `localhost`, `127.0.0.1` and `[::1]` |
| `llm.timeoutMs` | `8000` | Tie-breaker request timeout |
| `embedding.enabled` | `false` | Enable the opt-in local semantic scorer |
| `embedding.provider` | `"ollama"` | Embedding provider; only `"ollama"` is supported |
| `embedding.cacheDir` | `""` | Vector cache directory; empty uses `SKILLS_AUTO_CACHE_DIR` or `~/.cache/skills-auto` |
| `embedding.baseUrl` | `"http://127.0.0.1:11434"` | Local Ollama base URL |
| `embedding.model` | `"qwen3-embedding:0.6b"` | Embedding model |
| `embedding.highThreshold` | `0.62` | Cosine similarity required for high confidence |
| `embedding.mediumThreshold` | `0.5` | Cosine similarity required for medium confidence |
| `embedding.margin` | `0.06` | Gap over the runner-up required for high confidence |
| `embedding.mediumMargin` | `0.03` | Gap over the runner-up required for medium confidence |
| `embedding.keepAlive` | `"30m"` | Sent as `keep_alive` so the model stays warm |
| `embedding.timeoutMs` | `2500` | Embed request timeout in milliseconds |
| `embedding.fallbackToLexical` | `true` | Fall back to the lexical scorer when embedding fails; `false` returns no match |
| `systemOne.enabled` | `false` | Opt in to provider-agnostic System One shadow telemetry; never changes routing |
| `systemOne.endpoint` | `""` | Full System One endpoint URL the user chooses; remote endpoints must be HTTPS, HTTP is allowed only for localhost, 127.0.0.1, or [::1]; credentials, query strings, and fragments are rejected |
| `systemOne.model` | `""` | Model id chosen by the user (non-empty, at most 128 characters, no whitespace or control characters) |
| `systemOne.apiKeyEnv` | `""` | Env var name holding an optional API key; empty string is keyless mode and sends no Authorization header; key is never stored in config files |
| `systemOne.timeoutMs` | `800` | Shadow request timeout in milliseconds; valid range `100..5000` |
| `systemOne.maxCandidates` | `5` | Maximum candidate skills sent in the shadow request; valid range `2..5` |
| `switcher.enabled` | `false` | Enable Antigravity plugin switcher routing, alerts, and tracking |
| `switcher.autoDisable` | `"manual"` | `manual` reports idle on-demand plugins; `idle` disables them during the SessionStart sweep |
| `switcher.idleMinutes` | `30` | Idle minutes before an on-demand plugin is flagged or auto-disabled |
| `switcher.thresholdTokens` | `800` | Token estimate above which an active plugin triggers a heavy-active alert |
| `switcher.staleDays` | `14` | Days without use before an active plugin triggers a stale-active alert |
| `switcher.emitCatalog` | `false` | Append a disabled plugin catalog to SessionStart alerts |
| `switcher.keep` | `["skills-auto"]` | Plugins never disabled or flagged |
| `switcher.ignore` | `[]` | Plugins excluded from scan alerts and sweeps |
| `switcher.overrides` | `{}` | Manual mode overrides (`direct-read`, `enable-subagent`, or `ui-only`) per plugin |
| `switcher.dataDir` | `""` | Usage data directory; empty uses `SKILLS_AUTO_DATA_DIR` or `~/.cache/skills-auto` |
| `injection.summary.enabled` | `false` | Opt in to the compact summary tier for long high-confidence skill bodies |
| `injection.summary.minBodyChars` | `4000` | Minimum body length in characters before a skill uses the summary tier |
| `injection.summary.maxChars` | `1200` | Maximum characters for a summary block; out-of-range or invalid values fall back to `1200` (config accepts 200 to 9500) |

</details>

### System One shadow mode (optional)

System One is a provider-agnostic protocol: you choose an endpoint that speaks
the standard System One request/response format, a model id, and optionally the
name of an environment variable holding an API key. The feature is disabled by
default and runs only as ambiguous-path shadow telemetry. Shadow calls never
change selected skill, confidence, injection, dedupe, retries, or plugin
activation.

The config shape is `{ enabled, endpoint, model, apiKeyEnv, timeoutMs,
maxCandidates }`. `enabled` must be strictly `true` to opt in; `endpoint` and
`model` default to empty strings and nothing is guessed when they are missing.
A remote endpoint must use `https:`; plain `http:` is accepted only for
`localhost`, `127.0.0.1`, or `[::1]`. URLs with username/password, a query
string, or a fragment are rejected. Any valid path prefix is allowed, and the
request is POSTed to the exact trimmed `endpoint` with no `/v1/systemone`
appended. `model` must be non-empty, at most 128 characters, with no whitespace
or control characters. `apiKeyEnv` is the env var name for the optional API
key and must match `/^[A-Z_][A-Z0-9_]{0,63}$/` when non-empty. An empty
`apiKeyEnv` is keyless mode: no `Authorization` header is sent. When set, the
key is read from `env[apiKeyEnv]`; a missing or whitespace-only value returns
`unavailable` with zero network calls. The key is never stored in config
files, traces, stats, logs, or error objects. `timeoutMs` is an integer in
`100..5000` (default `800`) and `maxCandidates` is an integer in `2..5`
(default `5`). Invalid config never crashes routing and never enables System
One.

The shadow runs only after routing reaches an ambiguous outcome: lexical
ambiguity or the embedding medium tier with close candidates. It never runs for
exact matches, clear winners, chitchat, empty prompts, repeated prompts, dedupe,
or host-command skips. It sends one `POST` to the exact endpoint with
`Content-Type: application/json` and, only when a key is present,
`Authorization: Bearer <key>`. It uses `redirect: "error"` so redirects
cannot forward credentials cross-origin (3xx responses also fail), an
`AbortController` timeout covering fetch and body read, and no retries. The
body is the standard `{ model, state, questions: { skill: { type: "choice",
instructions, criteria } } }` request. The prompt is capped at 500 characters,
candidates at `maxCandidates` (at most 5), ids and names at 80 characters, and
descriptions at 240 characters, with a `none` option always included. Skill
bodies, file paths, the full catalog, session history, unrelated config, and
other secrets are never sent. Responses are validated strictly: unknown choices,
malformed probabilities, invalid JSON, non-2xx or 3xx responses, timeouts, and
network errors become `failed` with null result fields. A valid `none` choice,
missing confidence, or confidence below `0.5` becomes `abstain` (treated as
`effectiveChoice = "none"` for agreement); other valid choices become `ok`.

Results are read-only trace telemetry under the `system-one` resolver kind.
Traces store only `choice`, `topProb`, `confidence`, `agreement`, a
sanitized provider label derived from the endpoint hostname (`localhost` for
loopback hosts, else a lowercase hostname label up to 64 characters) or null,
and a sanitized model label up to 64 characters or null. Raw prompts,
descriptions, full URLs, request/response bodies, API keys, and foreign response
fields never enter trace or stats. Legacy trace records without provider/model
or with older provider labels remain readable. Trace summaries show a compact
`System One (shadow):` section when entries exist, grouping counts by provider
label and by model alongside statuses, latency p50/p95, selections, abstention
rate, failure rate, and agreement rate.

**Examples only (not officially supported or guaranteed providers).** These
endpoints are user-configurable examples; the project does not guarantee
availability, model names, pricing, quota, or terms. Your endpoint must speak
the standard System One request/response format. Cost and privacy depend on the
provider you choose. For any remote endpoint, the bounded prompt and candidate
descriptions leave the machine; do not send data you cannot share with that
provider. No provider below is claimed to be unlimited free.

| Example (unofficial) | endpoint | model | apiKeyEnv | Notes |
| --- | --- | --- | --- | --- |
| Nace Drex | `https://console.nace.ai/v1/systemone` | `drex-latest` | `NACE_API_KEY` | `drex-latest` documented as resolving to `drex-max-v2.5`; docs mention a one-time signup balance, and no verified recurring monthly free allowance was found in reviewed docs |
| TypeSafe Jev | `https://api.typesafe.ai/v1/systemone` | `jev-1.16.0` | `TYPESAFE_API_KEY` | Example endpoint/model pair; check current provider terms |
| OpenRouter Jev | `https://openrouter.ai/api/v1/decisions` | `typesafe/jev-1.16` | `OPENROUTER_API_KEY` | Example route/model pair; check current provider terms |
| OpenCode Console Jev free | `https://opencode.ai/inference/systemone/v1/systemone` | `jev-1.13-free` | `OPENCODE_API_KEY` | Limited-time free model per its provider docs; not guaranteed unlimited or permanent |
| Local endpoint | `http://127.0.0.1:11434/v1/systemone` | `<your-local-model>` | `""` (keyless) | Local HTTP is allowed for loopback; set `model` to your local server's model id |

Eval fixture: `eval/system-one-prompts.json` contains 12 ambiguous cases.
`node eval/run-system-one-eval.mjs --mock` runs them with a local mock
response and no endpoint, API key, or network calls. Without `--mock`, the live
runner reads `endpoint`, `model`, and `apiKeyEnv` from local `loadConfig()`;
if endpoint or model is missing it exits cleanly with a clear message and never
guesses a provider or model, and if a configured key environment variable is
missing it reports that without asking for a pasted key. It reports label
agreement, abstention rate, failure rate, latency p50/p95, and token usage when
the response provides it, without hardcoding provider pricing.

## Architecture and Tests

The module map, data flow, and state and cache paths are in
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md).

```text
skills-auto/
├── bin/skills-route.mjs            # public entrypoint: pipeline, CLI, re-exports
├── lib/
│   ├── config.mjs                  # defaults and config loading
│   ├── state.mjs                   # session state, atomic writes, pruning
│   ├── discovery.mjs               # YAML subset, skill parsing, root scanning
│   ├── lexical.mjs                 # tokenizer, TF-IDF index, scoring, exact match
│   ├── injection.mjs               # tiered injection and output formats
│   ├── embedding.mjs               # Ollama client, vector cache, cosine, tiering
│   ├── llm.mjs                     # optional OpenAI-compatible tie-breaker
│   ├── system-one.mjs              # provider-agnostic System One shadow client
│   ├── trace.mjs                   # private decision history and status
│   ├── trace-stats-system-one.mjs  # System One shadow aggregation
│   ├── doctor.mjs                  # installation checks and isolated routing probes
│   ├── setup.mjs                   # one-command Ollama setup
│   ├── plugins.mjs                 # Antigravity plugin state, modes, token estimate, audit
│   ├── usage.mjs                   # usage tracking, Stop transcript processing, idle sweep
│   └── session-start.mjs           # SessionStart alerts and optional idle auto-disable
├── adapters/                       # opencode/skills-auto.js, antigravity-native/ (hooks, switch-use, switch-reset)
├── eval/                           # labeled prompts, metric runner, fixtures
├── skills/auto-skill-router/       # fallback skill for clients without hooks
├── plugin.json, hooks.json         # Agent Plugins 1.1.0 manifest, portable hooks
├── .claude-plugin/plugin.json      # Claude Code manifest; hooks/hooks.json alongside
├── config.example.json
├── tests/                          # node:test suites
└── package.json                    # zero npm dependencies
```

```bash
npm test
```

`npm test` runs the `node:test` suite covering config, state, discovery, lexical, injection, embedding, routing, adapters, trace, status, doctor, setup, the plugin switcher, and eval guards.

## License

MIT. See [LICENSE](./LICENSE).
