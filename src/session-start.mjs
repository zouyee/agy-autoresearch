// SessionStart hook. pi auto-activates a same-directory session when `.auto/prompt.md` or the
// log exists and rehydrates from persisted state after compaction. agy's equivalent is to
// inject the deterministic summary at session start. Fail-open: any problem prints `{}`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasSessionFiles } from "./paths.mjs";
import { resolveWorkDir, readActiveLock } from "./experiment.mjs";
import { readRuntime } from "./state.mjs";
import { buildSummary } from "./summary.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MAX_CHARS = 24000;

/** Antigravity sends `workspacePaths` / `workspaceRoots`; home, `/` and plugin dirs are never a workspace. */
export function workspaceOf(input = {}, home = os.homedir()) {
  const list = (v) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []);
  const candidates = [...list(input.workspacePaths), ...list(input.workspace_paths), ...list(input.workspaceRoots), ...list(input.workspace_roots), ...list(input.cwd)].map((p) =>
    typeof p === "string" && p.startsWith("file://") ? fileURLToPath(p) : p,
  );
  for (const c of candidates) {
    if (typeof c !== "string" || !path.isAbsolute(c)) continue;
    const p = path.resolve(c);
    if (p === home || p === path.parse(p).root) continue;
    if (p === PLUGIN_ROOT || p.startsWith(PLUGIN_ROOT + path.sep)) continue;
    if (/[\\/](\.gemini[\\/](config[\\/])?plugins|\.agents[\\/]plugins)([\\/]|$)/.test(p)) continue;
    if (fs.statSync(p, { throwIfNoEntry: false })?.isDirectory()) return p;
  }
  return null;
}

/** Context text for a workspace, or null when there is no session or it was finalized. */
export function sessionContext(cwd) {
  const workDir = resolveWorkDir(cwd);
  if (!hasSessionFiles(workDir)) return null;
  const rt = readRuntime(workDir);
  if (rt.finalized) return null;
  if (rt.paused) {
    return `An autoresearch session exists in ${workDir} but is PAUSED. Do not run experiments unless the user asks to resume (tool \`autoresearch\` {action:"resume"}).`;
  }
  const lock = readActiveLock(workDir);
  const headerLines = [
    "# Autoresearch session detected",
    "",
    `Working directory: ${workDir}`,
  ];
  if (lock) {
    headerLines.push(
      `⚠️ ACTIVE EXPERIMENT RUNNING (PID ${lock.pid}, branch "${lock.branch || "unknown"}"): Do NOT edit files, stage, or run git commands in ${workDir} — autoresearch reverts the working tree on discard. For unrelated tasks, create a separate git worktree (e.g. \`git worktree add ../${path.basename(workDir)}-work -b <branch>\`).`,
    );
  }
  headerLines.push(
    "If the user asks to continue autoresearch (or gives no other task), resume the loop: call `autoresearch` {action:\"resume\"} and follow the `autoresearch-create` skill's loop rules.",
    "If the user asks for something unrelated, do that instead and leave the session untouched (use a separate git worktree if another session is actively iterating here so reverts cannot overwrite your edits).",
  );
  let text = buildSummary(workDir, {
    header: headerLines.join("\n"),
  });
  if (text.length > MAX_CHARS) text = `${text.slice(0, MAX_CHARS)}\n…[truncated; call autoresearch {action:"summary"} for the rest]`;
  return text;
}

export async function runSessionStart() {
  try {
    let input = {};
    if (!process.stdin.isTTY) {
      const raw = await new Promise((resolve) => {
        let s = "";
        const t = setTimeout(() => resolve(s), 300);
        process.stdin.on("data", (c) => (s += c));
        process.stdin.on("end", () => {
          clearTimeout(t);
          resolve(s);
        });
      });
      try {
        input = JSON.parse(raw || "{}");
      } catch {
        input = {};
      }
    }
    const cwd = workspaceOf(input);
    const text = cwd ? sessionContext(cwd) : null;
    process.stdout.write((text ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] }) : "{}") + "\n");
  } catch {
    process.stdout.write("{}\n");
  }
  process.exit(0);
}
