# agy-autoresearch — Agent Install & Setup Guide

You are an AI coding agent asked to install and verify `agy-autoresearch` for the user.
Follow these steps directly. Do not modify repository source files unless the user explicitly asks to develop `agy-autoresearch`.

## 1. Check Prerequisites

Verify the local environment supports `agy-autoresearch` (macOS / Linux / WSL, Node.js `>= 22`, `git`, `bash`):

```bash
node -v
git --version
bash --version
agy --version
```

- If `node` is `< 22`, stop and tell the user Node.js `>= 22` is required.
- If `agy` is missing, `install` still copies the plugin files and runs MCP/hook self-checks, but tell the user to install or enable it under Antigravity **Customizations → Installed**.

## 2. Clone and Install

If you are not already inside a local checkout of `agy-autoresearch`, clone it to a clean directory (e.g. `~/.local/src/agy-autoresearch` or a folder of the user's choice), then run the transactional installer:

```bash
git clone https://github.com/zouyee/agy-autoresearch.git ~/.local/src/agy-autoresearch
node ~/.local/src/agy-autoresearch/bin/agy-autoresearch.mjs install
```

What `install` does automatically:
1. Stages runtime files into `~/.gemini/config/plugins/agy-autoresearch` (respecting `GEMINI_HOME`), keeping a `.bak` rollback copy.
2. Runs `agy plugin validate --strict` and `agy plugin enable agy-autoresearch` when `agy` is on `PATH`.
3. Starts the installed MCP server (`init_experiment`, `run_experiment`, `autoresearch`) and runs the `SessionStart` hook as a live self-check.
4. Rolls back automatically if any check fails.

Optional: if the user also wants the `agy-autoresearch` CLI on their `PATH` (for `status`, `pause`, `resume`, `export`, `doctor`), run:

```bash
npm --prefix ~/.local/src/agy-autoresearch link
```

## 3. Verify Installation

Run `doctor` and check `agy plugin list`:

```bash
node ~/.local/src/agy-autoresearch/bin/agy-autoresearch.mjs doctor
agy plugin list
```

Confirm:
- All required checks print `✓` (`Node.js`, `git`, `bash`, `agy plugin validate --strict`, `MCP server "autoresearch"`, `SessionStart hook`).
- `agy plugin list` shows `agy-autoresearch (enabled, ...)`.

## 4. Hand Off to the User

Tell the user:
1. Installation succeeded (summarize the `doctor` output).
2. **Start a new Antigravity session** so the newly installed MCP tools, skills, rule, and `SessionStart` hook are loaded.
3. In the target project they want to optimize, create a dedicated git branch first (`git checkout -b autoresearch/<goal>`), then say:
   ```text
   autoresearch: <what to optimize and what correctness checks to keep>
   ```

## Updating or Uninstalling

```bash
# Update from git (MCP code updates hot-reload automatically on the next tool call)
git -C ~/.local/src/agy-autoresearch pull --ff-only
node ~/.local/src/agy-autoresearch/bin/agy-autoresearch.mjs install

# Uninstall cleanly
node ~/.local/src/agy-autoresearch/bin/agy-autoresearch.mjs uninstall
```

## Contributing / Developing

If the user wants to modify `agy-autoresearch` itself, read [CONTRIBUTING.md](CONTRIBUTING.md) and run `npm run check && npm test` before installing.
