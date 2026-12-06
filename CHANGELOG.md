# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.0.4] - 2026-12-06

### Highlights
- **Cross-session active run lock (`runtimeDir/running.lock`)**: `run_experiment` acquires a live PID lock outside the git tree (`~/.cache/agy-autoresearch/<hash>/running.lock`, never dirtying `.auto/` or code commits) and releases it in `finally`. Concurrent `preflight()` calls fail fast instead of racing on the same working tree or GPU; dead-PID stale locks are cleaned automatically.
- **Per-run `strictSafety` default-branch guard**: `strictSafety: true` now guards every `run_experiment` call (not just `init_experiment`), refusing to run or revert if the workspace was switched back to `main`/`master` mid-session.
- **`SessionStart` active-experiment alert & worktree guidance**: new sessions opened in a repo with a live experiment receive an explicit top-level warning not to edit or stage files in that working tree, with a ready-to-use `git worktree add` command for unrelated tasks.

### Added
- Exported `readActiveLock` and `runLockPath` from `src/experiment.mjs`.
- Regression tests in `test/regression.test.mjs` covering stale lock auto-cleanup, live lock concurrent preflight blocking, `SessionStart` active-run warnings, and `strictSafety` default-branch refusal on `run_experiment` (86 Node tests + 20 `finalize.sh` tests passing).

## [0.0.3] - 2026-12-02

### Added
- Optional `scope` path-prefix guard in `.auto/config.json`: before committing or reverting, `run_experiment` checks all tracked and untracked changes and auto-pauses without touching out-of-scope files if any change falls outside `scope`.
- Regression tests covering git commit failure auto-pause, `scope` enforcement on both `keep` and `discard`, non-git discard auto-pause, and fail-closed state locking (`test/regression.test.mjs`).

### Fixed
- Auto-pause on `git add` / `git commit` failure during `keep` runs (clearing `commit` and recording `asi.git_error`) so uncommitted improvements are never wiped by a subsequent `discard` revert.
- Auto-pause on non-`keep` runs in non-git directories so un-revertable changes do not contaminate subsequent measurements.
- Fail-closed state locking in `src/state.mjs`: `withStateLock` now throws on lock contention timeout or lock errors instead of running unlocked updates.
- CI compatibility in `test/finalize_test.sh`: set default git author/committer environment variables for clean CI runners.

## [0.0.2] - 2026-12-02

### Added
- Zero-dependency MCP stdio hot-reload proxy (`src/hot-proxy.mjs`): `serve` now runs a thin supervisor over `serve-inner` that checks path-based file fingerprints before idle requests, performs blue-green child swaps (surviving `install`'s atomic directory replacement and keeping the healthy old server alive if new code fails to boot), and emits `notifications/tools/list_changed` when tool schemas change. Set `AGY_AUTORESEARCH_NO_HOT_RELOAD=1` to run directly without the proxy.
- End-to-end hot-reload integration tests (`test/hot-reload.test.mjs`) covering live code edits, atomic directory swaps, syntax-error rollback, `tools/list_changed`, and `Content-Length` framing.

## [0.0.1] - 2026-12-02

### Added
- Initial release of `agy-autoresearch`: zero-dependency port of `pi-autoresearch` v2.0.0 to Google Antigravity (`agy`).
- MCP stdio server (`init_experiment`, `run_experiment`, `autoresearch`) supporting both NDJSON and multi-header `Content-Length` framing, `isError` semantics, and graceful in-flight draining on shutdown.
- Detached background worker with `wait: true` attach, worker stderr logging (`~/.cache/agy-autoresearch/<hash>/worker.log`), spill log rotation (last 50 logs), and file-locked runtime state.
- `.auto/` session layout, `METRIC`/`TIMING` parsing, marginal confidence scoring, lifecycle hooks (`.auto/hooks/{before,after}.sh`), live SSE browser dashboard on `127.0.0.1` (with `Host` header validation), `SessionStart` hook, and `finalize.sh` branch splitter (supporting deleted files and spaces in filenames).
- CLI commands: `serve`, `run`, `status`, `summary`, `pause`, `resume`, `export`, `install`, `uninstall`, `doctor`, and `--version`.
- Git safety warnings on `init_experiment` for default branches (`main`/`master`) and dirty working trees, opt-in `"strictSafety": true` blocking mode, verified step-by-step `git revert` with auto-pause on failure, and clean non-git directory handling.
- Full test suite (79 Node tests including upstream parity & regression suites + 20 `finalize.sh` tests), GitHub Actions CI, bilingual docs (`README.md` / `README.zh-CN.md`), `SECURITY.md`, and `CONTRIBUTING.md`.
