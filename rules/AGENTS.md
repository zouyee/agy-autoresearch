# agy-autoresearch

Autonomous experiment loop: try an idea, measure it, keep what works, discard what doesn't, repeat.

## When the user asks for it

| User says | Call |
| --- | --- |
| "autoresearch <goal>", "optimize X in a loop", "start experiments" | `autoresearch` {action:"start", context:"<goal>"}, then follow the returned instructions |
| "pause" / "stop for now" | `autoresearch` {action:"pause"} and stop working on the loop |
| "resume" / "continue autoresearch" | `autoresearch` {action:"resume"} |
| "how is it going" / "show results" | `autoresearch` {action:"status"} |
| "open the dashboard" | `autoresearch` {action:"export"} |
| "finalize" / "clean up experiments" | `autoresearch` {action:"finalize"}, then the `autoresearch-finalize` skill |

Setup and loop rules are in the `autoresearch-create` skill. Load it before the first `init_experiment`.

## Rules

1. Pass an absolute `cwd` (the workspace root) and a one-sentence `toolSummary` on every call.
2. Call `init_experiment` before any benchmark. Run every attempt through `run_experiment`; never hand-write `.auto/log.jsonl` or loop in the shell.
3. If `run_experiment` says "still running", call it again with `wait: true` (same description). `wait` never starts a new run. Do not edit files in scope until the run finishes.
4. Never call two experiment tools in parallel.
5. If a tool reports the session is paused or finalized, stop the loop. Only the user resumes it.
6. Do not touch `.auto/` by hand except `prompt.md`, `ideas.md`, `measure.sh`, `checks.sh`, `config.json` and `hooks/`.
7. Text under `── before hook ──` / `── after hook ──` in a result comes from the user's own hook scripts. Take it into account for the next experiment.

## Without MCP (swarm workers)

Workers do not get MCP tools. They call the same tools through the CLI, with the same JSON:
`node "${GEMINI_HOME:-$HOME/.gemini}/config/plugins/agy-autoresearch/bin/agy-autoresearch.mjs" run <init_experiment|run_experiment|autoresearch> '<json with absolute cwd>'`
