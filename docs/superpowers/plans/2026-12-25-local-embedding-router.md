# Local Embedding Router & Core Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden the zero-dependency lexical router (canonical stems, word-boundary phrases, min match units, enforced margin, tiered injection, winner-first dedupe, discovery fixes) and add an opt-in local Ollama embedding scorer (`qwen3-embedding:0.6b`) with a disk vector cache, strict fail-open behavior, and a mini eval benchmark.

**Architecture:** `bin/skills-route.mjs` stays the single public entrypoint (facade, pipeline orchestration, CLI, re-exports). Internals move to focused modules under `lib/`. Default mode is lexical only; embedding mode is opt-in per config. Adapters only consume the public core.

**Tech Stack:** Node.js >= 20 (ESM, zero dependencies, node:test), Ollama local /api/embed API (optional)

**Spec:** docs/superpowers/specs/2026-12-25-local-embedding-router-design.md

## Global Constraints

- Runtime: Node.js >= 20, ESM (`.mjs`), zero npm dependencies.
- Public exports of `bin/skills-route.mjs` MUST be preserved with the same names and compatible behavior:
  `DEFAULT_CONFIG`, `tokenize`, `stem`, `parseFrontmatter`, `parseSkillFile`, `discoverSkills`, `buildIndex`, `scoreSkills`, `buildInjection`, `resetSession`, `loadConfig`, `formatOutput`, `route`, `routeFromStdin`.
- CLI subcommands MUST be preserved: `list`, `route`, `reset` (with `--cwd`, `--format`, `--stdin`, `--session`, `--state-dir`, `--max-chars`, `--reset`, `--no-global`, `--debug`, `--prompt`).
- `adapters/opencode/skills-auto.js` and `adapters/antigravity-native/route.mjs` keep working, with `bin/skills-route.mjs` as the single public entrypoint.
- Internals are split into focused modules under `lib/`, each under 300 lines. Modules are documented in `docs/ARCHITECTURE.md`.
- Never use em dashes (U+2014) in generated docs, comments, or UI copy.
- Existing tests in `tests/skills-route.test.mjs` (9 tests) and `tests/opencode-adapter.test.mjs` (2 tests), 11 existing tests total, MUST keep passing without edits to their assertions, except where a task explicitly states otherwise.

## Review Focus

Five failure modes from the spec that are easy to miss and each has an owning test:

1. Circular symlinks in skill folders causing infinite traversal or a hung `list` / `route`.
   Owning test: `tests/discovery.test.mjs` "symlink cycle terminates and still finds sibling skills" (Task 2).
2. Ollama offline, slow past `timeoutMs`, or returning wrong-dimension vectors breaking a prompt.
   Owning tests: `tests/embedding.test.mjs` "returns ok:false when Ollama is unreachable", "returns ok:false when the server exceeds timeoutMs", "returns a dimension mismatch as failure"; route level in `tests/routing.test.mjs` "embedding failure falls back to lexical" and "fallbackToLexical false returns none on embedding failure" (Tasks 5 and 6).
3. PreInvocation repeated prompt with 2 above-threshold skills leaking the runner-up into the context.
   Owning tests: `tests/routing.test.mjs` "repeated prompt with two above-threshold skills injects nothing on the second call" and "winner already injected does not fall through to runner-up on a different prompt" (Task 6).
4. Single-word incidental overlap false positives and chitchat prompts reaching the scorer.
   Owning tests: `tests/lexical.test.mjs` "single incidental term match scores zero" and "isChitchat classifies ack prompts"; route level in `tests/routing.test.mjs` "single incidental word does not inject" and "chitchat prompt injects nothing" (Tasks 3 and 6).
5. Tight `maxChars` plus quotes or angle brackets in skill name/path producing a truncated or invalid block with no closing tag.
   Owning test: `tests/injection.test.mjs` "tight maxChars with quoted skill name keeps a valid closing tag" and "high tier full block keeps existing format and escapes attributes" (Task 4).

## File Structure

Create:

| File | Single responsibility |
| --- | --- |
| `tests/config-state.test.mjs` | Pins config defaults/merge and state read/write/prune/reset (Task 1) |
| `tests/discovery.test.mjs` | Pins symlink, cycle, plugin, bounded walk, YAML fixes (Task 2) |
| `tests/lexical.test.mjs` | Pins canonical stems, units, boundaries, exact match, chitchat (Task 3) |
| `tests/injection.test.mjs` | Pins escaping, truncation, hints, output shapes (Task 4) |
| `tests/embedding.test.mjs` | Pins Ollama client, cache, cosine, classification, fail-open (Task 5) |
| `tests/routing.test.mjs` | Pins pipeline layers, dedupe, margin, LLM tie-break, CLI symlink, exports (Task 6) |
| `tests/eval.test.mjs` | Pins prompt set shape, eval metrics, doc/code guards (Task 8) |
| `lib/config.mjs` | `DEFAULT_CONFIG`, `mergeConfig`, `loadConfig` |
| `lib/state.mjs` | `sessionKey`, `stateFilePath`, `promptHash`, `readState`, `writeState`, `pruneState`, `resetSession` |
| `lib/discovery.mjs` | YAML subset parser, `parseFrontmatter`, `parseSkillFile`, `discoverSkills`, symlink/plugin/walk fixes |
| `lib/lexical.mjs` | `tokenize`, `stem`, `buildIndex`, `scoreSkills`, `exactMatch`, `isChitchat`, `CHITCHAT_WORDS` |
| `lib/injection.mjs` | `escapeXmlAttr`, `buildInjection` (full + hint), `formatOutput` |
| `lib/embedding.mjs` | `cosine`, `classifySimilarity`, `embedTexts`, vector cache, `scoreEmbedding` |
| `lib/llm.mjs` | `llmRoute` optional tie-breaker with localhost key exemption |
| `eval/prompts.json` | 28 labeled Indonesian, English, mixed, and null prompts |
| `eval/fixtures/skills/<id>/SKILL.md` | 6 realistic fixture skills, one body over 9,500 chars |
| `eval/run-eval.mjs` | Metric runner for lexical and optional ollama modes |
| `docs/ARCHITECTURE.md` | Module map and data flow |

Modify:

| File | Change |
| --- | --- |
| `bin/skills-route.mjs` | Facade: re-exports, route pipeline, CLI, realpath entrypoint guard, SessionStart fix |
| `config.example.json` | Mirror `DEFAULT_CONFIG` including `embedding` block and new keys |
| `adapters/opencode/skills-auto.js` | Multi-skill attach, unknown-skill-only injection, medium hint handling |
| `tests/opencode-adapter.test.mjs` | Keep 2 existing tests, add 3 for multi-skill and hint |
| `package.json` | Add `"eval": "node eval/run-eval.mjs"` script only |
| `README.md` | Document opt-in embedding, eval, tiered injection, privacy note |

## Tasks

### Task 1: Config & State Hardening

**Files:**
- Create: `lib/config.mjs`, `lib/state.mjs`, `tests/config-state.test.mjs`
- Modify: `config.example.json`

**Interfaces:**
- Consumes: nothing (leaf modules).
- Produces:
  - `lib/config.mjs`: `export const DEFAULT_CONFIG` (exact values from spec 5.1: `threshold: 2.2`, `margin: 1.3`, `minLexicalMatches: 2`, `maxSkills: 1`, `maxInjectChars: 9500`, `disabledSkills: ["auto-skill-router"]`, `extraSkillDirs: []`, `stateMaxAgeDays: 7`, `stateDir: ""`, `llm: {enabled: false, baseUrl: "", model: "", apiKeyEnv: "SKILLS_AUTO_API_KEY", timeoutMs: 8000}`, `embedding: {enabled: false, provider: "ollama", cacheDir: "", baseUrl: "http://127.0.0.1:11434", model: "qwen3-embedding:0.6b", highThreshold: 0.62, mediumThreshold: 0.50, margin: 0.06, mediumMargin: 0.03, keepAlive: "30m", timeoutMs: 2500, fallbackToLexical: true}`), `export function mergeConfig(base, override)`, `export function loadConfig(overrides = {})`.
  - `lib/state.mjs`: `export function sessionKey({ sessionId = "", cwd = process.cwd() } = {})`, `export function stateFilePath(stateDir, sessionKeyValue)`, `export function promptHash(prompt)`, `export function readState(file)`, `export function writeState(file, state, { stateDir, stateMaxAgeDays = 7 } = {})`, `export function pruneState(dir, { maxAgeDays = 7, now = Date.now() } = {})`, `export function resetSession({ sessionId, cwd = process.cwd(), stateDir, home = os.homedir(), config = null, env = process.env } = {})`.
  - `config.example.json`: same top-level and nested keys as `DEFAULT_CONFIG` (embedding block fully populated, `stateDir` included).

**Steps:**

- [ ] Step 1: Write `tests/config-state.test.mjs` with these tests and assertions:
  - "DEFAULT_CONFIG pins hardened defaults": assert every value listed above with `assert.equal` and `assert.deepEqual` for `disabledSkills`, `extraSkillDirs`, full `llm` and full `embedding` objects.
  - "loadConfig deep merges embedding and llm blocks": `loadConfig({ embedding: { enabled: true } }).embedding.enabled === true` and `.highThreshold === 0.62`; `loadConfig({ llm: { model: "m" } }).llm.apiKeyEnv === "SKILLS_AUTO_API_KEY"`; invalid JSON at `SKILLS_AUTO_CONFIG` still returns defaults.
  - "config.example.json matches DEFAULT_CONFIG": `JSON.parse(fs.readFileSync("config.example.json"))` deepEquals the `DEFAULT_CONFIG` shape.
  - "writeState and readState round trip": `{ injected: { a: 1 }, lastPromptHash: "h", updatedAt: 5 }` round trips; a corrupt file reads back as `{ injected: {} }`.
  - "resetSession honors config.stateDir": with `env: {}`, `resetSession({ sessionId: "s", cwd: "/tmp/x", config: { stateDir: dir } })` removes `<dir>/<sha1("s").slice(0,16)>.json`; same result with `env: { SKILLS_AUTO_STATE_DIR: other }` only when `stateDir` arg is absent.
  - "pruneState removes stale state files": write two `.json` files, `fs.utimesSync` one to 8 days ago, assert it is deleted and the fresh one remains; non-json files untouched.
- [ ] Step 2: Run `node --test tests/config-state.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND` for `../lib/config.mjs`.
- [ ] Step 3: Implement `lib/config.mjs` (deep merge only for `llm` and `embedding`, scalar keys replace) and `lib/state.mjs` (atomic temp write plus rename, mtime based prune, directory resolution order `stateDir || env.SKILLS_AUTO_STATE_DIR || config?.stateDir || os.tmpdir()/skills-auto`). Update `config.example.json`.
- [ ] Step 4: Run `node --test tests/config-state.test.mjs`. Expected: all pass. Run `npm test` and confirm the 11 existing tests still pass (bin untouched).
- [ ] Step 5: Commit: `git add lib/config.mjs lib/state.mjs tests/config-state.test.mjs config.example.json && git commit -m "feat(config): add embedding config and hardened state helpers"`

### Task 2: Discovery, YAML Parser & Plugin/Symlink Fixes

**Files:**
- Create: `lib/discovery.mjs`, `tests/discovery.test.mjs`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG` from `lib/config.mjs` (default value of the `config` parameter only).
- Produces: `export function parseFrontmatter(text)`, `export function parseSkillFile(filePath, idHint)`, `export function discoverSkills({ cwd = process.cwd(), home = os.homedir(), config = DEFAULT_CONFIG, includeGlobal = true, extraSkillDirs = [] } = {})` with the existing return shape `{ id, name, description, triggers, autoInvoke, filePath, dir, body }`.
- Internal rules (spec 5.6): `fs.statSync` follows symlinks, visited set of `fs.realpathSync(dir)` per root, depth cap 6, plugin roots `<home>/.gemini/config/plugins/*/skills` skipping `plugin.json` with `disabled: true`, parent walk stops after a dir containing `.git` or when `parent === dir` or `parent === realHome`, plain multi-line scalar folding, inline `#` comment stripping outside quotes and block scalars.

**Steps:**

- [ ] Step 1: Write `tests/discovery.test.mjs` with these tests and assertions:
  - "discovers symlinked skill directories": real skill dir outside the skills root, symlink inside the root, `discoverSkills` returns that id.
  - "symlink cycle terminates and still finds sibling skills": skills root containing a real skill `alpha` and a symlink `loop` pointing back to the skills root (and a nested `nested/loop2` pointing to the root); call returns and `ids` deepEqual `["alpha"]`. This is the circular symlink guard test (Review Focus 1).
  - "skips disabled plugin skills and includes enabled ones": home fixture with `~/.gemini/config/plugins/foo/skills/foo-skill/SKILL.md` plus `foo/plugin.json` `{"disabled": true}`, and `~/.gemini/config/plugins/bar/skills/bar-skill/SKILL.md` plus `bar/plugin.json` `{}`; ids contain `bar-skill` and not `foo-skill`; a plugin with invalid `plugin.json` counts as enabled.
  - "includeGlobal false stops at project root": home fixture with `.agents/skills/home-skill`; a parent dir with `.agents/skills/parent-skill`; a repo dir with a `.git` directory and `.claude/skills/repo-skill`; `discoverSkills({ cwd: repoDir, home, includeGlobal: false })` ids contain `repo-skill`, exclude `parent-skill` and `home-skill`.
  - "parses plain multi-line description with inline comment": frontmatter `description: Design banners for social media\n  and print # trailing note` yields `"Design banners for social media and print"`; list item `- bikin banner # trigger` yields trigger `"bikin banner"`; quoted `"a # b"` is preserved; a `|` block scalar keeps its newlines and `#` text.
  - "parses plain multi-line description after empty key": frontmatter `description:\n  First line\n  second line` (empty rest followed by plain indented text with no `-` or `:`) yields `"First line second line"` and the skill is still discovered; the same value under `description: First line\n  second line` yields the same string, so neither plain multi-line form drops the skill.
  - "preserves disable-model-invocation and trigger parsing": existing fixture values (`triggers.length === 2`, `autoInvoke === false` for `disable-model-invocation: true`, `.md` file at depth 0 uses basename as id).
- [ ] Step 2: Run `node --test tests/discovery.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND`.
- [ ] Step 3: Implement `lib/discovery.mjs` by copying `unquote`, `minIndent`, `parseYamlSubset`, `parseFrontmatter`, `normalizeList`, `statSafe`, `isFile`, `parseSkillFile`, `collectFromRoot`, `expandHome`, `discoverSkills` out of `bin/skills-route.mjs` (baseline lines 87-351) and applying the five fixes from spec 5.6. Do not edit `bin/skills-route.mjs` in this task; it is rewired in Task 6.
- [ ] Step 4: Run `node --test tests/discovery.test.mjs`. Expected: all pass, and the cycle test finishes in under 1 second (no hang). Run `npm test` and confirm existing tests still pass.
- [ ] Step 5: Commit: `git add lib/discovery.mjs tests/discovery.test.mjs && git commit -m "fix(discovery): follow symlinks safely, scan active plugin skills, bound walk, fix yaml subset"`

### Task 3: Hardened Lexical Scorer, Exact Match & Chitchat Filter

**Files:**
- Create: `lib/lexical.mjs`, `tests/lexical.test.mjs`

**Interfaces:**
- Consumes: nothing from other modules.
- Produces: `export const CHITCHAT_WORDS` (Set, seed list from spec 5.3), `export function tokenize(text)` (identical signature and behavior to baseline lines 55-71, STOPWORDS moved here), `export function stem(word)` (baseline lines 73-80), `export function buildIndex(skills)` (canonical `stem(token)` terms only, weights name 4, description 1, triggers 3 as before), `export function scoreSkills(prompt, index, { minLexicalMatches = 2 } = {})` returning `[{ skill, score, matched }]` sorted by score desc then id asc, `export function exactMatch(skills, prompt)` returning `{ skill, kind }` with `kind: "id" | "name" | "trigger"`, or `null`, `export function isChitchat(prompt)` returning boolean.
- Rules (spec 5.3 Layer 2 lexical): no `variants()` double counting, word-boundary phrase bonuses (`+4` name phrase, `+2.5` per trigger phrase, at most once per phrase), `units = distinctMatchedTerms + namePhraseHit + triggerHits`, `units < minLexicalMatches` forces `score` to `0`.

**Steps:**

- [ ] Step 1: Write `tests/lexical.test.mjs` with these tests and assertions (fixture helper builds minimal skill objects `{ id, name, description, triggers: [], body: "" }`):
  - "canonical stems eliminate double counting": skill with `description: "banners"`, `scoreSkills("banners", buildIndex([skill]))[0].matched` deepEqual `["banner"]` (one entry, not both raw and stemmed).
  - "single incidental term match scores zero": skill `banner-design` with description `"Design banners for social media and print"`, no triggers: `scoreSkills("design something else entirely", index)[0].score === 0`; `scoreSkills("design banner", index)[0].score > 0`. This is Review Focus 4 at unit level.
  - "minLexicalMatches option overrides default": same prompt with `{ minLexicalMatches: 1 }` yields a score `> 0`.
  - "phrase bonuses require word boundaries": with trigger `"bikin banner"`, `scoreSkills("tolong bikin banner", idx)[0].score - scoreSkills("tolong bikin banners", idx)[0].score` is `2.5` (toBeCloseTo 5 decimals); with name `banner-design` and empty triggers, the difference between prompt `"banner design"` and `"banner designed"` is `4`.
  - "exactMatch handles slash ids and word boundaries": fixture `banner-design` triggers `["bikin banner"]`: `"/banner-design promosi"` -> kind `"id"`; `"pakai skill banner-design ya"` -> kind `"id"`; `"re-banner-designx"` -> `null`; `"tolong bikin banner"` -> kind `"trigger"`; `"bikin banners"` -> `null`.
  - "isChitchat classifies ack prompts": `"ok thanks"`, `"oke lanjut"`, `"sip"`, `"hello there"`, `""` -> true; `"bikin banner"`, `"ok tapi bikin banner"` -> false.
  - "scoreSkills preserves return shape and sort": every item has `skill`, numeric `score`, array `matched`; equal scores sort by ascending `skill.id`.
- [ ] Step 2: Run `node --test tests/lexical.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND`.
- [ ] Step 3: Implement `lib/lexical.mjs` (port `STOPWORDS`, `tokenize`, `stem` from baseline lines 32-80; keep hyphen compound and parts behavior in `tokenize`; stem only once per term in index and query; escape regex for word-boundary checks with `(^|[^a-z0-9_-])` and `([^a-z0-9_-]|$)`). Do not edit `bin/skills-route.mjs` in this task.
- [ ] Step 4: Run `node --test tests/lexical.test.mjs`. Expected: all pass. Run `node -e` sanity check that `tokenize("bikin banner promosi")` still equals `["bikin", "banner", "promosi"]`. Run `npm test` and confirm existing tests still pass.
- [ ] Step 5: Commit: `git add lib/lexical.mjs tests/lexical.test.mjs && git commit -m "feat(lexical): canonical terms, min match units, boundary phrases, exact match, chitchat filter"`

### Task 4: Tiered Injection (Full + Hint) & Output Formatting

**Files:**
- Create: `lib/injection.mjs`, `tests/injection.test.mjs`

**Interfaces:**
- Consumes: nothing from other modules.
- Produces: `export function escapeXmlAttr(value)` (`&`, `"`, `<`, `>`), `export function buildInjection(skills, { maxChars = 9500, confidence = "high" } = {})`, `export function formatOutput(format, { skills = [], injection = "", scores = null } = {})` with the exact baseline shapes (bin lines 550-589), including the exact empty json string `{"skill":null,"skills":[],"injection":"","scores":[]}`.
- Rules (spec 5.5): high blocks keep the baseline open/intro/close text with escaped attributes and no trailing `.slice(0, maxChars)`; medium returns exactly two lines (`<suggested_skill ...>` line then the instruction plus `</suggested_skill>` line); no partial tags ever; `out.length <= maxChars` always.

**Steps:**

- [ ] Step 1: Write `tests/injection.test.mjs` with these tests and assertions:
  - "high tier full block keeps existing format and escapes attributes": skill `{ id: "q", name: "a\"b<c>", filePath: "/tmp/x&y/SKILL.md", body: "Body" }`; assert output includes `<auto_selected_skill name="a&quot;b&lt;c&gt;" id="q" path="/tmp/x&amp;y/SKILL.md">`, includes the baseline intro sentence, ends with `</auto_selected_skill>`. This is Review Focus 5 (escaping half).
  - "tight maxChars with quoted skill name keeps a valid closing tag": skill `{ id: "big", name: "big \"quoted\" skill", filePath: "/tmp/big q/SKILL.md", body: "x".repeat(5000) }`, `maxChars: 700`; assert `out.length <= 700`, `out.endsWith("</auto_selected_skill>")`, `/Truncated to fit the context limit/` matches, `/\/tmp\/big q\/SKILL\.md/` matches, and occurrences of `<auto_selected_skill` equal occurrences of `</auto_selected_skill>`. This is Review Focus 5 (truncation half).
  - "drops skills that cannot fit without partial block": same skill with `maxChars: 200` returns `""`; with two skills where only the first fits, output contains exactly one open and one close tag.
  - "medium tier returns a two-line hint with no body": `buildInjection({ id: "banner-design", name: "banner-design", filePath: "/tmp/banner/SKILL.md", body: "Body" }, { confidence: "medium" })` split on `\n` has length 2; line 1 matches `/^<suggested_skill name="banner-design" id="banner-design" path="\/tmp\/banner\/SKILL\.md">$/`; line 2 equals `Possible match for the current request. Read this skill file only if it is relevant; otherwise ignore this hint.</suggested_skill>`; output does not contain `"Body"`.
  - "medium hints respect maxChars": `maxChars: 100` returns `""`.
  - "formatOutput emits each client shape": claude, portable, antigravity, opencode, json, text exactly as baseline; `formatOutput("json", {})` equals `{"skill":null,"skills":[],"injection":"","scores":[]}` with no extra keys.
- [ ] Step 2: Run `node --test tests/injection.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND`.
- [ ] Step 3: Implement `lib/injection.mjs` by copying `buildInjection` and `formatOutput` from baseline bin lines 411-442 and 550-589, adding escaping, the `confidence` option, per-block budget accounting on escaped lengths, and removing the final `.slice(0, maxChars)`.
- [ ] Step 4: Run `node --test tests/injection.test.mjs`. Expected: all pass. Run `npm test` and confirm existing `tests/skills-route.test.mjs` buildInjection truncation test still passes (bin untouched).
- [ ] Step 5: Commit: `git add lib/injection.mjs tests/injection.test.mjs && git commit -m "feat(injection): escaped full blocks, safe truncation, medium hints, shared output formatting"`

### Task 5: Local Ollama Embedding Scorer & Disk Vector Cache

**Files:**
- Create: `lib/embedding.mjs`, `tests/embedding.test.mjs`

**Interfaces:**
- Consumes: nothing from other modules (plain skill objects in, ranked results out).
- Produces:
  - `export function cosine(a, b)` -> finite number, `0` when either vector has zero norm.
  - `export function classifySimilarity(ranked, embedding)` -> `"high" | "medium" | "none"` using spec 5.3 thresholds and margins.
  - `export function skillContentHash(skill)` (16 hex chars, `sha1(name + "\n" + description + "\n" + triggers.join("\n")).slice(0, 16)`) and `export function skillVectorText(skill)` (`name + "\n" + description + "\n" + triggers.join(", ")`).
  - `export function vectorCachePath({ embedding, env = process.env })` -> `<SKILLS_AUTO_CACHE_DIR or embedding.cacheDir or ~/.cache/skills-auto>/embeddings-<sha1(model).slice(0,16)>.json`.
  - `export function loadVectorCache(file)` -> `{ model, dim, entries } | null`, `export function saveVectorCache(file, { model, dim, entries })` (atomic temp plus rename, drops entries not in the current skill set).
  - `export async function embedTexts({ texts, embedding, fetchImpl = fetch })` -> `{ ok: true, vectors } | { ok: false, reason }` with `reason` in `"timeout" | "network" | "http-<status>" | "bad-response" | "dimension-mismatch"`. POST `${baseUrl}/api/embed` body `{ model, input: texts, keep_alive: embedding.keepAlive }`, abort at `embedding.timeoutMs`.
  - `export async function scoreEmbedding({ prompt, skills, embedding, env = process.env, fetchImpl = fetch })` -> `{ ok: true, ranked: [{ skill, score }], confidence, cacheFile } | { ok: false, reason }`. Order of network calls: embed prompt first (1 call), then embed missing skill docs in one batch (1 call, skipped entirely on cache hit).
- Rules (spec 5.3 embedding): any transport, timeout, HTTP, shape, non-finite, or dimension failure returns `ok: false`, never throws.

**Steps:**

- [ ] Step 1: Write `tests/embedding.test.mjs` using `node:http` servers on `127.0.0.1:0` with `embedding.cacheDir` set to a fresh temp dir and `embedding.fallbackToLexical` irrelevant at this level:
  - "classifySimilarity applies thresholds and margins": `[{score:0.70},{score:0.55}]` -> `"high"`; `[{score:0.62},{score:0.58}]` -> `"medium"`; `[{score:0.52},{score:0.50}]` -> `"none"`; `[{score:0.49}]` -> `"none"`; `[{score:0.50}]` -> `"medium"`; `[{score:0.70}]` -> `"high"`.
  - "caches skill vectors on disk and reuses them": deterministic 4-dim vectors; first `scoreEmbedding` logs 2 server requests (prompt, skill batch), second run logs 1 more (prompt only); cache file exists at the expected `embeddings-<hash16>.json` path and parseable with `dim: 4`.
  - "writes cache atomically and drops unknown entries": pre-seed cache with an extra stale skill hash; after `scoreEmbedding`, cache entries keys equal the current skill hashes only; no `.tmp` file left behind.
  - "returns a dimension mismatch as failure": server returns prompt vector of length 3 while skill vectors have length 4 -> `{ ok: false, reason: "dimension-mismatch" }`. Review Focus 2.
  - "returns ok:false when Ollama is unreachable": start a server, capture its port, close it, call with `timeoutMs: 500` -> `ok: false`, `reason: "network"`. Review Focus 2.
  - "returns ok:false when the server exceeds timeoutMs": server accepts and never replies, `timeoutMs: 150` -> `ok: false`, `reason: "timeout"`, elapsed `< 1500` ms. Review Focus 2.
  - "invalid model response is rejected": server returns `{ embeddings: [] }`, or `{ embeddings: [["a"]] }`, or HTTP 500 -> `ok: false` with `"bad-response"` or `"http-500"`. Review Focus 2.
  - "cache directory honors SKILLS_AUTO_CACHE_DIR": `vectorCachePath` uses `env.SKILLS_AUTO_CACHE_DIR` over `embedding.cacheDir`, falls back to `embedding.cacheDir` when it is non-empty, and ends with `embeddings-<sha1(model).slice(0,16)>.json`.
- [ ] Step 2: Run `node --test tests/embedding.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND`.
- [ ] Step 3: Implement `lib/embedding.mjs` per the interfaces above. Use `AbortController` plus `setTimeout` cleared in `finally`; validate every vector with `Array.isArray`, `length === dim`, `Number.isFinite`; write the cache only after a successful batch embed; swallow all cache IO errors.
- [ ] Step 4: Run `node --test tests/embedding.test.mjs`. Expected: all pass with no open handles and total runtime under 5 seconds. Run `npm test` and confirm existing tests still pass.
- [ ] Step 5: Commit: `git add lib/embedding.mjs tests/embedding.test.mjs && git commit -m "feat(embedding): ollama embed client, disk vector cache, similarity tiering, fail-open errors"`

### Task 6: Orchestrator Facade, Winner-First Dedupe, CLI Symlink Fix & Optional Local LLM

**Files:**
- Create: `lib/llm.mjs`, `tests/routing.test.mjs`
- Modify: `bin/skills-route.mjs` (full facade rewrite)

**Interfaces:**
- Consumes: `DEFAULT_CONFIG`, `loadConfig` from `lib/config.mjs`; state helpers from `lib/state.mjs`; `discoverSkills` from `lib/discovery.mjs`; `buildIndex`, `scoreSkills`, `exactMatch`, `isChitchat`, `tokenize` from `lib/lexical.mjs`; `buildInjection`, `formatOutput` from `lib/injection.mjs`; `scoreEmbedding` from `lib/embedding.mjs`; `llmRoute` from `lib/llm.mjs`.
- Produces:
  - `bin/skills-route.mjs` re-exports all 14 public names from spec section 3 plus `route`, `routeFromStdin` implemented locally. `route(opts)` return adds `confidence: "high" | "medium" | "none"` and `layer: "skip" | "exact" | "embedding" | "lexical"`; existing fields unchanged. `formatOutput` json key set unchanged.
  - `lib/llm.mjs`: `export async function llmRoute({ prompt, candidates, llm, env = process.env, fetchImpl = fetch })` returning `{ skill } | null | undefined` as baseline lines 502-548, with the localhost/127.0.0.1 key exemption and no Authorization header when the key is empty.
  - CLI: entrypoint guard compares `fs.realpathSync` of `process.argv[1]` and `fileURLToPath(import.meta.url)` with a `path.resolve` fallback. `SessionStart` cwd fallback chain `cwd` field -> `workspacePaths[0]` -> `process.cwd()`, and passes `config: loadConfig()` to `resetSession`.
- Pipeline (spec 5.3, 5.4): Layer 0 empty prompt, `state.lastPromptHash`, `isChitchat`; Layer 1 `exactMatch` bypassing thresholds; Layer 2 embedding when `embedding.enabled` (fail-open to lexical when `fallbackToLexical`, else none with `layer: "embedding"`) or lexical otherwise; winner-first dedupe on `state.injected` before tier evaluation; margin check always enforced (`llm.enabled` gates only the tie-breaker).

**Steps:**

- [ ] Step 1: Write `tests/routing.test.mjs`. Fixture: temp home plus `extraSkillDirs` with `banner-design` (description "Design banners for social media and print", triggers `["bikin banner"]`) and `banner-copy` (description "Write short promotional copy for social media ads", triggers `["tulis caption"]`), config derived from `loadConfig({...})` with `includeGlobal: false`, `stateDir` per test, `llm.enabled: false`, `embedding.enabled: false`. Pin these tests:
  - "public exports preserved and thresholds pinned": import the bin module; assert all 14 names are defined with expected `typeof`; `DEFAULT_CONFIG.threshold === 2.2`; `DEFAULT_CONFIG.margin === 1.3`; `DEFAULT_CONFIG.minLexicalMatches === 2`.
  - "exact match prompt injects high confidence without threshold": config `threshold: 999`; prompt `"pakai /banner-design untuk ini"` -> `skill.id === "banner-design"`, `confidence === "high"`, `layer === "exact"`, injection starts with `<auto_selected_skill name="banner-design"`.
  - "empty prompt returns none": prompt `"   "` -> `{ skill: null, injection: "", confidence: "none", layer: "skip" }`.
  - "chitchat prompt injects nothing": with embedding enabled and a counting HTTP server, prompts `"ok thanks"` and `"lanjut"` return `confidence: "none"`, `layer: "skip"`, and the server request count stays `0`. Review Focus 4.
  - "single incidental word does not inject": prompt `"design a database schema migration"` against a fixture where only one term overlaps -> `skill: null`, `injection: ""`. Review Focus 4.
  - "ambiguous lexical candidates with llm disabled return none": config `margin: 1.3`, low threshold, two skills crafted to score within the margin for the same prompt -> `skill: null`, `layer: "lexical"`, no injection.
  - "repeated prompt with two above-threshold skills injects nothing on the second call": config `maxSkills: 1`, both skills above threshold, first skill outside the margin so call #1 injects ONLY `banner-design` (leaving `banner-copy` above threshold and un-injected); call `route` twice with the same session and prompt: first returns `banner-design` high; second returns `skill: null`, `injection: ""`, `confidence: "none"`, `layer: "skip"`, and `JSON.parse(second.output).skills` deepEqual `[]` (no `banner-copy` anywhere in `second.output`, proving it does not leak as a runner-up). Review Focus 3.
  - "winner already injected does not fall through to runner-up on a different prompt": first prompt ranks `banner-copy` first, second prompt ranks `banner-copy` first and `banner-design` second (both above threshold, non-ambiguous): second call returns `skill: null`, `injection: ""`, `layer !== "skip"`, and the persisted state JSON has no `banner-design` key in `injected`. Review Focus 3.
  - "embedding failure falls back to lexical": embedding enabled with `baseUrl` on a closed port, `fallbackToLexical: true`, `timeoutMs: 400`; lexical prompt `"bikin banner promosi"` returns `banner-design` with `layer: "lexical"`, elapsed `< 2500` ms, no thrown error. Review Focus 2.
  - "fallbackToLexical false returns none on embedding failure": same setup with `fallbackToLexical: false` -> `skill: null`, `injection: ""`, `layer: "embedding"`. Review Focus 2.
  - "embedding medium tier injects a hint and records dedupe": fake `/api/embed` server returns prompt vector cosine 0.55 with `banner-design` and 0.10 with `banner-copy` -> `confidence: "medium"`, `layer: "embedding"`, injection matches `/^<suggested_skill name="banner-design"/` and ends with `</suggested_skill>`, injection does not contain the skill body; second identical prompt returns `skill: null`, `injection: ""`, `layer: "skip"`.
  - "embedding high tier wins over lexical": server returns the skill vector itself -> `confidence: "high"`, `layer: "embedding"`, full `<auto_selected_skill` block.
  - "ambiguous candidates with local llm tie-breaker and no api key": `llm.enabled: true`, `baseUrl: "http://127.0.0.1:<mockPort>"`, `model: "mock"`, `apiKeyEnv: "SKILLS_AUTO_TEST_UNSET_KEY"` (unset); mock returns `{"skill":"banner-copy"}` -> result `banner-copy`; captured request has no `authorization` header. A second run with `baseUrl: "http://example.invalid"` and no key returns `skill: null` without any request attempt.
  - "SessionStart resets state using workspacePaths": stdin capture helper like tests/skills-route.test.mjs:178-232; first prompt injects, then `{ hook_event_name: "SessionStart", session_id: "ag-1", workspacePaths: [root] }` writes `""`, then the same prompt injects again. Assert SessionStart `cwd` resolves from `workspacePaths[0]` by using a distinct state path under `cfg.stateDir`.
  - "list and route CLI work when invoked through a symlinked bin": create `tmp/link/skills-route` symlink to the real `bin/skills-route.mjs`; `execFileSync(process.execPath, [link, "list", "--cwd", root, "--no-global"], { env: { ...process.env, SKILLS_AUTO_CONFIG: configPath, HOME: root } })` stdout includes `banner-design`; `route --prompt "bikin banner promosi" --format json --cwd root --no-global --state-dir <tmp>` prints JSON with `skill: "banner-design"` and keys deepEqual `["skill", "skills", "injection", "scores"]`.
  - "state pruning runs on write": pre-create a stale state file in `stateDir`, perform an injection, assert the stale file was removed and the current state file contains `lastPromptHash`.
- [ ] Step 2: Run `node --test tests/routing.test.mjs`. Expected: fails on import of new exports and on the changed pipeline behavior.
- [ ] Step 3: Implement `lib/llm.mjs` (copy baseline lines 502-548, add key exemption and optional header) and rewrite `bin/skills-route.mjs` as the facade: imports, re-exports (`export { ... } from "../lib/..."`), `route`, `pickInputField`, `parseArgv`, `routeFromStdin`, `main`, realpath entrypoint guard. Keep all CLI flags and all debug stderr output (extend debug line with `layer` and `confidence`). Keep `bin/skills-route.mjs` free of copied module logic.
- [ ] Step 4: Run `node --test tests/routing.test.mjs`, then `npm test`. Expected: all new tests pass and all 11 existing tests pass unmodified (notably tests/skills-route.test.mjs:105 exact empty json string, :165-176 injection truncation, :178-232 stdin flow, :234-239 config merge).
- [ ] Step 5: Commit: `git add lib/llm.mjs bin/skills-route.mjs tests/routing.test.mjs && git commit -m "feat(router): 3-layer pipeline, winner-first dedupe, local llm exemption, symlink-safe cli, facade re-exports"`

### Task 7: OpenCode Adapter Multi-Skill + Hint Support & Antigravity Native Verification

**Files:**
- Modify: `adapters/opencode/skills-auto.js`, `tests/opencode-adapter.test.mjs`

**Interfaces:**
- Consumes: `route`, `buildInjection`, `loadConfig` from the public core (`bin/skills-route.mjs`); route result fields `skills`, `skill`, `injection`, `confidence`.
- Produces: plugin `prompt` hook that (spec 5.7): returns early when `!result?.injection`; on `confidence === "medium"` prepends `result.injection` to `event.prompt.text` and never touches `event.prompt.skills`; on high attaches every known chosen skill id as `{ id }` without duplicates; when any chosen skill is unknown, prepends `buildInjection(unknown, { maxChars: cfg.maxInjectChars, confidence: "high" })` to `event.prompt.text` and leaves the prompt text untouched when all are known.
- `adapters/antigravity-native/route.mjs` is NOT modified. Verification is a spawned run.

**Steps:**

- [ ] Step 1: Append 3 tests to `tests/opencode-adapter.test.mjs` (keep the 2 existing tests untouched):
  - "opencode adapter attaches all known skills when maxSkills is 2": fixture with `banner-design` and `banner-copy` skills, config file (`SKILLS_AUTO_CONFIG`) containing `extraSkillDirs`, `maxSkills: 2`, `includeGlobal` via `HOME` fixture, state dir isolated; `knownIds = ["banner-design", "banner-copy"]`; prompt strongly matching both above threshold and outside margin -> `event.prompt.skills` deepEqual `[{ id: "banner-design" }, { id: "banner-copy" }]` and `event.prompt.text` unchanged.
  - "opencode adapter injects only unknown skills' blocks when mixed": same fixture, `knownIds = ["banner-design"]` -> `event.prompt.skills` deepEqual `[{ id: "banner-design" }]`; `event.prompt.text` starts with `<auto_selected_skill name="banner-copy"`, does not contain `name="banner-design"`, and ends with the original prompt.
  - "opencode adapter prepends medium hint without attaching skill": local `node:http` fake `/api/embed` server, config with `embedding: { enabled: true, baseUrl: "http://127.0.0.1:<port>", model: "test-embed", cacheDir: "<fixture cache dir>" }`, prompt vector cosine 0.55 with `banner-design`; `knownIds = ["banner-design"]` -> `event.prompt.skills` is `undefined`; `event.prompt.text` matches `/^<suggested_skill name="banner-design"/` and ends with the original prompt.
  - Helper note: the existing `setupContext` and fixture functions stay as they are; add a small `writeConfig(root, obj)` helper.
- [ ] Step 2: Run `node --test tests/opencode-adapter.test.mjs`. Expected: the 3 new tests fail (second skill missing, hint not prepended); the 2 existing tests still pass.
- [ ] Step 3: Update `adapters/opencode/skills-auto.js` per spec 5.7. Import `buildInjection` and `loadConfig` from the same loaded core module, keep `findCore()` realpath behavior and the `try/catch` around `route`.
- [ ] Step 4: Run `node --test tests/opencode-adapter.test.mjs`. Expected: all 5 pass. Run `npm test`: all pass.
- [ ] Step 5: Manual Antigravity native verification (no file change):
  - Build a temp config with `extraSkillDirs` pointing at the opencode fixture skills and a temp `stateDir`.
  - `printf '%s' '{"hook_event_name":"UserPromptSubmit","session_id":"ag-1","cwd":"<fixture>","prompt":"bikin banner promosi untuk instagram"}' | SKILLS_AUTO_CONFIG=<cfg> node adapters/antigravity-native/route.mjs` prints JSON with `injectSteps[0].systemMessage.metadata.skills` deepEqual `["banner-design"]` and a system message containing `<auto_selected_skill name="banner-design"`.
  - Repeating the same stdin command prints `{}` (Layer 0 `lastPromptHash` + dedupe).
  - `printf '%s' 'not json' | node adapters/antigravity-native/route.mjs` prints `{}`.
- [ ] Step 6: Commit: `git add adapters/opencode/skills-auto.js tests/opencode-adapter.test.mjs && git commit -m "feat(opencode-adapter): support multiple skills and medium hints"`

### Task 8: Mini Eval Benchmark, Architecture Index & README Update

**Files:**
- Create: `eval/prompts.json`, `eval/fixtures/skills/banner-design/SKILL.md`, `eval/fixtures/skills/caveman/SKILL.md`, `eval/fixtures/skills/code-review/SKILL.md`, `eval/fixtures/skills/commit-message/SKILL.md`, `eval/fixtures/skills/refactor/SKILL.md`, `eval/fixtures/skills/docs-writer/SKILL.md`, `eval/run-eval.mjs`, `tests/eval.test.mjs`, `docs/ARCHITECTURE.md`
- Modify: `package.json` (add `"eval": "node eval/run-eval.mjs"` to `scripts`), `README.md`

**Interfaces:**
- Consumes: `route`, `loadConfig` from `bin/skills-route.mjs`; `DEFAULT_CONFIG` defaults for the ollama probe.
- Produces:
  - `eval/prompts.json`: 28 objects `{ id, lang, prompt, expected }`, unique `id`, `lang` counts `{ id: 11, en: 9, mixed: 4, null: 4 }`, every non-null `expected` is one of the 6 fixture skill ids, null entries cover chitchat, unrelated coding request, short ack, and punctuation only.
  - `eval/run-eval.mjs`: CLI flags `--json` and `--mode lexical|ollama|all` (default `all`). Runs each prompt with a fresh session id, `includeGlobal: false`, `extraSkillDirs: [eval/fixtures/skills]`, isolated temp `stateDir`. Outputs human lines `lexical precision=<n> recall=<n> falsePositiveRate=<n> avgLatencyMs=<n>` (and `ollama ...` or `ollama: skipped (unavailable)`). `--json` prints `{ lexical: { precision, recall, falsePositiveRate, avgLatencyMs, predicted, correct }, ollama: { skipped: true } | { precision, recall, falsePositiveRate, avgLatencyMs } }`. Exit code 0 unless an unknown flag is passed (then 2).
  - `docs/ARCHITECTURE.md`: module table (module, responsibility, exports) matching spec 5.9 plus one data-flow paragraph (prompt -> Layer 0/1/2 -> dedupe -> tiered injection -> format -> adapters) and the state/cache file locations.
- Rules (spec 5.8): predicted non-null includes high and medium; metrics computed per spec 5.8; ollama probe is `POST ${baseUrl}/api/embed` with the configured model and a short timeout, failure prints skipped and never fails the run.

**Steps:**

- [ ] Step 1: Write `tests/eval.test.mjs` with these tests and assertions:
  - "eval prompt set is well formed": 28 entries, unique ids, lang counts deepEqual `{ id: 11, en: 9, mixed: 4, null: 4 }`, every non-null `expected` exists in `eval/fixtures/skills`, all `lang === "null"` entries have `expected === null`, at least 2 non-null entries per skill id.
  - "fixtures include an oversized skill": at least one fixture `SKILL.md` body length `> 9500`.
  - "run-eval reports lexical metrics": `execFileSync(process.execPath, ["eval/run-eval.mjs", "--json", "--mode", "lexical"])`; parsed JSON `lexical.precision >= 0.75`, `lexical.recall >= 0.6`, `lexical.falsePositiveRate <= 0.25`, `avgLatencyMs` is a number `>= 0`.
  - "run-eval reports skipped ollama when no server is running": write a temp config via `SKILLS_AUTO_CONFIG` whose `embedding.baseUrl` points at a closed port; JSON has `ollama.skipped === true`; human mode stdout matches `/ollama: skipped \(unavailable\)/`.
  - "unknown flag exits with code 2": `spawnSync` with `["--nope"]` status `2`.
  - "no em dashes in generated docs and source": walk `docs`, `README.md`, `lib`, `bin`, `adapters`, `eval` (skip `node_modules`, binary, fixtures only if needed) and assert no file content includes `String.fromCharCode(0x2014)`.
  - "lib modules stay under 300 lines": every `lib/*.mjs` file has fewer than 300 lines.
  - "ARCHITECTURE.md lists every lib module": content includes each of `config.mjs`, `state.mjs`, `discovery.mjs`, `lexical.mjs`, `injection.mjs`, `embedding.mjs`, `llm.mjs`.
- [ ] Step 2: Run `node --test tests/eval.test.mjs`. Expected: fails because `eval/prompts.json` and `eval/run-eval.mjs` are missing.
- [ ] Step 3: Implement the 6 fixture skills (realistic names, descriptions, triggers; `docs-writer` body over 9,500 chars), `eval/prompts.json`, `eval/run-eval.mjs`, `docs/ARCHITECTURE.md`; add the `eval` script to `package.json`. Update `README.md`: default lexical mode, opt-in embedding setup (Ollama install assumed, `ollama pull qwen3-embedding:0.6b`, config snippet with `embedding.enabled: true`, ports, privacy note that prompts go only to the local Ollama instance), tiered injection table (high full, medium hint, none 0 tokens), `npm run eval` instructions. Keep README text free of em dashes.
- [ ] Step 4: Run `node --test tests/eval.test.mjs`. Expected: all pass on lexical; adjust only eval fixture descriptions or prompt labels if a threshold assertion fails, never loosen the pinned bounds without updating the spec. Run `npm run eval` and confirm the human output shows all four metrics plus `ollama: skipped (unavailable)` in a no-Ollama environment. Run `npm test`: all files pass.
- [ ] Step 5: Commit: `git add eval tests/eval.test.mjs package.json docs/ARCHITECTURE.md README.md && git commit -m "feat(eval): mini benchmark suite, architecture index, readme for local embedding mode"`

## Final Verification After All Tasks

- [ ] `npm test` passes with all test files: config-state, discovery, lexical, injection, embedding, routing, skills-route (9 existing), opencode-adapter (5), eval.
- [ ] `npm run eval` prints classification metrics and skips ollama cleanly when unavailable.
- [ ] `node bin/skills-route.mjs list --no-global --cwd .` runs through a symlinked bin and lists skills.
- [ ] `git grep -n "$(printf '\u2014')" -- docs README.md lib bin adapters eval` returns nothing.
- [ ] `git status --short` shows no unintended files (no settings, env, or unrelated code changes).
