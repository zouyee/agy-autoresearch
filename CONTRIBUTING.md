# Contributing to agy-autoresearch

Thank you for your interest in contributing to `agy-autoresearch`!

## Design Principles & Invariants

1. **Zero runtime dependencies**: Everything in `bin/` and `src/` uses Node.js built-ins only (`node >= 22`). Keep `dependencies` empty in `package.json`.
2. **pi-autoresearch v2.0.0 format compatibility**: `.auto/log.jsonl`, `METRIC` / `TIMING` markers, confidence scoring, hooks contract, `test/upstream/`, and `finalize.sh` remain interoperable with [pi-autoresearch](https://github.com/davebcn87/pi-autoresearch).
3. **Fail safe on git and process trees**: Never silently ignore git revert failures or run destructive git commands in non-git directories; terminate benchmark/hook subtrees by process group with `SIGTERM` → `SIGKILL` escalation; keep runtime state writes locked (`src/state.mjs`) and `.auto/log.jsonl` edits atomic.
4. **Plugin layout & strict validation**: Because `plugin.json` lives at the repo root, keep plugin rules strictly under `rules/AGENTS.md` (do **not** add a root `AGENTS.md` — `agy plugin validate --strict .` rejects it).
5. **Test isolation & Bash 3.2 compatibility**: Tests must use temporary `AGY_AUTORESEARCH_CACHE_DIR` and pass `--dir` to `install`/`uninstall` so they never mutate `~/.cache/agy-autoresearch` or global `~/.gemini/config/plugins`. Keep `skills/autoresearch-finalize/finalize.sh` and `test/finalize_test.sh` compatible with macOS `/bin/bash` 3.2 (avoid bash 4+ features and reserved variables like `GROUPS`).

## Versioning

- Keep `package.json`, `plugin.json`, and `CHANGELOG.md` versions in sync.
- Pre-`0.1` patch progression: `v0.0.1` → `v0.0.2` … up to `v0.0.9`, then `v0.1.0`.

## Local Development

```bash
git clone https://github.com/zouyee/agy-autoresearch.git
cd agy-autoresearch

# Run the full test suite (unit, behavioral, regression, upstream shim, finalize.sh)
npm test

# Syntax check all JS modules
npm run check

# Validate and install into your local Antigravity plugin directory
node bin/agy-autoresearch.mjs install
node bin/agy-autoresearch.mjs doctor
```

## Project Layout

- `bin/agy-autoresearch.mjs` — CLI & MCP entry point
- `src/mcp.mjs` — Zero-dependency MCP JSON-RPC 2.0 stdio server (NDJSON + Content-Length)
- `src/tools.mjs` — Tool definitions, schemas, and argument repair
- `src/experiment.mjs` — Core experiment pipeline (`init_experiment`, `run_experiment`, git ops, confidence)
- `src/worker.mjs` — Detached background runner, attach/wait, abort/kill handling
- `src/control.mjs` — `autoresearch` control actions (`start`, `status`, `pause`, `resume`, `finalize`, `clear`, `export`, `summary`)
- `src/state.mjs` — File-locked runtime state & spill log storage under `~/.cache/agy-autoresearch/`
- `src/hooks.mjs` — `.auto/hooks/{before,after}.sh` execution with process-group timeout and output caps
- `src/dashboard.mjs` + `assets/template.html` — Live SSE browser dashboard on `127.0.0.1`
- `src/install.mjs` — Atomic installer, uninstaller, and `doctor` diagnostics
- `test/upstream/` — Upstream pi-autoresearch unit tests mapped through `test/upstream/shim.mjs`

## Submitting Changes

1. Create a focused branch (`fix/...` or `feat/...`).
2. Add regression tests in `test/` (or `test/finalize_test.sh` for finalize changes).
3. Ensure `npm test` and `npm run check` pass cleanly.
4. Keep commits atomic and explain the **why** in your pull request description.
