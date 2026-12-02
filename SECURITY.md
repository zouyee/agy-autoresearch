# Security Policy

## Threat Model

`agy-autoresearch` is a local developer automation tool that executes user- and agent-authored scripts inside your workspace and manages git history automatically:

- `run_experiment` executes `.auto/measure.sh` (or a configured command), optional `.auto/checks.sh`, and executable hooks under `.auto/hooks/{before,after}.sh`.
- On `keep`, `run_experiment` stages and commits code changes (excluding `.auto/` and legacy `autoresearch.*` files).
- On `discard`, `crash`, or `checks_failed`, `run_experiment` reverts working-tree changes (`git reset`, `git checkout`, `git clean -fd`) outside `.auto/`.
- `export` starts a local HTTP server bound strictly to `127.0.0.1` with `Host` header validation (`127.0.0.1`, `localhost`, `[::1]`) to mitigate DNS rebinding.

### Recommended Operational Safeguards

1. **Dedicated git branch or worktree is a prerequisite** (e.g. `git checkout -b autoresearch/<goal>` or `git worktree add`), never run directly on `main`/`master` with uncommitted work. Non-git directories auto-pause on the first non-keep result because changes cannot be reverted.
2. **Enable `"strictSafety": true` and `"scope": [...]` in `.auto/config.json`** to block `init_experiment` on default branches/dirty trees and to auto-pause before committing or reverting if any file outside `scope` was modified or created.
3. **Inspect `.auto/measure.sh`, `.auto/checks.sh`, and `.auto/hooks/*.sh`** before resuming a session cloned or shared from an untrusted repository.
4. **Never put secrets** (API tokens, private keys, `.env` files) inside `.auto/` or stdout of benchmark/hook scripts — `.auto/` is committed to git and benchmark output may be persisted in local spill logs under `~/.cache/agy-autoresearch/`.

## Supported Versions

| Version | Supported |
| --- | --- |
| `0.x` (latest) | Yes |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as command guard bypasses, path traversal, arbitrary file deletion, or local server escapes).

Instead, report privately via GitHub Security Advisories on the repository (`Security` → `Report a vulnerability`), including:

- Affected version and OS / Node.js version
- Minimal reproduction steps or proof-of-concept
- Expected vs. actual impact

We aim to acknowledge reports within 48 hours and provide a fix or mitigation plan promptly.
