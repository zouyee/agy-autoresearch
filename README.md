# agy-autoresearch

[English](README.md) | [简体中文](README.zh-CN.md)

Autonomous experiment loop for **Google Antigravity (`agy`)**: propose a hypothesis → edit code → run the benchmark → auto-commit improvements, auto-revert regressions → repeat.

- **Zero runtime dependencies** — pure Node.js (`>= 22`), macOS & Linux (WSL on Windows)
- **Built for unattended overnight loops** — detached background workers survive tool-call timeouts; strict process-group cleanup (`SIGTERM` → `SIGKILL`) prevents orphan processes
- **Hot-reloading MCP server** — thin stdio proxy swaps in updated tool code automatically on the next call (even across `install`'s atomic directory swap) with blue-green rollback on boot failure
- **Safe git & state isolation** — `.auto/` learnings are committed separately from code; file-locked runtime state stays out of git; verified step-by-step reverts auto-pause on failure
- **Full observability & clean review** — marginal confidence scoring, custom `TIMING` spans, live `127.0.0.1` SSE dashboard, lifecycle hooks, and `finalize.sh` branch splitting

---

## Architecture

```text
Antigravity Agent
  │  MCP stdio (NDJSON / Content-Length)
  ▼
bin/agy-autoresearch.mjs serve (src/mcp.mjs)
  ├── init_experiment  ──▶ .auto/log.jsonl (config segment) + git safety check
  ├── run_experiment   ──▶ detached worker (src/worker.mjs)
  │                          ├── .auto/measure.sh  (METRIC + TIMING)
  │                          ├── .auto/checks.sh   (optional correctness gate)
  │                          ├── git commit (keep) or verified revert (discard/crash)
  │                          ├── git commit .auto/ (learnings isolated from code)
  │                          └── .auto/hooks/{after,before}.sh
  └── autoresearch     ──▶ start / status / pause / resume / finalize / clear / export / summary
                             └── 127.0.0.1 SSE dashboard (assets/template.html)

SessionStart hook (hooks.json) ──▶ rehydrates persisted summary into fresh sessions
Runtime state (never in git)   ──▶ ~/.cache/agy-autoresearch/<workspace-hash>/
```

---

## Quick Start

### 1. Install the plugin

#### Option A — Let your AI agent install it

Paste this into Antigravity (or any coding agent):

```text
Read https://raw.githubusercontent.com/zouyee/agy-autoresearch/main/agent.md and install agy-autoresearch for me.
```

*(If you already cloned the repo locally, simply tell your agent: `Read agent.md and install agy-autoresearch`.)*

#### Option B — Manual install

```bash
git clone https://github.com/zouyee/agy-autoresearch.git
node agy-autoresearch/bin/agy-autoresearch.mjs install
node agy-autoresearch/bin/agy-autoresearch.mjs doctor
```

`install` stages a clean copy into `~/.gemini/config/plugins/agy-autoresearch` (respecting `GEMINI_HOME`), runs `agy plugin validate --strict` and `agy plugin enable` when `agy` is available, and self-checks both the live MCP server and `SessionStart` hook (rolling back automatically if any check fails).

Start a **new Antigravity session** to load the tools, skills, and hook.

### 2. Start an optimization loop

Create a dedicated branch first:

```bash
git checkout -b autoresearch/optimize-tests
```

Then ask Antigravity:

```text
autoresearch: optimize unit test runtime, monitor correctness
```

The agent calls `autoresearch {action:"start"}`, loads the `autoresearch-create` skill, initializes `.auto/log.jsonl`, writes `.auto/prompt.md` + `.auto/measure.sh` (+ optional `.auto/checks.sh`), establishes the baseline, and loops autonomously.

At any time you can say **"pause"**, **"resume"**, **"show results"**, **"open the dashboard"**, or **"finalize"** — or control the session directly from the terminal.

---

## MCP Tools

| Tool | Description |
| --- | --- |
| `init_experiment` | Set session name, primary metric, unit, and direction (`lower` / `higher`). Appends a config header to `.auto/log.jsonl`; calling again starts a new segment and resets the baseline. Warns on `main`/`master` or dirty trees (or blocks when `strictSafety: true`). |
| `run_experiment` | Execute `.auto/measure.sh` (mandatory when present; shell chaining refused), then optional `.auto/checks.sh`; parse `METRIC`/`TIMING`; decide `keep` / `discard` / `crash` / `checks_failed`; commit code on `keep` or verify full revert otherwise; commit `.auto/` learnings separately; run hooks. Long runs continue in a detached worker and attach via `wait: true`. |
| `autoresearch` | Loop control actions: `start`, `status`, `pause`, `resume`, `off`, `finalize`, `clear`, `export`, `summary`, `help`. |

## Skills

- **`autoresearch-create`** — Gather goal and metric, author `.auto/prompt.md`, `.auto/measure.sh`, and `.auto/checks.sh`, and run the loop.
- **`autoresearch-finalize`** — Split kept experiments into clean, non-overlapping, reviewable branches from merge-base and verify the union matches `HEAD`.
- **`autoresearch-hooks`** — Write `.auto/hooks/before.sh` and `.auto/hooks/after.sh`, with 9 runnable examples (anti-thrash, idea rotation, research search, learnings journal, auto-tag, macOS notifications).

---

## CLI Reference

> Tip: run `npm link` inside the repo (or `npm i -g agy-autoresearch` once published) to put `agy-autoresearch` on your `PATH`; otherwise invoke `node /path/to/agy-autoresearch/bin/agy-autoresearch.mjs <command>`.

```bash
agy-autoresearch status [dir]               # Results table, baseline/best, confidence
agy-autoresearch summary [dir]              # Full persisted session summary
agy-autoresearch pause [dir]                # Pause loop & abort any active worker
agy-autoresearch resume [dir]               # Resume a paused session
agy-autoresearch export [dir]               # Serve live SSE browser dashboard until Ctrl-C
agy-autoresearch doctor [dir] [--dir d]     # Check Node, git, bash, plugin, MCP, hook & session
agy-autoresearch install [--dir d] [--dry-run]
agy-autoresearch uninstall [--dir d]
agy-autoresearch run <tool> '<json|@file|->' # Direct tool invocation (e.g. swarm workers)
agy-autoresearch --version
```

---

## Configuration (`.auto/config.json`)

```json
{
  "workingDir": "/path/to/project",
  "maxIterations": 50,
  "strictSafety": true,
  "scope": ["src/", "bench/"]
}
```

| Field | Type | Description |
| --- | --- | --- |
| `workingDir` | `string` | Redirect session files, commands, and git ops (absolute or relative to workspace root). |
| `maxIterations` | `number` | Hard experiment ceiling for the current segment before auto-stopping. |
| `strictSafety` | `boolean` | When `true`, `init_experiment` refuses to start on `main`/`master` or with uncommitted changes outside `.auto/`. |
| `scope` | `string[]` | Optional path prefixes (relative to `workingDir`) the loop is allowed to modify. If any tracked or untracked change falls outside `scope`, `run_experiment` skips commit/revert and auto-pauses. |

---

## Compatibility & Differences with `pi-autoresearch`

`agy-autoresearch` is session-format compatible with [pi-autoresearch](https://github.com/davebcn87/pi-autoresearch) v2.0.0 — existing `.auto/` sessions can be resumed directly. Because Antigravity plugins expose MCP tools, skills, rules, and hooks (rather than slash commands, TUI widgets, or compaction hooks), a few mechanisms are adapted:

| `pi-autoresearch` | `agy-autoresearch` |
| --- | --- |
| `/autoresearch <subcommand>` | `autoresearch` MCP tool `action` (or CLI `pause`/`resume`/`status`/`export`) |
| Inline TUI widget & fullscreen dashboard | `autoresearch {action:"status"}` markdown table; browser SSE dashboard (`export`) preserved |
| `Esc` aborts current run and pauses | `pause` tool action or `agy-autoresearch pause` terminates the background worker & benchmark process group without logging |
| Single 600s foreground call | Detached background worker; tool waits up to 140s (staying under agy's 180s tool timeout) and returns `"still running"` — follow up with `wait: true` to attach to the same run |
| Hook stdout injected as steer message | Appended to tool output under `── before hook ──` / `── after hook ──` |
| Compaction hook (`compactEvery`, `compactAtPercent`, `compactAtTokens`) | `SessionStart` hook injects the same deterministic summary into new sessions; call `summary` mid-session (`compact*` options are not used) |
| Active/paused state in pi session | File-locked JSON under `~/.cache/agy-autoresearch/<hash>/state.json` (never committed to git) |
| Auto-resume guards (200 turns / >20 consecutive failures) | Same two limits enforced automatically and auto-pause the loop |

---

## Safety & Security

`run_experiment` executes `.auto/measure.sh`, `.auto/checks.sh`, and `.auto/hooks/*.sh`, and automatically commits or reverts code changes.

- **Prerequisite:** always run autonomous loops in a dedicated git branch or worktree with a clean working tree (enable `"strictSafety": true` and optionally `"scope": [...]` in `.auto/config.json`). Non-git directories auto-pause on the first non-keep result since changes cannot be reverted.
- If a git commit, git revert, or `scope` check fails, `agy-autoresearch` **auto-pauses immediately** so uncommitted or out-of-scope files are never overwritten or leaked into subsequent runs.
- Review `.auto/` scripts before resuming sessions from untrusted repos.
- See [SECURITY.md](SECURITY.md) for the full threat model and vulnerability reporting instructions.

---

## Development & Testing

```bash
npm run check                # Syntax-check all .mjs modules
npm test                     # Node unit/behavior/regression/upstream tests + finalize.sh tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for architecture notes and contribution guidelines.

---

## Acknowledgments

This project stands on the shoulders of two pioneering open-source projects:

- **[pi-autoresearch](https://github.com/davebcn87/pi-autoresearch)** (by David Cortés & Tobi Lutke) — `agy-autoresearch` is a direct port of `pi-autoresearch` v2.0.0 to Google Antigravity, adopting its `.auto/` session format, `METRIC`/`TIMING` protocol, marginal confidence math, lifecycle hooks, live SSE dashboard, `finalize.sh` branch splitter, and upstream unit tests.
- **[autoresearch](https://github.com/karpathy/autoresearch)** (by Andrej Karpathy) — the original autonomous experiment-loop concept that sparked this entire family of agent-driven optimization workflows.

## License

MIT — see [LICENSE](LICENSE) and [NOTICE](NOTICE).
