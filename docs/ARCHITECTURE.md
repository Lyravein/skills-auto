# Architecture

skills-auto is a zero-dependency Node.js (>= 20, ESM) skill router.
`bin/skills-route.mjs` is the single public entrypoint: it re-exports the
focused modules under `lib/`, orchestrates the routing pipeline, and serves the
CLI. Adapters stay thin and only consume the public core. Every `lib/` module
stays under 300 lines.

## Modules

| Module | Responsibility | Exports |
| --- | --- | --- |
| `lib/config.mjs` | Defaults, config loading and injection normalization | `DEFAULT_CONFIG`, `loadConfig`, `mergeConfig`, `normalizeInjection` |
| `lib/trace.mjs` | Per-request measurements, adapter delivery, bounded local records and latest session status | `decision`, `status`, `MAX_TRACE_RECORDS`, `resolveTraceDir`, `listTraceFiles`, `safeId` |
| `lib/trace-stats.mjs` | Read-only trace aggregation report | `stats`, `percentile` |
| `lib/trace-stats-system-one.mjs` | System One shadow aggregation and compact report section | `systemOneStats`, `systemOneSection` |
| `lib/doctor.mjs` | Registration, storage, discovery and isolated routing checks | `doctor` |
| `lib/state.mjs` | Session state, atomic writes, pruning | `stateFilePath`, `readState`, `writeState`, `resetSession`, `pruneState`, `sessionKey`, `promptHash` |
| `lib/discovery.mjs` | YAML subset, skill parsing (including optional frontmatter `summary`), root scanning | `parseFrontmatter`, `parseSkillFile`, `discoverSkills` |
| `lib/discovery-cache.mjs` | Metadata-only discovery cache and persisted lexical index maps | `loadDiscoveryCache`, `saveDiscoveryCache`, `scanSkillFiles`, `hydrateSkillBody`, `cacheFingerprint`, `resolveCacheDir` |
| `lib/lexical.mjs` | Tokenizing, TF-IDF index, scoring, exact match, chitchat | `tokenize`, `stem`, `buildIndex`, `scoreSkills`, `exactMatch`, `isChitchat`, `CHITCHAT_WORDS` |
| `lib/summary.mjs` | Compact skill summary extraction with optional frontmatter source | `extractSummary` |
| `lib/injection.mjs` | Full, summary and hint injection, injection plan modes, client output shapes | `buildInjection`, `buildInjectionPlan`, `formatOutput`, `escapeXmlAttr` |
| `lib/embedding.mjs` | Ollama client, vector cache, cosine, tiering | `embedTexts`, `scoreEmbedding`, `loadVectorCache`, `saveVectorCache`, `cosine`, `classifySimilarity` |
| `lib/llm.mjs` | Optional OpenAI-compatible tie-breaker | `llmRoute` |
| `lib/system-one.mjs` | Provider-agnostic System One shadow client, endpoint validation, provider label derivation, request builder, strict response parser, config normalizer | `normalizeSystemOne`, `isSystemOneEndpoint`, `isSystemOneUrl`, `deriveProviderLabel`, `buildSystemOneRequest`, `parseSystemOneResponse`, `runSystemOneShadow`, `MIN_SHADOW_CONFIDENCE` |
| `lib/setup.mjs` | One-command Ollama setup: probe, pull, embed smoke test, atomic config merge | `runSetup`, `resolveConfigPath`, `defaultRunPull` |
| `lib/init-hosts.mjs` | Local host detection, symlink inspection and manual host instructions for the init wizard | `detectHosts`, `inspectSymlinkAction`, `formatManualHostInstructions` |
| `lib/init-plan.mjs` | Read-only setup planning, config preservation, validation and preview formatting | `buildInitPlan`, `formatInitPlan` |
| `lib/init-apply.mjs` | Backups, atomic config writes, confirmed symlink replacement and partial-failure reporting | `backupFile`, `writeFileAtomic`, `applyInitPlan` |
| `lib/init-wizard.mjs` | Explicit interactive/non-interactive installation wizard, optional routing choices and verification | `parseInitArgs`, `runInitWizard` |
| `lib/plugins.mjs` | Antigravity plugin state, mode classification, token estimates, audit report | `readEnabledPlugins`, `classifyPluginMode`, `estimatePlugin`, `scanPlugins`, `formatScanReport`, `disablePlugin` |
| `lib/usage.mjs` | Usage tracking, Stop transcript processing, idle sweep | `resolveDataDir`, `usageFilePath`, `loadUsage`, `saveUsageAtomic`, `recordOnDemand`, `sweepIdlePlugins`, `processStopEvent` |
| `lib/session-start.mjs` | Concise SessionStart alerts and optional idle auto-disable | `buildSessionStartMessage` |
| `bin/skills-route.mjs` | Public facade: pipeline orchestration, CLI, re-exports | all public exports listed in the spec |
| `adapters/opencode/skills-auto.js` | OpenCode plugin: attaches known skills, prepends hints and unknown skill blocks | default plugin object |
| `adapters/antigravity-native/route.mjs` | Antigravity native hook shim over `routeFromStdin` | script entrypoint |

## Data flow

```text
prompt
  -> Layer 0 skip: empty prompt, repeated prompt hash, chitchat
  -> Layer 1 exact match: skill id, name, or trigger phrase as a whole word
     (single-word ids/names need a leading slash, e.g. /caveman)
  -> Layer 2 primary scorer: embedding when enabled, else hardened lexical
  -> winner-first dedupe against session state
  -> tiered injection: high full body or opt-in summary, medium two-line hint, none zero tokens
  -> formatOutput: text, json, claude, portable, antigravity, opencode
  -> adapters: OpenCode plugin, Claude Code hooks, Antigravity hooks
```

When embedding is enabled and the local Ollama call fails (refused connection,
timeout, bad response, dimension mismatch), the pipeline falls back to the
lexical scorer unless `embedding.fallbackToLexical` is false, in which case it
returns no match. Failures never throw to the caller. When embedding is enabled
and returns `none` (no skill clears the medium threshold), it also falls back to
the lexical scorer unless `fallbackToLexical` is false, in which case it returns
no match. The lexical ambiguity margin is always enforced; `llm.enabled` only
adds the tie-breaker. In the embedding medium tier, `fallbackToLexical` prefers
an unambiguous lexical winner (confidence `high`) over the embedding pick; if
the lexical result is ambiguous or disabled, the existing medium flow applies.
When `llm.enabled` is true and at least two candidates reach
`embedding.mediumThreshold`, the LLM tie-breaker may pick among the top three
before falling back to the top embedding match.

## Summary injection tier

Summary injection is opt-in through `injection.summary.enabled` (default
`false`). The tier only applies to high-confidence non-exact matches whose
skill body is at least `injection.summary.minBodyChars` (default 4000)
characters. Exact matches always inject the full body, and medium-confidence
results always emit the two-line hint. `lib/summary.mjs` picks the summary text
from the frontmatter `summary` field first, then the description, then the first
non-heading paragraph outside fenced code, then bounded top-level headings,
truncated to `injection.summary.maxChars` (default 1200). The block uses
`<auto_selected_skill_summary ...>` with a warning that it is a summary, not the
complete skill, and the path to read the full skill. `buildInjectionPlan`
returns `{ text, mode, summarySource }` with `mode` in `full`, `summary`,
`hint`, `switch`, or `none`; trace records store only `injectionMode` and
`summarySource`, never the summary text. `trace-stats.mjs` shows an Injection
mode breakdown and a Summary source breakdown when those fields exist, mapping
older records without them to `unspecified` at display time.

## System One shadow mode

`systemOne` is a provider-agnostic protocol disabled by default. The config
shape is `{ enabled, endpoint, model, apiKeyEnv, timeoutMs, maxCandidates }`
with defaults `enabled: false`, empty `endpoint`, empty `model`, empty
`apiKeyEnv`, `timeoutMs: 800`, and `maxCandidates: 5`. There is no built-in
provider or default model. `lib/system-one.mjs` accepts any valid HTTPS
endpoint with no username/password, query string, or fragment; plain HTTP is
allowed only for `localhost`, `127.0.0.1`, and `[::1]`. Any valid path prefix
is accepted and the request is sent to the exact trimmed `endpoint` without
appending a path. `model` must be non-empty, at most 128 characters, with no
whitespace or control characters. `apiKeyEnv` is either empty (keyless mode,
no `Authorization` header) or a valid env var name matching
`/^[A-Z_][A-Z0-9_]{0,63}$/`. `timeoutMs` must be an integer in `100..5000`
and `maxCandidates` an integer in `2..5`. Invalid config never crashes
routing and never enables the shadow call. When `apiKeyEnv` is non-empty the
key is read only from `env[apiKeyEnv]`; a missing or whitespace-only value
returns `unavailable` with zero network calls. Keys are never stored in config
files, traces, stats, logs, or error objects.

The shadow runs only after routing reaches an ambiguous outcome: lexical
ambiguity or the embedding medium tier with close candidates. It never runs for
exact matches, clear winners, chitchat, empty prompts, repeated prompts, dedupe,
or host-command skips. The request is one `POST` to the exact endpoint with
`Content-Type: application/json` and, when a key is present,
`Authorization: Bearer <key>`. It passes `redirect: "error"` and treats 3xx as
failed, uses an `AbortController` timeout covering fetch and body read, and
never retries. The body is the standard `{ model, state, questions: { skill:
{ type: "choice", instructions, criteria } } }` contract. The prompt is capped
at 500 characters, candidates at `maxCandidates` (at most 5), ids and names at
80 characters, and descriptions at 240 characters; `none` is always appended.
Skill bodies, file paths, the full catalog, session history, unrelated config,
and extra secrets are never sent. The response is strictly validated
(`answers.skill.type === "choice"`, choice in candidates plus `none`,
plain-object probabilities with finite values in `[0, 1]`), and foreign fields
are ignored. `none`, null confidence, or confidence below `0.5` becomes
`abstain` (effective choice `none` for agreement); higher-confidence
candidates become `ok`; timeouts, network errors, redirects, non-2xx
responses, bad JSON, unknown choices, and malformed probabilities become
`failed` with null result fields. Response bodies and the API key are never
logged.

The result is read-only telemetry. It never changes the selected skill,
confidence tier, injection text or mode, injected/dedupe state, retry state, or
plugin activation. It is recorded through the `system-one` trace resolver kind
with only `choice`, `topProb`, `confidence`, `agreement` (`agree` or
`disagree` against the actual routing outcome, else null), a sanitized
`provider` label (derived from the endpoint hostname, `localhost` for loopback,
lowercase hostname label up to 64 characters, or null), and a sanitized
`model` label (at most 64 characters, or null). Raw prompts, descriptions, full
URLs, request bodies, response bodies, API keys, exceptions, and foreign fields
never enter the trace. `lib/trace-stats-system-one.mjs` aggregates only these
sanitized entries into count, provider label counts, model counts, status
counts, latency p50/p95, selection counts, abstention rate, failure rate, and
agreement rate, emitted as a `System One (shadow):` section only when at least
one such entry exists. Legacy records without provider/model or with older
provider labels remain readable.

**Examples only (not officially supported or guaranteed providers).** The
endpoint must speak the standard System One request/response format; cost and
privacy depend on the user's chosen provider. For remote endpoints the bounded
prompt and candidate descriptions leave the machine. No example is claimed to
be unlimited free.

| Example (unofficial) | endpoint | model | apiKeyEnv | Notes |
| --- | --- | --- | --- | --- |
| Nace Drex | `https://console.nace.ai/v1/systemone` | `drex-latest` | `NACE_API_KEY` | documented as resolving to `drex-max-v2.5`; docs mention a one-time signup balance, with no verified recurring monthly free allowance found in reviewed docs |
| TypeSafe Jev | `https://api.typesafe.ai/v1/systemone` | `jev-1.16.0` | `TYPESAFE_API_KEY` | check current provider terms |
| OpenRouter Jev | `https://openrouter.ai/api/v1/decisions` | `typesafe/jev-1.16` | `OPENROUTER_API_KEY` | check current provider terms |
| OpenCode Console Jev free | `https://opencode.ai/inference/systemone/v1/systemone` | `jev-1.13-free` | `OPENCODE_API_KEY` | limited-time free model per provider docs; not guaranteed unlimited or permanent |
| Local endpoint | `http://127.0.0.1:11434/v1/systemone` | `<your-local-model>` | `""` (keyless) | loopback HTTP allowed; use your local server's model id |

`eval/system-one-prompts.json` holds 12 ambiguous cases. `--mock` needs no
endpoint, API key, or network; live eval reads `endpoint`, `model`, and
`apiKeyEnv` from `loadConfig()` and reports label agreement, abstention,
failure, latency p50/p95, and response token usage when provided, without a
hardcoded provider tariff.

## Host scoping

`host: "opencode"` (passed by the OpenCode adapter and the CLI `--host` flag)
excludes `.gemini/*` global skill subdirs and `pluginSkillRoots()`, so OpenCode
never discovers Antigravity plugin skills or emits `<auto_switch_plugin>` blocks.
`discoverSkills` keeps `.agents/skills`, `.config/opencode/skills`,
`.opencode/skills`, `.claude/skills`, project roots, and `extraSkillDirs`. The
embedding vector cache file is host-suffixed (`embeddings-<hash>-opencode.json`)
for non-default hosts so caches never cross hosts. Default, empty, and
`"antigravity"` hosts retain the legacy discovery roots and the exact
`embeddings-<hash>.json` cache filename.

## Plugin switcher (Antigravity)

```text
SessionStart (Antigravity)
  -> resetSession
  -> if switcher.enabled: buildSessionStartMessage
       -> autoDisable idle: sweepIdlePlugins (spawnSync agy plugin disable, shell: false)
       -> alerts: idle disable failed, forgotten on-demand, heavy active, stale active, mode drift
       -> optional disabled plugin catalog when switcher.emitCatalog is true
  -> write formatOutput("antigravity", { injection: message }) or "{}"

PreInvocation (Antigravity)
  -> route prompt against enabled and disabled plugin skills
       -> enabled skill: normal injection
       -> disabled direct-read skill: inject SKILL.md body at prompt time
       -> disabled enable-subagent skill, high confidence or exact match:
            emit <auto_switch_plugin> activation block and call recordOnDemand in usage.json
       -> disabled enable-subagent skill, medium confidence:
            emit non-actionable <suggested_skill> hint, no recordOnDemand
       -> write formatOutput("antigravity", ...)

Stop (Antigravity)
  -> processStopEvent reads new transcript bytes from the stored cursor
       -> records real plugin tool usage into usage.json
  -> always write "{}"

skills-route scan / npm run scan
  -> formatScanReport(scanPlugins(...)) prints the markdown audit table
```

All switcher behavior is opt-in through `switcher.enabled` or the Antigravity
native hooks. OpenCode and Claude Code outputs stay unchanged.

Antigravity uses `injectSteps: [{ systemMessage: { systemMessage: text } }]` for skills and alerts. The host expects string values in metadata, so the hook omits metadata. `injected` records emission attempts only. SessionStart clears the session; compaction has no verified invalidation signal.

Lexical scoring requires a matched term containing a letter. Numbers can support a matching keyword. Exact triggers run separately.

## State and cache locations

- Session state: `<stateDir>/<sha256(sessionKey).slice(0, 16)>.json` with
  `injected`, `lastPromptHash`, and `updatedAt`. `stateDir` resolves from the
  `--state-dir` flag, `SKILLS_AUTO_STATE_DIR`, config `stateDir`, then
  `os.tmpdir()/skills-auto`. State files older than `stateMaxAgeDays` (default
  7) are pruned on write.
- Discovery cache: metadata parsed from skill frontmatter and lexical index maps
  are cached under `~/.cache/skills-auto` by default. Skill bodies are never
  stored there and are read from the selected skill file when injection is
  built. Cache entries are validated against skill file identity and metadata.
  `cache.enabled: false` or `SKILLS_AUTO_DISCOVERY_CACHE=0` disables it.
- Embedding vector cache:
  `<cacheDir>/embeddings-<sha256(model).slice(0, 16)>.json` with `model`, `dim`,
  and `entries`. `cacheDir` resolves from `SKILLS_AUTO_CACHE_DIR`, config
  `embedding.cacheDir`, then `~/.cache/skills-auto`.
- Usage: `<dataDir>/usage.json` with `cursors`, `plugins`, and
  `trackedOnDemand`. `dataDir` resolves from config `switcher.dataDir`, then
  `SKILLS_AUTO_DATA_DIR`, then `~/.cache/skills-auto`.
- Config: `SKILLS_AUTO_CONFIG`, then `config.json` in the package root, then
  built-in defaults. Invalid JSON falls back to defaults.
- Setup: `skills-route setup` writes `embedding.enabled: true`,
  `embedding.baseUrl`, and `embedding.model` into the resolved config path and
  preserves all other keys.
