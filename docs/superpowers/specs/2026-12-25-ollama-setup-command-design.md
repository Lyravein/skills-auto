# Ollama Setup Command Design

- Date: 2026-12-25
- Status: Approved for implementation
- Repo: skills-auto
- Plan: docs/superpowers/plans/2026-12-25-ollama-setup-command.md
- Baseline: zero-dependency router with opt-in Ollama embeddings (`lib/embedding.mjs`, `lib/config.mjs`, `bin/skills-route.mjs`), 85 passing tests in `tests/*.test.mjs`

## 1. Intent and Why

Embedding mode works today, but enabling it is a manual three-step dance documented in `README.md` under "Opt-in mode: local Ollama embeddings": start Ollama, run `ollama pull qwen3-embedding:0.6b` (a 600 to 800 MB download), then hand-edit `config.json` to set `embedding.enabled: true`.

The model weights cannot live in Git:

- GitHub rejects any single file over 100 MB, and the safetensors/GGUF shards exceed that.
- Shipping weights would turn a lightweight plugin repo into a multi-hundred MB clone.
- Weights differ per OS, CPU architecture, and GPU backend (CUDA, Metal, Vulkan), so one bundle cannot serve every user.

A one-command bootstrap solves this without bloating the repo. `npm run setup` (and `skills-route setup`) probes Ollama, pulls the configured model only when missing, verifies that `/api/embed` actually answers, and safely writes or merges `config.json` with `embedding.enabled: true`. It uses Node.js built-ins only, so the zero-dependency promise holds.

## 2. Goals, Non-Goals, and Anti-Goals

### Goals

- One command takes a fresh clone to a working local embedding setup: `npm run setup` or `node bin/skills-route.mjs setup`.
- Probe the Ollama server, pull the configured embedding model only when missing, verify `POST /api/embed` returns a valid vector, and then persist `embedding.enabled: true`.
- Idempotent: re-running on an already configured machine pulls nothing, creates no duplicate keys, and exits 0.
- Safe config persistence: merge into an existing hand-edited `config.json` without dropping unrelated keys, and refuse to overwrite an unparseable file.
- Flags: `--model`, `--base-url`, `--config`, `--skip-pull`, `--dry-run`. Unknown flags exit 2.
- Clear, actionable failure messages for the three real-world breakages: Ollama not running, model not pulled, embed endpoint unhealthy.

### Non-Goals

- No auto-install of the Ollama binary itself. If Ollama is missing or unreachable, print guidance that names `ollama serve` and `https://ollama.com`.
- No external npm dependencies. Node.js >= 20 built-ins only (`node:child_process`, `node:fs`, `node:path`, global `fetch`).
- No model files, GGUF shards, or cached vectors in Git.
- No server lifecycle management (no daemonizing `ollama serve`, no health polling loop, no retries).
- No change to the routing pipeline, thresholds, injection tiers, or adapters.

### Anti-Goals

- Never overwrite or corrupt an existing hand-edited `config.json`. Invalid JSON, or a JSON value that is not a plain object, is a hard refusal, and so is a failed Ollama probe, missing model, failed pull, or failed embed check.
- Never pass `--model` (or any user-controlled string) through a shell string. Pulls run as `spawnSync("ollama", ["pull", model], { stdio: "inherit", shell: false })`, so a model value like `x; rm -rf ~` is transmitted as one inert argument.

## 3. Global Constraints

- Runtime: Node.js >= 20, ESM (`.mjs`), zero npm dependencies.
- `lib/setup.mjs` MUST stay under 250 lines.
- Never use em dashes (U+2014) in code, comments, docs, or messages. Em dash is `String.fromCharCode(0x2014)`.
- All 85 existing tests in `tests/*.test.mjs` MUST keep passing unmodified:
  `config-state` 8, `discovery` 10, `embedding` 11, `eval` 8, `injection` 7, `lexical` 9, `opencode-adapter` 5, `routing` 18, `skills-route` 9.
- Public exports of `bin/skills-route.mjs` are preserved; `setup` is an added subcommand and an added `runSetup` export, never a replacement.
- `runSetup` never throws. Every failure resolves to `{ ok: false, step, exitCode: 1 }` (or `exitCode: 2` from CLI option parsing).
- The setup flow writes nothing outside the resolved config path and its parent directory.

## 4. Detailed Behavior

### 4.1 Entry and Wiring

- `lib/setup.mjs` exports `async function runSetup(options = {})` plus two helpers: `resolveConfigPath({ config, env = process.env } = {})` and `defaultRunPull(model, { spawnImpl = spawnSync } = {})`.
- `bin/skills-route.mjs` imports `runSetup` from `../lib/setup.mjs`, re-exports it, and handles `command === "setup"` in `main()` before the trailing "unknown command" branch (which sets `process.exitCode = 2`).
- `package.json` gains `"setup": "node bin/skills-route.mjs setup"` in `scripts`. No other script changes.

### 4.2 Options and Flags

CLI flags map to `runSetup` options. Reuse the existing `parseArgv` in `bin/skills-route.mjs`.

| Flag | Option | Default |
| --- | --- | --- |
| `--model NAME` | `model` | existing `config.json` `embedding.model` if a non-empty string, else `DEFAULT_CONFIG.embedding.model` (`"qwen3-embedding:0.6b"`) |
| `--base-url URL` | `baseUrl` | existing `config.json` `embedding.baseUrl` if a non-empty string, else `DEFAULT_CONFIG.embedding.baseUrl` (`"http://127.0.0.1:11434"`) |
| `--config PATH` | `configPath` | `resolveConfigPath()` |
| `--skip-pull` | `skipPull` | `false` |
| `--dry-run` | `dryRun` | `false` |

Rules:

- `resolveConfigPath` returns `path.resolve(config)` when `--config` is given, else `path.resolve(env.SKILLS_AUTO_CONFIG)` when set, else `<package root>/config.json` (same resolution as `lib/config.mjs` line 72).
- `baseUrl` is right-trimmed of `/` before any request (`http://127.0.0.1:11434/` behaves like `http://127.0.0.1:11434`).
- "Existing config value" is read from the target config file only when it parses as a plain object; otherwise defaults apply (the corrupt-file refusal still happens in step 4).
- CLI allowlist for `setup`: `model`, `base-url`, `config`, `skip-pull`, `dry-run`. Any other flag, including `--model=x` (existing `parseArgv` yields key `model=x`), prints `skills-route: unknown option "--<name>" for setup` to stderr and sets `process.exitCode = 2` without calling `runSetup`.
- Value flags (`model`, `base-url`, `config`) that arrive as boolean `true` (no value, e.g. trailing `--model`) print `skills-route: --<name> requires a value` to stderr and exit 2.
- Boolean flags (`skip-pull`, `dry-run`) are truthy when present, even with a following value.

Test-only injectables on `runSetup(options)`:

- `fetchImpl` (default `fetch`): used for the probe and the embed smoke test.
- `runPullImpl` (default `({ model: m }) => defaultRunPull(m, { spawnImpl })`): called as `runPullImpl({ model, baseUrl })`, may return `{ status }` or `{ error }`; return `{ status: 0 }` to indicate success. `defaultRunPull(model, { spawnImpl = spawnSync } = {})` keeps its string-first signature; only a custom `runPullImpl` receives `({ model, baseUrl })`.
- `spawnImpl` (default `spawnSync`): used by `defaultRunPull` only.
- `log` (default `(line) => process.stdout.write(line + "\n")`): receives every human line.
- `env` (default `process.env`): used by `resolveConfigPath` when `configPath` is not supplied.
- `probeTimeoutMs` (default `2000`): probe timeout.

### 4.3 Four-Step Idempotent Flow

Steps run in order. The first failing step stops the flow and returns `{ ok: false, step, exitCode: 1 }`. The resolved `configPath`, `model`, and `baseUrl` are always included in the result.

Step 1, `probe`: `GET <baseUrl>/api/tags` with a 2000 ms abort timeout.

- Any network error, timeout, non-2xx status, or non-JSON body: log a line containing both `ollama serve` and `https://ollama.com`, and return `{ ok: false, step: "probe", exitCode: 1 }`. `config.json` is not touched.
- Success parses `{ models: [{ name }] }`. A missing or non-array `models` field counts as an empty list, not a probe failure.

Step 2, `model` (plus pull):

- Model present when `models[].name` contains an exact match for `model`, or `<model>:latest` when `model` contains no `:`.
- Model missing and `dryRun`: log the planned pull, set `plannedPull: true`, do not spawn anything, continue.
- Model missing and `skipPull`: log a line naming `ollama pull <model>`, return `{ ok: false, step: "model", exitCode: 1 }`.
- Model missing otherwise: call `runPullImpl({ model, baseUrl })`. `status !== 0`, or a returned `error`, or a thrown exception maps to `{ ok: false, step: "pull", exitCode: 1 }`. Success sets `pulled: true`.
- `defaultRunPull` executes exactly `spawnSync("ollama", ["pull", model], { stdio: "inherit", shell: false })`.

Step 3, `embed`: smoke-test the model through `embedTexts({ texts: ["skills-auto setup smoke test"], embedding: { baseUrl, model }, fetchImpl })` from `lib/embedding.mjs`.

- `ok: true` continues. `ok: false` logs the failure `reason`, returns `{ ok: false, step: "embed", exitCode: 1 }`, and `config.json` is not touched.
- Skipped only when `dryRun` is true and the model was missing in step 2 (there is nothing to embed yet).
- The probe timeout and embed timeout are independent: the probe is fixed at 2000 ms, the embed call uses `embedding.mjs` defaults (2500 ms).

Step 4, `config`: write or merge, atomically.

- Target exists and `JSON.parse` throws: log `refusing to overwrite`, return `{ ok: false, step: "config", exitCode: 1 }`. File bytes are unchanged. This applies in `--dry-run` too.
- Target exists and parses to a non-plain object (`null`, array, number, string, boolean): same refusal, step `"config"`, exitCode 1.
- Target exists and parses to a plain object: new content is `{ ...existing, embedding: { ...existing.embedding, enabled: true, baseUrl, model } }`. Every unrelated top-level key (`extraSkillDirs`, `disabledSkills`, `llm`, `threshold`, `stateDir`, ...) and every other `embedding` key (`highThreshold`, `mediumThreshold`, `margin`, `cacheDir`, `keepAlive`, `timeoutMs`, `fallbackToLexical`, `provider`) is preserved byte-for-byte in value.
- Target missing: content is `{ embedding: { enabled: true, baseUrl, model } }`. Parent directories are created with `mkdirSync(dirname, { recursive: true })`.
- Serialization is `JSON.stringify(content, null, 2) + "\n"`.
- Atomic write: write to `<configPath>.<pid>-<random hex>.tmp` in the same directory, then `fs.renameSync(tmp, configPath)`. Remove the temp file on any failure and rethrow into the `step: "config"` handler. No `.tmp` file may survive a run.
- `dryRun`: log the planned path and keys, do not create the parent directory, do not write, and return `{ ok: true, dryRun: true, exitCode: 0, wrote: false, ... }`.
- Success: log one summary line with `configPath`, `model`, and `baseUrl`.

### 4.4 Result Shape

Success, including dry-run:

```json
{
  "ok": true,
  "exitCode": 0,
  "dryRun": false,
  "configPath": "/abs/path/config.json",
  "model": "qwen3-embedding:0.6b",
  "baseUrl": "http://127.0.0.1:11434",
  "pulled": true,
  "plannedPull": false,
  "wrote": true
}
```

Failure:

```json
{
  "ok": false,
  "step": "probe",
  "exitCode": 1,
  "dryRun": false,
  "configPath": "/abs/path/config.json",
  "model": "qwen3-embedding:0.6b",
  "baseUrl": "http://127.0.0.1:11434"
}
```

- `step` is one of `"probe" | "model" | "pull" | "embed" | "config"`.
- `pulled` is true only when `runPullImpl` ran and returned status 0. `plannedPull` is true only when `dryRun` reported a pull it did not run. `wrote` is true only when the config file was actually renamed into place.
- The CLI sets `process.exitCode = result.exitCode`.

### 4.5 Messages

Every line emitted through `log` starts with `skills-route setup: `.

| Step | Condition | Required fragment |
| --- | --- | --- |
| `probe` | unreachable or bad response | includes `ollama serve` and `https://ollama.com` |
| `model` | missing with `--skip-pull` | includes `ollama pull <model>` |
| `pull` | non-zero status or spawn error | includes `ollama pull <model>` |
| `embed` | `ok: false` | includes the `embedding.mjs` failure `reason` (e.g. `http-500`, `network`, `timeout`) |
| `config` | corrupt or non-object target | includes `refusing to overwrite` and the config path |
| success | any | includes `configPath`, `model`, `baseUrl` |
| dry-run | any | includes `dry-run` |

## 5. Module Layout and Docs

- Create `lib/setup.mjs` (under 250 lines): `runSetup`, `resolveConfigPath`, `defaultRunPull`, plus local helpers for the probe fetch, tag matching, config read, and atomic write.
- Create `tests/setup.test.mjs`: unit tests with `node:http` mock servers on `127.0.0.1:0` and injected `runPullImpl` / `spawnImpl` / `log`, plus CLI integration tests added in Task 2.
- Modify `bin/skills-route.mjs`: import and re-export `runSetup`; add the `setup` branch, flag allowlist, and value-flag validation in `main()`. Do not change `route`, `routeFromStdin`, or existing subcommands.
- Modify `package.json`: add `"setup": "node bin/skills-route.mjs setup"`.
- Modify `docs/ARCHITECTURE.md`: add a row to the Modules table for `lib/setup.mjs` with responsibility "One-command Ollama setup: probe, pull, embed smoke test, atomic config merge" and exports `runSetup`, `resolveConfigPath`, `defaultRunPull`; add one line under "State and cache locations" that `skills-route setup` writes `embedding.enabled`, `embedding.baseUrl`, and `embedding.model` into the resolved config path.
- Modify `README.md`: under "Opt-in mode: local Ollama embeddings", show `npm run setup` as the fast path before the manual `ollama pull` instructions; in the "CLI" section, add `node bin/skills-route.mjs setup [--model NAME] [--base-url URL] [--config PATH] [--skip-pull] [--dry-run]` and the exit codes 0, 1, 2.
- Modify `tests/eval.test.mjs`: add `setup.mjs` to the module list in "ARCHITECTURE.md lists every lib module" and assert `lib/setup.mjs` is under 250 lines.

## 6. Acceptance Criteria

- `npm run setup` on a machine with a running Ollama and no pulled model pulls `qwen3-embedding:0.6b` once, verifies `/api/embed`, writes `config.json`, and exits 0. A second run pulls nothing and exits 0.
- `node bin/skills-route.mjs setup --dry-run` creates, modifies, and pulls nothing, and exits 0 when Ollama and the model are ready.
- A hand-edited `config.json` with `extraSkillDirs`, `disabledSkills`, `llm`, and other `embedding` keys keeps every one of those values after setup.
- A `config.json` containing invalid JSON is left byte-identical and setup exits 1.
- With Ollama stopped, no `config.json` is created and setup exits 1 with a message naming `ollama serve` and `https://ollama.com`.
- With a model value containing shell metacharacters, the pull call receives it as a single argv element with `shell: false`.
- `npm test` passes: 85 existing tests plus the new `tests/setup.test.mjs`.
- No em dashes in `docs`, `README.md`, `lib`, `bin`, `tests` (guarded by the existing eval test).
