# skills-auto

Prompt-driven skill router for OpenCode, Claude Code, and Antigravity.

When a prompt matches one of your installed skills, skills-auto injects that
skill's `SKILL.md` instructions into the turn before the model answers. When
nothing matches, it adds zero tokens. The default mode runs entirely offline
with a deterministic lexical scorer: no model download, no API key, no network
call, and zero npm dependencies. Semantic matching with a local Ollama
embedding model is opt-in.

One small Node.js core (`bin/skills-route.mjs`) does the work. Each agent
carries a thin hook or plugin adapter that calls the same core.

## How routing works

The router runs three layers before injection:

1. **Layer 0: skip.** Empty prompts, a repeat of the last injected prompt in
   the session, and short chitchat prompts such as "ok thanks" return no match
   at zero cost and never reach a scorer.
2. **Layer 1: exact match.** A skill id, skill name, or declared trigger phrase
   appearing as a whole word sequence selects that skill with high confidence,
   bypassing score thresholds. Single-word ids and names (e.g. `/caveman`)
   require a leading slash prefix, while hyphenated ids and multi-word trigger
   phrases match as whole word sequences.
3. **Layer 2: primary scorer.** The hardened lexical scorer (default) or the
   opt-in local Ollama embedding scorer ranks all discovered skills. The winner
   is checked against session state first, so a skill injected earlier in the
   session returns no match instead of leaking the runner-up. Ambiguous
   candidates are dropped unless an optional LLM tie-breaker is enabled.

On top of the layers:

- **Tiered injection.** Confidence decides how much text is added.
- **Dedupe per session.** A skill injected once per session is not injected
  again. `SessionStart` resets the session state.
- **Limits.** `maxInjectChars` defaults to `9500`, under Claude Code's
  10,000-character `additionalContext` cap. Oversized skills are truncated with
  a pointer to the full file, and every block keeps a valid closing tag.
- **Opt-out.** Skills with `disable-model-invocation: true` (or OpenCode
  metadata `opencode/autoinvoke: false`) are skipped. `disabledSkills` skips by
  id (`auto-skill-router` by default).
- **Discovery.** Scans project and global skill roots, follows symlinked skill
  folders with a cycle guard, finds flat `skills/<name>.md` files, and reads
  active Antigravity plugin skills. See `docs/ARCHITECTURE.md` for the full
  module map.

### Tiered injection

| Tier | When it applies | What gets injected | Size |
| --- | --- | --- | --- |
| high | exact match, lexical candidate above threshold, or embedding cosine at or above `highThreshold` with margin | Full skill body inside `<auto_selected_skill name="..." id="..." path="...">` with the intro sentence | Up to `maxInjectChars` (default 9,500 chars) |
| medium | embedding cosine at or above `mediumThreshold` with `mediumMargin` | Two-line `<suggested_skill ...>` hint with the file path and no body | About 2 lines |
| none | skipped, ambiguous, below threshold, already injected, or error | Nothing | 0 tokens |

## Default mode: lexical (zero config)

Cloning the repo and linking it into an agent is enough. Nothing else to
install.

- Skill folders are parsed into a TF-IDF index over name (weight 4), triggers
  (weight 3), and description (weight 1).
- Tokens use one canonical stem, so a word is never counted twice.
- Name and trigger phrase bonuses require whole word boundaries.
- A skill needs at least `minLexicalMatches` (default 2) distinct matched units
  to score above zero, which stops a single accidental shared word from
  injecting 9,500 characters of unrelated instructions.
- The top candidate must pass `threshold` (default 2.2). If the second
  candidate is within `margin` (default 1.3) of the top score, the prompt is
  treated as ambiguous.

No network, model call, API key, or config file is involved.

## Opt-in mode: local Ollama embeddings

Embedding mode matches prompts by meaning, including Indonesian to English
cross-lingual requests. It talks to a local Ollama server over
`POST /api/embed` and caches skill vectors on disk.

Prerequisite: a running Ollama instance, installed separately.

Fast path: one command probes Ollama, pulls the embedding model only when it
is missing, verifies `POST /api/embed`, and merges `embedding.enabled: true`
into `config.json` without dropping any other keys:

```bash
npm run setup
```

Flags: `--model NAME`, `--base-url URL`, `--config PATH`, `--skip-pull`, and
`--dry-run` (plans every step and writes nothing). Exit codes: `0` success,
`1` a setup step failed (probe, model, pull, embed, or config), `2` an unknown
flag or a missing flag value.

Manual path, if you prefer to run the steps yourself:

```bash
ollama pull qwen3-embedding:0.6b
```

Then enable it in `config.json` (copy `config.example.json` to `config.json`
first) or in any file pointed to by `SKILLS_AUTO_CONFIG`:

```json
{
  "embedding": {
    "enabled": true
  }
}
```

Defaults for the rest of the block: `provider` is `"ollama"`, `baseUrl` is
`"http://127.0.0.1:11434"`, `model` is `"qwen3-embedding:0.6b"`,
`highThreshold` is `0.62`, `mediumThreshold` is `0.5`, `margin` is `0.06`,
`mediumMargin` is `0.03`, `keepAlive` is `"30m"`, `timeoutMs` is `2500`, and
`fallbackToLexical` is `true`.

Behavior when enabled:

- The prompt and any missing skill descriptions are embedded in one or two
  local calls. Unchanged skills are served from the vector cache, so a typical
  prompt needs one short embed call.
- Cosine similarity is ranked across skills. High confidence injects the full
  body, medium confidence injects the 2-line hint, and everything else adds
  nothing.
- Any failure (Ollama stopped, slow past `timeoutMs`, non-2xx response,
  malformed JSON, dimension mismatch) falls back to the lexical scorer when
  `fallbackToLexical` is true, and returns no match when it is false. Failures
  never throw to the agent.
- If Ollama is unreachable, routing still works and stays fast.

**Privacy:** prompts and skill descriptions go only to the local Ollama
instance at `embedding.baseUrl`. Nothing is sent to a cloud service, and no
telemetry is collected. The vector cache lives in `~/.cache/skills-auto`
(override with `SKILLS_AUTO_CACHE_DIR` or `embedding.cacheDir`).

## Install

Node.js 20 or newer must be on `PATH`. Keep the package folder layout intact:
adapters resolve the core relative to their real path. If you move files
around, set `SKILLS_AUTO_CORE=/absolute/path/to/bin/skills-route.mjs`.

### OpenCode

Two ways to load it:

```bash
# Global local plugin (symlink into the global plugins directory)
ln -s /path/to/skills-auto/adapters/opencode/skills-auto.js ~/.config/opencode/plugins/skills-auto.js
```

Or add the package directory to `plugins` in `opencode.json(c)`:

```jsonc
{
  "plugins": ["/path/to/skills-auto"]
}
```

Verify with `opencode plugin list` (it should list `skills-auto`). The plugin
hooks the `prompt` event:

- If OpenCode already knows the matched skill id (from `ctx.skill.list()`), the
  skill is attached natively as `event.prompt.skills.push({ id })`, including
  multiple skills when `maxSkills` is greater than 1.
- If a matched skill is not known to OpenCode, its `<auto_selected_skill>`
  block is prepended to `event.prompt.text`.
- A medium-confidence hint is prepended to `event.prompt.text` and never
  attached to `event.prompt.skills`.

### Claude Code

Load the package folder as a local plugin:

```bash
claude --plugin-dir /path/to/skills-auto
```

Or add it to a local marketplace and install `skills-auto`. It registers
`SessionStart` and `UserPromptSubmit` hooks (`hooks/hooks.json`, format
`claude`) and exposes the fallback skill `skills-auto:auto-skill-router` for
clients without hooks.

### Antigravity App (Agent Plugins 1.1.0)

Add the package folder as a plugin. Antigravity detects the
`agent-plugins.org` schema in root `plugin.json` and loads root `hooks.json`
(`SessionStart` + `UserPromptSubmit`, format `portable`). Portable hooks
require Antigravity App; the CLI and IDE use the native adapter below.

### Antigravity CLI / IDE (native plugin)

Symlink or copy the native adapter into the Antigravity plugins directory:

```bash
ln -s /path/to/skills-auto/adapters/antigravity-native ~/.gemini/config/plugins/skills-auto
```

Native hooks have no `UserPromptSubmit` event. The adapter hooks `PreInvocation`
(reads `lastUserInput`) and `SessionStart`. Dedupe is keyed by `conversationId`,
so each skill is injected at most once per conversation, and repeated
`PreInvocation` calls add nothing.

## Configuration

Defaults live in `lib/config.mjs` and are mirrored in `config.example.json`.
Copy `config.example.json` to `config.json` in the package root, or point
`SKILLS_AUTO_CONFIG` at any JSON file. Invalid JSON falls back to the defaults.
Precedence is defaults, then the config file, then programmatic overrides.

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
| `llm.enabled` | `false` | Enable the optional LLM tie-breaker for ambiguous lexical candidates |
| `llm.baseUrl` | `""` | OpenAI-compatible base URL |
| `llm.model` | `""` | Tie-breaker model id |
| `llm.apiKeyEnv` | `SKILLS_AUTO_API_KEY` | Env var holding the API key; an empty key is allowed when the host is `localhost` or `127.0.0.1` |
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

Environment variables: `SKILLS_AUTO_CONFIG`, `SKILLS_AUTO_STATE_DIR`,
`SKILLS_AUTO_CACHE_DIR`, `SKILLS_AUTO_CORE`, `SKILLS_AUTO_DEBUG=1`.

## CLI

```bash
node bin/skills-route.mjs list [--cwd DIR] [--no-global]
node bin/skills-route.mjs route --prompt "bikin banner promosi" --format text
echo '{"hook_event_name":"UserPromptSubmit","session_id":"s1","cwd":"/repo","prompt":"..."}' \
  | node bin/skills-route.mjs route --stdin --format claude
node bin/skills-route.mjs reset --session s1
node bin/skills-route.mjs setup [--model NAME] [--base-url URL] [--config PATH] [--skip-pull] [--dry-run]
```

Options include `--cwd`, `--format`, `--stdin`, `--session`, `--state-dir`,
`--max-chars`, `--reset`, `--no-global`, `--debug`, and `--prompt`.

`setup` exits `0` when setup succeeded (including dry runs), `1` when a setup
step failed (probe, model, pull, embed, or config), and `2` on an unknown flag
or a missing flag value.

Formats: `text`, `json`, `claude`, `portable`, `antigravity`, `opencode`.

## Eval benchmark

`eval/` ships a small labeled benchmark: 28 prompts (11 Indonesian, 9 English,
4 mixed, 4 null) over 6 fixture skills, including one body over 9,500
characters to exercise truncation. Null entries cover chitchat, an unrelated
coding request, a short ack, and punctuation only.

```bash
npm run eval
node eval/run-eval.mjs --json
node eval/run-eval.mjs --mode lexical
```

Flags: `--json` prints the raw report object, and `--mode lexical|ollama|all`
selects the scorer (default `all`). Each prompt runs in a fresh session with an
isolated temporary state directory and `includeGlobal: false`.

Reported metrics per mode:

- `precision`: correct non-null predictions divided by all non-null predictions
- `recall`: correct non-null predictions divided by all non-null expected labels
- `falsePositiveRate`: non-null predictions where the label was null, divided
  by the number of null labels
- `avgLatencyMs`: average routing time per prompt

One observed run of `npm run eval` on the bundled 28-prompt set, with no Ollama
server running (latency varies by machine):

```text
$ npm run eval
lexical precision=1 recall=1 falsePositiveRate=0 avgLatencyMs=0.97
ollama: skipped (unavailable)
```

The lexical numbers come from the default config with no tuning. When no Ollama
server is running, the ollama mode prints `ollama: skipped (unavailable)` and
the run still exits 0. With Ollama up and the model pulled, `--mode ollama` or
the default `all` reports the same four metrics for the embedding scorer.

## Layout

```text
skills-auto/
├── bin/skills-route.mjs            # public entrypoint: pipeline, CLI, re-exports
├── lib/                            # focused internals, each under 300 lines
│   ├── config.mjs                  # defaults and config loading
│   ├── state.mjs                   # session state, atomic writes, pruning
│   ├── discovery.mjs               # YAML subset, skill parsing, root scanning
│   ├── lexical.mjs                 # tokenizer, TF-IDF index, scoring, exact match
│   ├── injection.mjs               # tiered injection and output formats
│   ├── embedding.mjs               # Ollama client, vector cache, cosine, tiering
│   ├── llm.mjs                     # optional OpenAI-compatible tie-breaker
│   └── setup.mjs                   # one-command Ollama setup
├── adapters/
│   ├── opencode/skills-auto.js     # OpenCode V2 plugin adapter
│   └── antigravity-native/         # native Antigravity plugin (CLI/IDE)
│       ├── plugin.json
│       ├── hooks.json              # PreInvocation + SessionStart
│       └── route.mjs
├── eval/
│   ├── prompts.json                # 28 labeled prompts
│   ├── run-eval.mjs                # metric runner
│   └── fixtures/skills/            # 6 fixture skills
├── docs/ARCHITECTURE.md            # module map, data flow, state and cache paths
├── skills/auto-skill-router/       # fallback meta-skill for clients without hooks
├── plugin.json                     # Agent Plugins 1.1.0 manifest (portable)
├── hooks.json                      # portable hooks: SessionStart, UserPromptSubmit
├── .claude-plugin/plugin.json      # Claude Code manifest
├── hooks/hooks.json                # Claude Code hooks: SessionStart, UserPromptSubmit
├── config.example.json             # defaults; copy to config.json to override
├── tests/                          # node:test suites
├── package.json                    # zero npm dependencies
└── LICENSE                         # MIT
```

## Tests

```bash
npm test
```

The `node:test` suites cover config and state, discovery (symlinks, cycles,
plugin roots, YAML edge cases), lexical scoring and chitchat filtering, tiered
injection and output formats, the Ollama client and vector cache, the 3-layer
routing pipeline and dedupe, the CLI through a symlinked bin, the OpenCode
adapter, and the eval benchmark (prompt set shape, metrics, doc guards).

## License

MIT. See [LICENSE](LICENSE).
