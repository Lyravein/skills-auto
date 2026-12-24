# skills-auto

Prompt-driven automatic skill router for OpenCode, Claude Code, and Antigravity.

When a prompt matches one of your installed skills, skills-auto injects that skill's full `SKILL.md` body into the turn before the model answers. When nothing matches, it adds zero tokens. One small Node core does the work; each agent only carries a thin hook adapter.

## How it works

- **Discovery**: scans project and global skill roots (`.opencode/skills`, `.claude/skills`, `.agents/skills`, `.agent/skills`, `~/.config/opencode/skills`, `~/.gemini/config/skills`, `~/.gemini/antigravity*/skills`, plus `extraSkillDirs`). Supports both `skills/<name>/SKILL.md` and flat `skills/<name>.md`.
- **Selection**: local deterministic scoring (TF-IDF over name, description, and `triggers`, plus phrase boosts for name and triggers). No network, no API key, no extra model call by default.
- **Injection**: the selected skill's body is injected whole, wrapped in `<auto_selected_skill name="..." id="..." path="...">`. Frontmatter is stripped; `references/`, `scripts/`, and `assets/` are not inlined, the skill tells the model to read them on demand.
- **Dedupe per session**: a skill injected once in a session is not injected again. `SessionStart` resets the session state.
- **Limits**: `maxInjectChars` (default `9500`, under Claude Code's 10,000-character `additionalContext` cap). Oversized skills are truncated with a pointer to the full file.
- **Opt-out**: skills with `disable-model-invocation: true` (or OpenCode metadata `opencode/autoinvoke: false`) are skipped. `disabledSkills` skips by id (`auto-skill-router` by default).
- **Optional LLM tie-breaker**: disabled by default. If enabled with an OpenAI-compatible endpoint, it is only called when the top two deterministic scores are close.

## Layout

```text
skills-auto/
├── bin/skills-route.mjs             # shared core + CLI
├── config.example.json              # copy to config.json to override defaults
├── LICENSE                          # MIT
├── plugin.json                      # Agent Plugins 1.1.0 manifest (portable)
├── hooks.json                       # portable hooks: SessionStart, UserPromptSubmit
├── .claude-plugin/plugin.json       # Claude Code manifest
├── hooks/hooks.json                 # Claude Code hooks: SessionStart, UserPromptSubmit
├── skills/auto-skill-router/        # fallback meta-skill for clients without hooks
├── adapters/
│   ├── opencode/skills-auto.js      # OpenCode V2 plugin adapter
│   └── antigravity-native/          # native Antigravity plugin (CLI/IDE)
│       ├── plugin.json
│       ├── hooks.json               # PreInvocation + SessionStart
│       └── route.mjs
└── tests/                           # node:test suite
```

## Install

Keep the package folder layout intact after installing: adapters resolve the core via their real path. Set `SKILLS_AUTO_CORE=/absolute/path/to/bin/skills-route.mjs` if you move files around. `node` (20+) must be on `PATH`.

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

Verify with `opencode plugin list` (it should list `skills-auto`). The plugin hooks `session.prompt`:

- If OpenCode already knows the matched skill id (from `ctx.skill.list()`), it attaches the skill natively (`event.prompt.skills.push({ id })`).
- Otherwise it prepends the `<auto_selected_skill>` block to `event.prompt.text`.

### Claude Code

Load the package folder as a local plugin:

```bash
claude --plugin-dir /path/to/skills-auto
```

Or add it to a local marketplace and install `skills-auto`. It registers `SessionStart` and `UserPromptSubmit` hooks (`hooks/hooks.json`) and exposes the fallback skill `skills-auto:auto-skill-router`.

### Antigravity App (Agent Plugins 1.1.0)

Add the package folder as a plugin. Antigravity detects the `agent-plugins.org` schema in root `plugin.json` and loads root `hooks.json` (`SessionStart` + `UserPromptSubmit`). Note: portable hooks require Antigravity App; the CLI/IDE use the native adapter below.

### Antigravity CLI / IDE (native plugin)

Symlink or copy the native adapter into the Antigravity plugins directory:

```bash
ln -s /path/to/skills-auto/adapters/antigravity-native ~/.gemini/config/plugins/skills-auto
```

Native hooks have no `UserPromptSubmit`; the adapter hooks `PreInvocation` (reads `lastUserInput`) and `SessionStart`. Dedupe is keyed by `conversationId`, so each skill is injected at most once per conversation.

## Configuration

Copy `config.example.json` to `config.json` in the package root, or point `SKILLS_AUTO_CONFIG` at any JSON file.

```json
{
  "threshold": 1.5,
  "margin": 1.3,
  "maxSkills": 1,
  "maxInjectChars": 9500,
  "disabledSkills": ["auto-skill-router"],
  "extraSkillDirs": [],
  "llm": {
    "enabled": false,
    "baseUrl": "",
    "model": "",
    "apiKeyEnv": "SKILLS_AUTO_API_KEY",
    "timeoutMs": 8000
  }
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `threshold` | `1.5` | Minimum top score to inject anything |
| `margin` | `1.3` | Top score must be at least this many times the runner-up |
| `maxSkills` | `1` | Maximum skills injected per prompt |
| `maxInjectChars` | `9500` | Total injection budget in characters |
| `disabledSkills` | `["auto-skill-router"]` | Skill ids never auto-injected |
| `extraSkillDirs` | `[]` | Additional skill roots (`~` expanded) |
| `llm.enabled` | `false` | Optional LLM tie-breaker when top scores are ambiguous |
| `llm.baseUrl` / `llm.model` | `""` | OpenAI-compatible endpoint and model |
| `llm.apiKeyEnv` | `SKILLS_AUTO_API_KEY` | Env var holding the API key |
| `llm.timeoutMs` | `8000` | Tie-breaker timeout |

Environment variables: `SKILLS_AUTO_CONFIG`, `SKILLS_AUTO_STATE_DIR`, `SKILLS_AUTO_CORE`, `SKILLS_AUTO_DEBUG=1`.

## CLI

```bash
node bin/skills-route.mjs list [--cwd DIR] [--no-global]
node bin/skills-route.mjs route --prompt "bikin banner promosi" --format text
echo '{"hook_event_name":"UserPromptSubmit","session_id":"s1","cwd":"/repo","prompt":"..."}' \
  | node bin/skills-route.mjs route --stdin --format claude
node bin/skills-route.mjs reset --session s1
```

Formats: `text`, `json`, `claude`, `portable`, `antigravity`, `opencode`.

## Tests

```bash
npm test
```

Covers discovery, routing, dedupe, session reset, injection truncation, all output formats, the stdin hook path, and the OpenCode adapter (native attach and text fallback).

## License

MIT. See [LICENSE](LICENSE).
