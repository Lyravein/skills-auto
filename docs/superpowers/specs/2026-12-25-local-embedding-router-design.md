# Local Embedding Router & Core Hardening Design

- Date: 2026-12-25
- Status: Approved for implementation
- Repo: skills-auto
- Plan: docs/superpowers/plans/2026-12-25-local-embedding-router.md
- Baseline commit: d407033 (bin/skills-route.mjs, 808 lines)

## 1. Intent and Why

skills-auto serves two audiences at once:

1. The author's daily router. Prompts arrive in Indonesian, English, and mixed forms across OpenCode, Claude Code, and Antigravity. A wrong match injects up to 9,500 characters of unrelated instructions into the prompt, so precision matters more than recall.
2. A public, zero-dependency portfolio repository. A visitor clones it, links it, and it works with no Ollama, no config file, and no network access.

Consequences:

- The default mode MUST keep working out-of-the-box with zero setup. The default is a hardened lexical scorer.
- Semantic matching is strictly opt-in via `embedding.enabled: true`. It uses a local Ollama server with `qwen3-embedding:0.6b`, which fits an RTX 2050 4 GB VRAM, runs warm in roughly 50 to 200 ms, and has strong Indonesian-English cross-lingual retrieval.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals

- Accurate Indonesian/English skill matching in both lexical and embedding modes.
- Low false-positive rate: single incidental word overlap must never trigger a full skill injection.
- Tiered injection: high confidence injects the full SKILL.md body, medium confidence injects a 2-line hint, no match injects 0 tokens.
- Anti-leak dedupe: winner-first dedupe plus `lastPromptHash` so Antigravity PreInvocation repeats produce 0 tokens and never leak the runner-up.
- Fixed discovery: symlinked skill folders with a cycle guard, active plugin skill folders, and a bounded parent walk when `--no-global` is used.
- Mini benchmark: `npm run eval` reports precision, recall, false-positive rate, and average latency.

### Non-Goals

- Zero external npm dependencies. Node.js 20+ built-ins only (`node:fs`, `node:http` in tests, `node:test`).
- No custom background daemon or model server. Embeddings come from an existing Ollama instance.
- No auto-install of Ollama and no auto-pull of models. Missing model equals embedding unavailable equals fail-open.

### Anti-Goals

- Never inject 9,500 characters of an unrelated skill because of one accidental shared word.
- Never break, block, or stall a prompt when Ollama is offline, slow, or returns malformed data. Embedding failures are strictly fail-open.

## 3. Global Constraints

- Runtime: Node.js >= 20, ESM (`.mjs`), zero npm dependencies.
- Public exports of `bin/skills-route.mjs` MUST be preserved with the same names and compatible behavior:
  `DEFAULT_CONFIG`, `tokenize`, `stem`, `parseFrontmatter`, `parseSkillFile`, `discoverSkills`, `buildIndex`, `scoreSkills`, `buildInjection`, `resetSession`, `loadConfig`, `formatOutput`, `route`, `routeFromStdin`.
- CLI subcommands MUST be preserved: `list`, `route`, `reset` (with `--cwd`, `--format`, `--stdin`, `--session`, `--state-dir`, `--max-chars`, `--reset`, `--no-global`, `--debug`, `--prompt`).
- `adapters/opencode/skills-auto.js` and `adapters/antigravity-native/route.mjs` keep working, with `bin/skills-route.mjs` as the single public entrypoint.
- Internals are split into focused modules under `lib/`, each under 300 lines. Modules are documented in `docs/ARCHITECTURE.md`.
- Never use em dashes (U+2014) in generated docs, comments, or UI copy.
- Existing tests in `tests/skills-route.test.mjs` (9 tests) and `tests/opencode-adapter.test.mjs` (2 tests), 11 existing tests total, MUST keep passing without edits to their assertions, except where a task explicitly states otherwise.

## 4. Approaches Considered

### Option 1 (Chosen): Hardened lexical default + opt-in local Ollama embeddings

Hardened TF-IDF lexical scorer as the default, plus opt-in `qwen3-embedding:0.6b` via `POST /api/embed` with a disk vector cache, tiered full/hint injection, and a mini eval. Zero setup preserved, zero npm dependencies, privacy preserved, works offline.

### Option 2 (Not chosen now): Cloud/OpenAI-compatible LLM as primary router

No local VRAM use, but requires a live endpoint and credentials. Breaks the "clone and run" promise and adds per-prompt latency and cost. The existing `llm` block stays as an optional tie-breaker only.

### Option 3 (Deferred): Hybrid embeddings + LLM tie-breaker

Embeddings narrow to the top 2, the LLM breaks the tie. This layers on top of Option 1 later. The existing optional `llmRoute()` stays supported and stops requiring an API key when `llm.baseUrl` targets localhost or 127.0.0.1.

## 5. Detailed Design Decisions

### 5.1 Config Schema

`DEFAULT_CONFIG` lives in `lib/config.mjs` and is re-exported from `bin/skills-route.mjs`. `config.example.json` reflects the same shape.

| Key | Default | Notes |
| --- | --- | --- |
| `threshold` | `2.2` | Hardened lexical threshold (was 1.5). |
| `margin` | `1.3` | Ambiguity factor, now enforced even when `llm.enabled` is false. |
| `minLexicalMatches` | `2` | Minimum distinct matched units, see 5.3 Layer 2. |
| `maxSkills` | `1` | Maximum skills injected per prompt. |
| `maxInjectChars` | `9500` | Hard cap for `buildInjection`. |
| `disabledSkills` | `["auto-skill-router"]` | Skill ids never discovered. |
| `extraSkillDirs` | `[]` | Extra discovery roots, `~` expanded. |
| `stateMaxAgeDays` | `7` | State files older than this are pruned. |
| `stateDir` | `""` | Empty means `SKILLS_AUTO_STATE_DIR` or `os.tmpdir()/skills-auto`. |
| `llm.enabled` | `false` | Optional tie-breaker. |
| `llm.baseUrl` | `""` | OpenAI-compatible base URL. |
| `llm.model` | `""` | Model id. |
| `llm.apiKeyEnv` | `"SKILLS_AUTO_API_KEY"` | Key lookup env var. Empty key allowed when baseUrl host is `localhost` or `127.0.0.1`. |
| `llm.timeoutMs` | `8000` | Tie-breaker timeout. |
| `embedding.enabled` | `false` | Opt-in local semantic mode. |
| `embedding.provider` | `"ollama"` | Only `"ollama"` is supported. |
| `embedding.cacheDir` | `""` | Empty means `SKILLS_AUTO_CACHE_DIR` or `~/.cache/skills-auto`. |
| `embedding.baseUrl` | `"http://127.0.0.1:11434"` | Ollama base URL. |
| `embedding.model` | `"qwen3-embedding:0.6b"` | Embedding model. |
| `embedding.highThreshold` | `0.62` | Cosine similarity for full injection. |
| `embedding.mediumThreshold` | `0.50` | Cosine similarity for hint injection. |
| `embedding.margin` | `0.06` | Top-two gap required for high. |
| `embedding.mediumMargin` | `0.03` | Top-two gap required for medium. |
| `embedding.keepAlive` | `"30m"` | Sent as `keep_alive` so the model stays warm. |
| `embedding.timeoutMs` | `2500` | Embed request timeout. |
| `embedding.fallbackToLexical` | `true` | On embedding failure, run the hardened lexical scorer. When false, return no match. |

`loadConfig(overrides)` merges by deep-merging the `llm` and `embedding` blocks (current shallow merge at bin/skills-route.mjs:481-486 would drop sibling embedding defaults). Precedence: defaults < `SKILLS_AUTO_CONFIG` or `config.json` < `overrides`. Invalid JSON falls back to defaults.

### 5.2 State Schema

State file path is unchanged: `<stateDir>/<sessionHash16>.json` (bin/skills-route.mjs:444-447). Shape:

```json
{
  "injected": { "<skill id>": 1766600000000 },
  "lastPromptHash": "<sha1 hex of the trimmed prompt, optional>",
  "updatedAt": 1766600000000
}
```

- `readState()` treats missing, corrupt, or non-object files as `{ injected: {} }`.
- `writeState()` writes atomically via temp file and rename, and sweeps `stateDir` removing `*.json` files whose mtime is older than `stateMaxAgeDays` (default 7). Pruning is best-effort and silent on error.
- `lastPromptHash` is written only when an injection is emitted (high or medium). A no-match prompt is always re-evaluated.
- `resetSession({ sessionId, cwd, stateDir, config })` resolves the directory as `stateDir || SKILLS_AUTO_STATE_DIR || config?.stateDir || os.tmpdir()/skills-auto`. This fixes bin/skills-route.mjs:470-479, which ignores `cfg.stateDir`.

### 5.3 3-Layer Routing Pipeline

Entrypoint is `route()` in `bin/skills-route.mjs`. Result shape stays compatible and adds `confidence`:

`{ skills, skill, injection, output, scores, confidence: "high" | "medium" | "none", layer: "skip" | "exact" | "embedding" | "lexical" }`

The `json` format output keeps its exact key set `{ skill, skills, injection, scores }` so the existing empty-result string assertion (tests/skills-route.test.mjs:105) is unchanged.

#### Layer 0: Skip (target 0 ms, no embed call)

1. Empty or whitespace-only prompt: return no match with `layer: "skip"`.
2. `sha1(prompt.trim())` equals `state.lastPromptHash`: return no match. This is the PreInvocation defense: Antigravity re-sends the same `lastUserInput` before each model call.
3. Chitchat: tokenize the prompt; if there are 0 non-stopword tokens, or at most 2 tokens and all are in `CHITCHAT_WORDS`, return no match. Seed list: `ok, oke, okay, thanks, thx, makasih, trims, lanjut, halo, hai, hi, hello, iya, sip, siap, done, selesai, gas, mantap, nice, cool, tunggu, wait, hmm, test`.

#### Layer 1: Exact Match (0 ms)

For each discovered skill, check in lowercase:

- Skill id or name as a whole word sequence: regex `(^|[^a-z0-9_-])<escaped id>([^a-z0-9_-]|$)`. This matches `/banner-design`, `banner-design`, `pakai banner-design ya`, and does not match `re-banner-designx`.
- Any declared trigger phrase with the same word-boundary regex. Example: `bikin banner` matches `tolong bikin banner`, `bikin banners` does not.

A hit returns that skill with `confidence: "high"` and `layer: "exact"`, bypassing the threshold and `minLexicalMatches`, and still goes through dedupe (5.4).

#### Layer 2: Primary Scorer

When `embedding.enabled` is true:

1. Embed the prompt with `POST ${embedding.baseUrl}/api/embed`, body `{ model, input: prompt, keep_alive }`, timeout `embedding.timeoutMs` via AbortController.
2. Skill vectors come from the disk cache. Cache file: `~/.cache/skills-auto/embeddings-<sha1(model).slice(0,16)>.json` (override directory with `SKILLS_AUTO_CACHE_DIR` or `embedding.cacheDir`; empty `embedding.cacheDir` means `SKILLS_AUTO_CACHE_DIR` or `~/.cache/skills-auto`). Format: `{ model, dim, entries: { [skillHash16]: { vector, updatedAt } } }` where `skillHash16 = sha1(name + "\n" + description + "\n" + triggers.join("\n")).slice(0, 16)`. Missing entries are embedded in one batched `/api/embed` call using `input: [text, ...]` where each text is `name + "\n" + description + "\n" + triggers.join(", ")`, then the cache is written atomically. Entries for skills no longer discovered are dropped on write. Cache read or parse failure is treated as empty cache.
3. Cosine similarity per skill, ranked descending, ties broken by ascending skill id.
4. Classification on `top = ranked[0].score`, `second = ranked[1]?.score`:
   - high: `top >= highThreshold` (0.62) and (`second` undefined or `top - second >= embedding.margin` (0.06)).
   - medium: `top >= mediumThreshold` (0.50) and (`second` undefined or `top - second >= embedding.mediumMargin` (0.03)).
   - none otherwise.
5. Any failure (connection refused, timeout, non-2xx, malformed JSON, missing `embeddings[0]`, non-finite numbers, vector length mismatch against `dim` or cache) returns an unavailable marker. Fail-open: if `fallbackToLexical` is true, run the hardened lexical scorer; if false, return no match with `layer: "embedding"`. Never throw to the caller.

When `embedding.enabled` is false (default, hardened lexical):

- `buildIndex` and `scoreSkills` use one canonical term per token: `term = stem(token)`, so a token is never counted twice as raw plus stem. `variants()` at bin/skills-route.mjs:82-85 is removed from scoring. Hyphen compounds keep their existing tokenize behavior (compound plus parts).
- Phrase bonuses become word-boundary checks, not `includes()` substrings: name phrase bonus `+4`, trigger phrase bonus `+2.5` per hit (values unchanged), applied at most once per phrase. This replaces bin/skills-route.mjs:398-403.
- Matched units count: `units = distinctMatchedTerms + (namePhraseHit ? 1 : 0) + triggerHits`. If `units < minLexicalMatches` (default 2), the skill score is forced to `0`. Single incidental word overlap can never pass.
- Ranking and eligibility: skills with `score >= threshold` (default 2.2) are candidates. Ambiguity check is now always on: if `candidates.length > 1` and `candidates[1].score * margin > candidates[0].score` (margin default 1.3), the prompt is ambiguous. If `llm.enabled`, the existing tie-breaker runs; if not, return no match. This replaces the `llm?.enabled`-gated check at bin/skills-route.mjs:636.
- `scoreSkills()` return shape stays `[{ skill, score, matched }]`, with `matched` holding canonical terms only.

### 5.4 Winner-First Dedupe

Current bug at bin/skills-route.mjs:629-631: skills already injected are filtered out before selection, so the runner-up is injected instead. New rule:

1. Compute the top winner across ALL discovered skills first, independent of `state.injected`.
2. If `state.injected[winner.id]` exists, return no match immediately. Do not fall through to the runner-up, and do not consult the LLM for that prompt.
3. Only after the winner passes dedupe, evaluate tier and threshold on the winner. Additional skills for `maxSkills > 1` are taken from the remaining ranked candidates in order, only if they independently pass the same tier thresholds and are not in `state.injected`.
4. On emitted injection, record `state.injected[id] = Date.now()` for each injected skill and set `state.lastPromptHash = sha1(prompt.trim())`.

### 5.5 Tiered Injection

Signature: `buildInjection(skills, { maxChars = 9500, confidence = "high" } = {})`. Existing `buildInjection(skill, { maxChars })` calls (single object or array, no `confidence`) behave as high, so tests/skills-route.test.mjs:165-176 pass unchanged.

- high: existing full block format, unchanged text and intro:
  `<auto_selected_skill name="..." id="..." path="...">`, intro sentence (bin/skills-route.mjs:420), body, then `</auto_selected_skill>`.
  - All three attribute values are XML-escaped: `&` -> `&amp;`, `"` -> `&quot;`, `<` -> `&lt;`, `>` -> `&gt;`.
  - Budget math uses the escaped lengths. Truncation note text is unchanged: `\n\n[Truncated to fit the context limit. Read the full skill at <path>]`.
  - Never emit a partial block. If `remaining <= overhead + 200`, stop adding skills. If only truncation can fit, use at most `budget - note.length` chars, cut at a newline when the newline is past 60% of that budget, append the note, and always keep the closing tag.
  - Final assembly joins blocks without the trailing `.slice(0, maxChars)` at bin/skills-route.mjs:441; the invariant is `out.length <= maxChars` and every emitted block is well formed.
- medium: exactly two lines, no skill body:
  - Line 1: `<suggested_skill name="NAME" id="ID" path="PATH">` with the same attribute escaping.
  - Line 2: `Possible match for the current request. Read this skill file only if it is relevant; otherwise ignore this hint.</suggested_skill>`
  - Multiple hints join with `\n\n`. A hint that does not fit in `maxChars` is dropped; no partial tag.
- none: `""`, 0 tokens.

### 5.6 Discovery & Core Bug Fixes

Grounded in the baseline `bin/skills-route.mjs`:

| Bug | Current location | Fix |
| --- | --- | --- |
| Symlinked skill folders skipped | `collectFromRoot()` line 262 checks `ent.isDirectory()` on the dirent | Resolve each entry with `fs.statSync(full)` (follows symlinks). Maintain a `Set` of `fs.realpathSync(dir)` values per root; skip an already visited real dir (cycle guard). Symlinked files (`.md` at depth 0) follow the same stat rule. Depth cap 6 unchanged. |
| Plugin skills not scanned | `discoverSkills()` global roots list lines 303-313 | Add every directory matching `<home>/.gemini/config/plugins/*/skills`. Skip a plugin folder when its sibling `plugin.json` parses with `disabled: true`. Unreadable or invalid `plugin.json` counts as enabled. |
| `--no-global` walks to filesystem root | projectRoots loop lines 290-299 unbounded | Stop the parent walk after processing a directory when any of: the directory contains `.git`, `parent === dir`, or `parent === home` (resolved). With `includeGlobal: false`, project roots only. |
| Plain multi-line YAML scalars lose continuation lines | `parseYamlSubset()` lines 121-170: non-empty `rest` ignores collected `cont`; empty `rest` followed by plain indented text (no `-` or `:`) falls through to `data[key] = ""` | Cover both plain scalar forms: (a) `description: First line` plus continuation lines folds `rest + " " + cont lines`; (b) `description:` with empty `rest` followed by plain indented text folds the collected lines. In both forms normalize whitespace to single spaces, then unquote, and never drop the skill. Block scalars `|`/`>` and list/object branches unchanged. |
| Trailing inline comments kept in values | `parseYamlSubset()` lines 168-170 via `unquote()` | For unquoted scalar values (including list items), strip from the first ` #` to end of line. Do not strip inside quoted strings or inside `|`/`>` blocks. |
| CLI does nothing when invoked via a symlinked bin | entrypoint guard line 802 compares `path.resolve(process.argv[1])` with `fileURLToPath(import.meta.url)` | Compare `fs.realpathSync` of both, falling back to `path.resolve` on error. |
| SessionStart ignores `workspacePaths` and config `stateDir` | `routeFromStdin()` lines 709-717 | cwd fallback chain: `cwd` field, then `workspacePaths[0]`, then `process.cwd()`. Pass `config: loadConfig()` to `resetSession()` so `cfg.stateDir` is honored. |
| `llmRoute()` rejects local servers without a key | line 504 requires `apiKey` | Allow empty `apiKey` when `new URL(llm.baseUrl).hostname` is `localhost` or `127.0.0.1`; still require a key for any other host. Omit the Authorization header when the key is empty. |
| OpenCode adapter handles one skill and no hints | adapters/opencode/skills-auto.js lines 76-88 | Use `result.skills` and `result.confidence`, see 5.7. |

### 5.7 OpenCode and Antigravity Adapters

`adapters/opencode/skills-auto.js`, inside the `prompt` hook:

1. Call `route(...)` as today with `format: "json"`. Swallow errors (return without touching the event).
2. If `!result?.injection`, return.
3. If `result.confidence === "medium"`: prepend `result.injection` to `event.prompt.text` exactly like the unknown-skill path. Never add hint-only skills to `event.prompt.skills`.
4. High confidence: look up `knownSkillIds(ctx)` once.
   - Every chosen skill that OpenCode knows is appended to `event.prompt.skills` as `{ id }`, without duplicates. This supports `maxSkills > 1`.
   - If some chosen skills are unknown, prepend `buildInjection(unknown, { maxChars: cfg.maxInjectChars, confidence: "high" })` to `event.prompt.text`. If all are known, prompt text is untouched.

`adapters/antigravity-native/route.mjs` stays a thin import of `bin/skills-route.mjs` `routeFromStdin({ format: "antigravity" })`. Existing `{}` fallback on missing core or thrown error is kept. Verification is a spawned run against a fixture, documented in Task 7.

### 5.8 Mini Eval Suite

- `eval/prompts.json`: 28 labeled entries `{ id, lang: "id" | "en" | "mixed" | "null", prompt, expected: "<skill id>" | null }`. Distribution: 11 Indonesian, 9 English, 4 mixed, 4 null (chitchat, unrelated coding request, short ack, punctuation only).
- `eval/fixtures/skills/<id>/SKILL.md`: 6 realistic skills (`banner-design`, `caveman`, `code-review`, `commit-message`, `refactor`, `docs-writer`) with realistic descriptions and triggers, including one large body over 9,500 chars to exercise truncation.
- `eval/run-eval.mjs`: loads config with `embedding.enabled` per mode, runs `route()` per prompt in a fresh session id with `includeGlobal: false` and `extraSkillDirs: [fixtures]`, records picked skill id (high or medium counts as predicted; hint records `predictedMode: "medium"`) and latency via `performance.now()`.
- Modes: `lexical` always. `ollama` runs only when a `POST ${baseUrl}/api/embed` probe with the configured model succeeds; otherwise the report prints `ollama: skipped (unavailable)`.
- Report per mode: `precision = correct / predicted_non_null`, `recall = correct / expected_non_null`, `falsePositiveRate = predicted_non_null_where_expected_null / expected_null_count`, `avgLatencyMs`. Optional `--json` prints the raw object. Exit code is 0 unless arguments are invalid. `npm run eval` maps to `node eval/run-eval.mjs`.

### 5.9 Module Layout

| Module | Responsibility | Owns (exports) |
| --- | --- | --- |
| `lib/config.mjs` | Defaults and config loading | `DEFAULT_CONFIG`, `loadConfig`, `mergeConfig` |
| `lib/state.mjs` | Session state and pruning | `stateFilePath`, `readState`, `writeState`, `resetSession`, `pruneState`, `sessionKey`, `promptHash` |
| `lib/discovery.mjs` | YAML subset, skill parsing, root scanning | `parseFrontmatter`, `parseSkillFile`, `discoverSkills` |
| `lib/lexical.mjs` | Tokenizing, TF-IDF index, scoring, exact match, chitchat | `tokenize`, `stem`, `buildIndex`, `scoreSkills`, `exactMatch`, `isChitchat`, `CHITCHAT_WORDS` |
| `lib/injection.mjs` | Full and hint injection, client output shapes | `buildInjection`, `formatOutput`, `escapeXmlAttr` |
| `lib/embedding.mjs` | Ollama client, vector cache, cosine, tiering | `embedTexts`, `scoreEmbedding`, `loadVectorCache`, `saveVectorCache`, `cosine`, `classifySimilarity` |
| `lib/llm.mjs` | Optional OpenAI-compatible tie-breaker | `llmRoute` |
| `bin/skills-route.mjs` | Public facade: pipeline orchestration, CLI, re-exports | all public exports listed in section 3 |

Each `lib/` file stays under 300 lines. `bin/skills-route.mjs` keeps only orchestration, CLI parsing, and re-exports.

## 6. What Is Left to the Builder

- Final `CHITCHAT_WORDS` list refinement (seed list in 5.3; add words found in eval).
- Calibrated embedding thresholds (`highThreshold`, `mediumThreshold`, margin values) after running `npm run eval` against a live Ollama with `qwen3-embedding:0.6b`. Defaults in 5.1 are starting points.
- Lexical `threshold: 2.2` verification against the eval fixture set; adjust only if eval shows measurable loss.
- README wording for the opt-in embedding setup, privacy note, and eval instructions.

## 7. Acceptance Criteria

- `npm test` passes with all pre-existing tests unmodified in their assertions plus the new tests from the plan.
- With default config and no Ollama running, routing behaves as lexical-only and adds no measurable startup cost.
- With `embedding.enabled: true` and Ollama stopped, a prompt still returns a lexical result (or none), with no thrown error and no delay beyond `embedding.timeoutMs`.
- `npm run eval` prints the four metrics for lexical and skips ollama cleanly when unavailable.
- `rg -n` for U+2014 over `docs`, `README.md`, `lib`, `bin`, `adapters`, `eval` returns no matches.
