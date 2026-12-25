# Architecture

skills-auto is a zero-dependency Node.js (>= 20, ESM) skill router.
`bin/skills-route.mjs` is the single public entrypoint: it re-exports the
focused modules under `lib/`, orchestrates the routing pipeline, and serves the
CLI. Adapters stay thin and only consume the public core. Every `lib/` module
stays under 300 lines.

## Modules

| Module | Responsibility | Exports |
| --- | --- | --- |
| `lib/config.mjs` | Defaults and config loading | `DEFAULT_CONFIG`, `loadConfig`, `mergeConfig` |
| `lib/state.mjs` | Session state, atomic writes, pruning | `stateFilePath`, `readState`, `writeState`, `resetSession`, `pruneState`, `sessionKey`, `promptHash` |
| `lib/discovery.mjs` | YAML subset, skill parsing, root scanning | `parseFrontmatter`, `parseSkillFile`, `discoverSkills` |
| `lib/lexical.mjs` | Tokenizing, TF-IDF index, scoring, exact match, chitchat | `tokenize`, `stem`, `buildIndex`, `scoreSkills`, `exactMatch`, `isChitchat`, `CHITCHAT_WORDS` |
| `lib/injection.mjs` | Full and hint injection, client output shapes | `buildInjection`, `formatOutput`, `escapeXmlAttr` |
| `lib/embedding.mjs` | Ollama client, vector cache, cosine, tiering | `embedTexts`, `scoreEmbedding`, `loadVectorCache`, `saveVectorCache`, `cosine`, `classifySimilarity` |
| `lib/llm.mjs` | Optional OpenAI-compatible tie-breaker | `llmRoute` |
| `lib/setup.mjs` | One-command Ollama setup: probe, pull, embed smoke test, atomic config merge | `runSetup`, `resolveConfigPath`, `defaultRunPull` |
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
  -> tiered injection: high full body, medium two-line hint, none zero tokens
  -> formatOutput: text, json, claude, portable, antigravity, opencode
  -> adapters: OpenCode plugin, Claude Code hooks, Antigravity hooks
```

When embedding is enabled and the local Ollama call fails (refused connection,
timeout, bad response, dimension mismatch), the pipeline falls back to the
lexical scorer unless `embedding.fallbackToLexical` is false, in which case it
returns no match. Failures never throw to the caller. The lexical ambiguity
margin is always enforced; `llm.enabled` only adds the tie-breaker.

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
- Config: `SKILLS_AUTO_CONFIG`, then `config.json` in the package root, then
  built-in defaults. Invalid JSON falls back to defaults.
- Setup: `skills-route setup` writes `embedding.enabled: true`,
  `embedding.baseUrl`, and `embedding.model` into the resolved config path and
  preserves all other keys.
