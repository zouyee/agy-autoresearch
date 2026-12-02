# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.0.1] - 2026-12-02

### Added
- Initial release of `agy-autoresearch`: zero-dependency port of `pi-autoresearch` v2.0.0 to Google Antigravity (`agy`).
- MCP stdio server (`init_experiment`, `run_experiment`, `autoresearch`) supporting both NDJSON and multi-header `Content-Length` framing, `isError` semantics, and graceful in-flight draining on shutdown.
- Detached background worker with `wait: true` attach, worker stderr logging (`~/.cache/agy-autoresearch/<hash>/worker.log`), spill log rotation (last 50 logs), and file-locked runtime state.
- `.auto/` session layout, `METRIC`/`TIMING` parsing, marginal confidence scoring, lifecycle hooks (`.auto/hooks/{before,after}.sh`), live SSE browser dashboard on `127.0.0.1` (with `Host` header validation), `SessionStart` hook, and `finalize.sh` branch splitter (supporting deleted files and spaces in filenames).
- CLI commands: `serve`, `run`, `status`, `summary`, `pause`, `resume`, `export`, `install`, `uninstall`, `doctor`, and `--version`.
- Git safety warnings on `init_experiment` for default branches (`main`/`master`) and dirty working trees, opt-in `"strictSafety": true` blocking mode, verified step-by-step `git revert` with auto-pause on failure, and clean non-git directory handling.
- Full test suite (79 Node tests including upstream parity & regression suites + 20 `finalize.sh` tests), GitHub Actions CI, bilingual docs (`README.md` / `README.zh-CN.md`), `SECURITY.md`, and `CONTRIBUTING.md`.
