# Ollama Setup Command Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a zero-dependency one-command bootstrap (`npm run setup` / `skills-route setup`) that probes the local Ollama server, pulls the configured embedding model only when missing, verifies `POST /api/embed`, and atomically writes or merges `config.json` with `embedding.enabled: true`.

**Architecture:** New `lib/setup.mjs` owns the four-step flow and stays under 250 lines. `bin/skills-route.mjs` stays the single public entrypoint: it re-exports `runSetup` and adds a `setup` subcommand branch in `main()` with a strict flag allowlist. `lib/embedding.mjs` supplies the embed smoke test, `lib/config.mjs` supplies `DEFAULT_CONFIG`. No routing, injection, or adapter behavior changes.

**Tech Stack:** Node.js >= 20 (ESM, zero dependencies, node:test), `node:child_process` `spawnSync`, global `fetch`, Ollama `GET /api/tags` and `POST /api/embed`.

**Spec:** docs/superpowers/specs/2026-12-25-ollama-setup-command-design.md

## Global Constraints

- Runtime: Node.js >= 20, ESM (`.mjs`), zero npm dependencies.
- `lib/setup.mjs` MUST stay under 250 lines. Add it to the `docs/ARCHITECTURE.md` module table and keep `tests/eval.test.mjs` guards in sync.
- `bin/skills-route.mjs` public exports MUST be preserved: `DEFAULT_CONFIG`, `tokenize`, `stem`, `parseFrontmatter`, `parseSkillFile`, `discoverSkills`, `buildIndex`, `scoreSkills`, `buildInjection`, `resetSession`, `loadConfig`, `formatOutput`, `route`, `routeFromStdin`; add `runSetup`.
- CLI subcommands `list`, `route`, `reset` and their flags MUST keep working unchanged. `setup` is additive.
- Never use em dashes (U+2014) in code, comments, docs, or messages.
- All 85 existing tests MUST keep passing, with no edits to their assertions: `config-state` 8, `discovery` 10, `embedding` 11, `eval` 8, `injection` 7, `lexical` 9, `opencode-adapter` 5, `routing` 18, `skills-route` 9. The only existing-test edit allowed is adding `setup.mjs` to the module list in `tests/eval.test.mjs` and a 250-line assertion for it.
- `runSetup` never throws; failures resolve to `{ ok: false, step, exitCode: 1 }`.

## Review Focus

Five failure modes from the spec that are easy to miss and each has an owning test:

1. `--model` (or any user string) reaching a shell, enabling command injection.
   Owning test: `tests/setup.test.mjs` "custom model runs through an argument array with shell disabled" (Task 1), asserting `spawnImpl` receives `("ollama", ["pull", "<metachar model>"], { stdio: "inherit", shell: false })` and a canary file is never created.
2. Setup clobbering a hand-edited `config.json` and dropping unrelated keys such as `extraSkillDirs`, `disabledSkills`, `llm`, or other `embedding` fields.
   Owning test: `tests/setup.test.mjs` "merges into existing config and preserves unrelated keys" (Task 1), deep-asserting the merged object and the untouched sibling keys.
3. Overwriting or corrupting a `config.json` that is invalid JSON or not a plain object.
   Owning test: `tests/setup.test.mjs` "refuses to overwrite corrupt config.json" (Task 1), asserting byte-identical file contents and `{ ok: false, step: "config", exitCode: 1 }`, in both normal and `--dry-run` mode.
4. Writing `config.json` when the Ollama probe, model pull, or embed smoke test fails.
   Owning tests: `tests/setup.test.mjs` "probe failure leaves config untouched and names ollama serve", "missing model with --skip-pull fails at model step", "pull failure fails at pull step without writing config", "embed failure fails at embed step without writing config" (Task 1).
5. `--dry-run` performing any mutation or pull.
   Owning test: `tests/setup.test.mjs` "dry-run makes zero mutations and zero pulls when model is missing" (Task 1), asserting `runPullImpl` was never called, zero `/api/embed` requests, no file created, no `.tmp` sibling, plus "dry-run with model present smoke-tests embed and writes nothing" asserting the existing file is unchanged.

## File Structure

Create:

| File | Single responsibility |
| --- | --- |
| `lib/setup.mjs` | `runSetup`, `resolveConfigPath`, `defaultRunPull`: probe, model check, pull, embed smoke test, atomic config merge (Task 1) |
| `tests/setup.test.mjs` | Pins all four steps, flag defaults, result shape, the five Review Focus failure modes, and CLI integration (Tasks 1 and 2) |

Modify:

| File | Change |
| --- | --- |
| `bin/skills-route.mjs` | Import and re-export `runSetup`; add the `setup` subcommand, flag allowlist, value-flag validation, and `process.exitCode = result.exitCode` (Task 2) |
| `package.json` | Add `"setup": "node bin/skills-route.mjs setup"` to `scripts` only (Task 2) |
| `docs/ARCHITECTURE.md` | Add a `lib/setup.mjs` row and one line under "State and cache locations" (Task 2) |
| `README.md` | Show `npm run setup` in "Opt-in mode: local Ollama embeddings" and the command plus exit codes in "CLI" (Task 2) |
| `tests/eval.test.mjs` | Add `setup.mjs` to the ARCHITECTURE.md module-list test and a 250-line assertion for it (Task 2) |

## Tasks

### Task 1: `lib/setup.mjs` with Full Unit Tests

**Files:**
- Create: `lib/setup.mjs`, `tests/setup.test.mjs`

**Interfaces:**
- Consumes: `DEFAULT_CONFIG` from `lib/config.mjs` (for `embedding.model` `"qwen3-embedding:0.6b"` and `embedding.baseUrl` `"http://127.0.0.1:11434"`); `embedTexts` from `lib/embedding.mjs`.
- Produces:
  - `export function resolveConfigPath({ config, env = process.env } = {})` -> `path.resolve(config)` when `config` is a non-empty string, else `path.resolve(env.SKILLS_AUTO_CONFIG)` when set, else `<package root>/config.json` (package root is `path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")`, matching `lib/config.mjs`).
  - `export function defaultRunPull(model, { spawnImpl = spawnSync } = {})` -> `spawnImpl("ollama", ["pull", model], { stdio: "inherit", shell: false })`.
  - `export async function runSetup(options = {})` -> never throws. `runPullImpl` defaults to `({ model: m }) => defaultRunPull(m, { spawnImpl })` so `defaultRunPull(model, { spawnImpl = spawnSync } = {})` keeps its string-first signature while a custom `runPullImpl` receives `({ model, baseUrl })`. Options: `model`, `baseUrl`, `configPath`, `skipPull = false`, `dryRun = false`, `fetchImpl = fetch`, `spawnImpl = spawnSync`, `log = (line) => process.stdout.write(line + "\n")`, `env = process.env`, `probeTimeoutMs = 2000`.
  - Success result: `{ ok: true, exitCode: 0, dryRun, configPath, model, baseUrl, pulled, plannedPull, wrote }`. Failure result: `{ ok: false, step, exitCode: 1, dryRun, configPath, model, baseUrl }` with `step` in `"probe" | "model" | "pull" | "embed" | "config"`.
- Rules (spec 4.2, 4.3, 4.5):
  - `model` and `baseUrl` default to the target file's `embedding.model` / `embedding.baseUrl` when it parses to a plain object with non-empty string values, else `DEFAULT_CONFIG.embedding.*`. `baseUrl` is right-trimmed of `/`.
  - Step 1: `GET <baseUrl>/api/tags` with an `AbortController` timer of `probeTimeoutMs`; network error, timeout, non-2xx, or non-JSON -> probe failure; missing or non-array `models` counts as `[]`.
  - Step 2: model present on exact `models[].name` match, or on `<model>:latest` when `model` has no `:`. Missing + `dryRun` -> log planned pull, `plannedPull: true`, no spawn, continue. Missing + `skipPull` -> model failure. Missing otherwise -> `runPullImpl({ model, baseUrl })`; `status !== 0`, `error`, or throw -> pull failure; `status === 0` -> `pulled: true`.
  - Step 3: `embedTexts({ texts: ["skills-auto setup smoke test"], embedding: { baseUrl, model }, fetchImpl })`; `ok: false` -> embed failure; skipped only when `dryRun` and the model was missing.
  - Step 4: existing file that fails `JSON.parse` or is not a plain object -> config failure with `refusing to overwrite` in the log; merge `{ ...existing, embedding: { ...existing.embedding, enabled: true, baseUrl, model } }` when valid; create `{ embedding: { enabled: true, baseUrl, model } }` when missing; `JSON.stringify(value, null, 2) + "\n"`; write `<configPath>.<pid>-<random hex>.tmp` then `fs.renameSync`; `mkdirSync(dirname, { recursive: true })` only when actually writing; `dryRun` skips mkdir and write.
  - Every log line starts with `skills-route setup: `.

**Steps:**

- [ ] Step 1: Write `tests/setup.test.mjs` with a `node:http` mock helper and these tests. Helper contract: `startOllama({ models = [], embedStatus = 200, embedVector = [0.1, 0.2, 0.3, 0.4] } = {})` listens on `127.0.0.1:0`, answers `GET /api/tags` with `{ models: models.map((name) => ({ name })) }`, answers `POST /api/embed` with `{ embeddings: [embedVector] }` (or the given status), records `{ method, url, body }` per request, and exposes `close()`. Helper `closedPort()` mirrors `tests/eval.test.mjs`. Each test uses a fresh `fs.mkdtempSync` dir and a `log` collector.
  - "resolveConfigPath prefers flag, then env, then package root": `resolveConfigPath({ config: "/tmp/a.json", env: { SKILLS_AUTO_CONFIG: "/tmp/b.json" } }) === path.resolve("/tmp/a.json")`; `resolveConfigPath({ env: { SKILLS_AUTO_CONFIG: "/tmp/b.json" } }) === path.resolve("/tmp/b.json")`; `resolveConfigPath({ env: {} }) === path.join(ROOT, "config.json")` where `ROOT = fileURLToPath(new URL("..", import.meta.url))`.
  - "probe failure leaves config untouched and names ollama serve": `baseUrl` on a closed port, `configPath` inside a fresh temp dir, `probeTimeoutMs: 500`; result `ok === false`, `step === "probe"`, `exitCode === 1`; `fs.existsSync(configPath) === false`; the joined log matches `/ollama serve/` and `/https:\/\/ollama\.com/`. Review Focus 4.
  - "custom model runs through an argument array with shell disabled": mock lists no models; `model: "evil; touch pwned"`, `spawnImpl` spy returning `{ status: 0 }`, canary path `path.join(dir, "pwned")`; assert `spy` called once with `cmd === "ollama"`, `args` deepEqual `["pull", "evil; touch pwned"]`, `opts` deepEqual `{ stdio: "inherit", shell: false }`; `fs.existsSync(canary) === false`; result `ok === true`, `pulled === true`; written config `embedding.model === "evil; touch pwned"`; the single `POST /api/embed` body deepEqual `{ model: "evil; touch pwned", input: ["skills-auto setup smoke test"], keep_alive: "30m" }`. Review Focus 1.
  - "skips pull when model is present and is idempotent": mock lists `["qwen3-embedding:0.6b"]`; `runPullImpl` recording calls and returning `{ status: 0 }`; run setup twice against the same `configPath`; both results `ok === true`; `pulled === false` both times; `runPullImpl` call count `0`; file `JSON.parse` deepEqual `{ embedding: { enabled: true, baseUrl, model: "qwen3-embedding:0.6b" } }` after each run (byte-identical between runs).
  - "matches untagged model against :latest tag": `model: "nomic-embed-text"`, mock lists `["nomic-embed-text:latest"]`, `runPullImpl` throws if called; result `ok === true`, `pulled === false`.
  - "missing model with --skip-pull fails at model step": mock lists no models, `skipPull: true`; result `ok === false`, `step === "model"`, `exitCode === 1`; `runPullImpl` call count `0`; config file absent; log matches `/ollama pull qwen3-embedding:0\.6b/`. Review Focus 4.
  - "pull failure fails at pull step without writing config": mock lists no models, `runPullImpl` returns `{ status: 1 }`; result `step === "pull"`, `exitCode === 1`, `pulled === false`, config file absent; repeat the run with `runPullImpl` throwing an `Error` and assert the same `step === "pull"` and absence of the file. Also assert `defaultRunPull("m", { spawnImpl: (cmd, args, opts) => ({ status: 0, cmd, args, opts }) })` returns `args` deepEqual `["pull", "m"]` and `opts.shell === false`. Review Focus 4.
  - "embed failure fails at embed step without writing config": mock lists the model and answers `/api/embed` with status 500; result `ok === false`, `step === "embed"`, `exitCode === 1`; config file absent; log matches `/http-500/`. Review Focus 4.
  - "merges into existing config and preserves unrelated keys": pre-write `configPath` with `{ threshold: 3, disabledSkills: ["a"], extraSkillDirs: ["/x"], stateDir: "/s", llm: { enabled: true, model: "m", baseUrl: "http://127.0.0.1:9", apiKeyEnv: "K", timeoutMs: 8000 }, embedding: { enabled: false, provider: "ollama", cacheDir: "/c", baseUrl: "http://127.0.0.1:1", model: "old-embed", highThreshold: 0.7, mediumThreshold: 0.4, margin: 0.05, mediumMargin: 0.02, keepAlive: "10m", timeoutMs: 1000, fallbackToLexical: false } }`; mock lists `["new-embed"]`; call with `model: "new-embed"`, `baseUrl` of the mock; assert `ok === true`, `wrote === true`; parsed file deepEqual the original object with only `embedding.enabled === true`, `embedding.model === "new-embed"`, and `embedding.baseUrl` replaced; every other top-level key and every other `embedding` key deepEqual its original value; `fs.readdirSync(dir)` deepEqual `["config.json"]` (no `.tmp`). Review Focus 2.
  - "refuses to overwrite corrupt config.json": for each raw body in `["{ not json", "[1,2]", "\"text\"", "null", "42"]`, pre-write `configPath` with that body, mock lists the model; result `ok === false`, `step === "config"`, `exitCode === 1`; `fs.readFileSync(configPath, "utf8") === raw`; log matches `/refusing to overwrite/`. Then repeat `"{ not json"` with `dryRun: true` and assert the same refusal and unchanged bytes. Review Focus 3.
  - "dry-run makes zero mutations and zero pulls when model is missing": mock lists no models, `dryRun: true`, `configPath` in a fresh temp dir; result `ok === true`, `dryRun === true`, `exitCode === 0`, `pulled === false`, `plannedPull === true`, `wrote === false`; `runPullImpl` call count `0`; mock request count for `POST /api/embed` is `0`; config file absent; `fs.readdirSync(dir)` deepEqual `[]`. Review Focus 5.
  - "dry-run with model present smoke-tests embed and writes nothing": mock lists the model; pre-write `configPath` with `{"threshold":5}`; `dryRun: true`; result `ok === true`, `wrote === false`, `plannedPull === false`; `POST /api/embed` request count `1`; `fs.readFileSync(configPath, "utf8") === "{\"threshold\":5}"`. Review Focus 5.
  - "successful write creates missing parent dirs and leaves no temp files": `configPath = path.join(dir, "nested", "deep", "config.json")`; result `ok === true`, `wrote === true`; `fs.readdirSync(path.dirname(configPath))` deepEqual `["config.json"]`; parsed file deepEqual `{ embedding: { enabled: true, baseUrl, model: "qwen3-embedding:0.6b" } }`.
  - "base-url trailing slash is normalized": pass `baseUrl: mock.baseUrl + "/"`; result `baseUrl === mock.baseUrl`; mock saw request paths `/api/tags` and `/api/embed` (never `//api/...`).
- [ ] Step 2: Run `node --test tests/setup.test.mjs`. Expected: fails with `ERR_MODULE_NOT_FOUND` for `../lib/setup.mjs`.
- [ ] Step 3: Implement `lib/setup.mjs` per the interfaces above. Structure: small local helpers `isPlainObject`, `readTargetConfig`, `timeoutFetch`, `modelPresent`, `writeAtomic`, `mergeEmbedding`; `runSetup` orchestrates the four steps inside a single `try/catch` so unexpected errors map to the current step with `exitCode: 1`. Keep it under 250 lines; prefer helper reuse over inline duplication.
- [ ] Step 4: Run `node --test tests/setup.test.mjs`. Expected: all tests pass, no open handles, runtime under 5 seconds. Run `npm test` and confirm all 85 existing tests still pass (`bin` and `package.json` untouched in this task).
- [ ] Step 5: Commit: `git add lib/setup.mjs tests/setup.test.mjs && git commit -m "feat(setup): ollama probe, conditional pull, embed smoke test, atomic config merge"`

### Task 2: CLI `setup` Subcommand, `npm run setup`, Docs and Guards

**Files:**
- Modify: `bin/skills-route.mjs`, `package.json`, `docs/ARCHITECTURE.md`, `README.md`, `tests/eval.test.mjs`
- Modify: `tests/setup.test.mjs` (append CLI integration tests)

**Interfaces:**
- Consumes `runSetup` from `lib/setup.mjs`; existing `parseArgv` in `bin/skills-route.mjs`.
- Produces:
  - `bin/skills-route.mjs` re-exports `runSetup`: `export { runSetup } from "../lib/setup.mjs"`.
  - In `main()`, before the unknown-command fallback: `if (command === "setup") { ... }` which validates flags, calls `runSetup`, and sets `process.exitCode = result.exitCode`.
  - Flag allowlist: `["model", "base-url", "config", "skip-pull", "dry-run"]`. Any other argv key (anything not in the allowlist and not `_`) prints `skills-route: unknown option "--<name>" for setup` to stderr and sets `process.exitCode = 2` without calling `runSetup`.
  - Value flags `model`, `base-url`, `config` arriving as boolean `true` print `skills-route: --<name> requires a value` to stderr and exit 2.
  - Mapping: `model: argv.model`, `baseUrl: argv["base-url"]`, `configPath: argv.config`, `skipPull: Boolean(argv["skip-pull"])`, `dryRun: Boolean(argv["dry-run"])`.
  - `package.json` `scripts.setup === "node bin/skills-route.mjs setup"`.
  - `docs/ARCHITECTURE.md` Modules table row: `| \`lib/setup.mjs\` | One-command Ollama setup: probe, pull, embed smoke test, atomic config merge | \`runSetup\`, \`resolveConfigPath\`, \`defaultRunPull\` |`; one added bullet under "State and cache locations" stating that `skills-route setup` writes `embedding.enabled: true`, `embedding.baseUrl`, and `embedding.model` into the resolved config path and preserves all other keys.
  - `README.md`: under "## Opt-in mode: local Ollama embeddings", add `npm run setup` as the fast path before the manual `ollama pull qwen3-embedding:0.6b` steps, listing the five flags and the exit codes 0, 1, 2; under "## CLI", add `node bin/skills-route.mjs setup [--model NAME] [--base-url URL] [--config PATH] [--skip-pull] [--dry-run]`.
  - `tests/eval.test.mjs`: add `"setup.mjs"` to the module list in "ARCHITECTURE.md lists every lib module"; add `assert.ok(fs.readFileSync(path.join(libDir, "setup.mjs"), "utf8").split(/\r?\n/).length < 250)` inside "lib modules stay under 300 lines" (or a new assertion line in that test).

**Steps:**

- [ ] Step 1: Append CLI integration tests to `tests/setup.test.mjs` (reuse `startOllama`, `closedPort`, and add an async helper `runCli(args, env)` built on `child_process.spawn` that resolves `{ status, stdout, stderr }` on `close`; using async spawn keeps the mock server event loop responsive). Child env is `{ ...process.env }` with `SKILLS_AUTO_CONFIG` deleted. Pin:
  - "CLI setup writes config end to end and is idempotent": mock lists `["test-embed"]`; `["setup", "--config", cfg, "--model", "test-embed", "--base-url", mock.baseUrl]`; status `0`; stdout matches `/skills-route setup: /`; parsed file deepEqual `{ embedding: { enabled: true, baseUrl: mock.baseUrl, model: "test-embed" } }`; run the same command again: status `0`, file bytes identical, mock `POST /api/embed` count grows by exactly 1 (no pull, no duplicate keys).
  - "CLI setup unknown flag exits 2": `["setup", "--nope"]`; status `2`; stderr matches `/unknown option "--nope" for setup/`; no config file created. Also `["setup", "--model=test-embed"]` exits `2`.
  - "CLI setup missing value exits 2": `["setup", "--model"]`; status `2`; stderr matches `/--model requires a value/`.
  - "CLI setup exits 1 when Ollama is unreachable and writes nothing": `["setup", "--config", cfg, "--base-url", "http://127.0.0.1:<closedPort>"]`; status `1`; `fs.existsSync(cfg) === false`; stdout matches `/ollama serve/` and `/https:\/\/ollama\.com/`.
  - "npm run setup script and docs are wired": `JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).scripts.setup === "node bin/skills-route.mjs setup"`; `docs/ARCHITECTURE.md` includes `lib/setup.mjs`, `runSetup`, and `defaultRunPull`; `README.md` includes `npm run setup` and `bin/skills-route.mjs setup`.
- [ ] Step 2: Run `node --test tests/setup.test.mjs`. Expected: the CLI tests fail because `setup` is still an unknown command (exit 2) and the docs/package assertions fail.
- [ ] Step 3: Implement the CLI wiring in `bin/skills-route.mjs` (import, re-export, `setup` branch with allowlist and value validation, `process.exitCode = result.exitCode`); add the `setup` script to `package.json`; update `docs/ARCHITECTURE.md`, `README.md`, and `tests/eval.test.mjs`. Do not touch `route`, `routeFromStdin`, `list`, or `reset`.
- [ ] Step 4: Run `node --test tests/setup.test.mjs`, then `npm test`. Expected: all new tests pass and all 85 existing tests pass, including the updated `tests/eval.test.mjs` guards (em dash scan now covers `lib/setup.mjs` and `tests/setup.test.mjs`). Manually run `node bin/skills-route.mjs setup --dry-run --config <tmp>/config.json` and confirm exit code 0 with a running Ollama or exit code 1 with a clear message without one; in both cases `<tmp>/config.json` must not be created.
- [ ] Step 5: Commit: `git add bin/skills-route.mjs package.json docs/ARCHITECTURE.md README.md tests/eval.test.mjs tests/setup.test.mjs && git commit -m "feat(cli): add setup subcommand, npm run setup script, and docs"`

## Final Verification After All Tasks

- [ ] `npm test` passes: `config-state` 8, `discovery` 10, `embedding` 11, `eval` 8, `injection` 7, `lexical` 9, `opencode-adapter` 5, `routing` 18, `skills-route` 9, plus every test in `tests/setup.test.mjs`.
- [ ] `node bin/skills-route.mjs setup --nope` exits 2; `node bin/skills-route.mjs setup --dry-run` mutates nothing.
- [ ] `wc -l lib/setup.mjs` is under 250.
- [ ] `git grep -n "$(printf '\u2014')" -- docs README.md lib bin tests` returns nothing.
- [ ] `git status --short` shows only `docs/superpowers/specs/2026-12-25-ollama-setup-command-design.md` and `docs/superpowers/plans/2026-12-25-ollama-setup-command.md` before implementation starts, and no settings, env, or unrelated code changes.
