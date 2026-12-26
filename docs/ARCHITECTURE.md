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
| `lib/doctor.mjs` | Registration, storage, discovery and isolated routing checks | `doctor` |
| `lib/state.mjs` | Session state, atomic writes, pruning | `stateFilePath`, `readState`, `writeState`, `resetSession`, `pruneState`, `sessionKey`, `promptHash` |
| `lib/discovery.mjs` | YAML subset, skill parsing (including optional frontmatter `summary`), root scanning | `parseFrontmatter`, `parseSkillFile`, `discoverSkills` |
| `lib/lexical.mjs` | Tokenizing, TF-IDF index, scoring, exact match, chitchat | `tokenize`, `stem`, `buildIndex`, `scoreSkills`, `exactMatch`, `isChitchat`, `CHITCHAT_WORDS` |
| `lib/summary.mjs` | Compact skill summary extraction with optional frontmatter source | `extractSummary` |
| `lib/injection.mjs` | Full, summary and hint injection, injection plan modes, client output shapes | `buildInjection`, `buildInjectionPlan`, `formatOutput`, `escapeXmlAttr` |
| `lib/embedding.mjs` | Ollama client, vector cache, cosine, tiering | `embedTexts`, `scoreEmbedding`, `loadVectorCache`, `saveVectorCache`, `cosine`, `classifySimilarity` |
| `lib/llm.mjs` | Optional OpenAI-compatible tie-breaker | `llmRoute` |
| `lib/setup.mjs` | One-command Ollama setup: probe, pull, embed smoke test, atomic config merge | `runSetup`, `resolveConfigPath`, `defaultRunPull` |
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
