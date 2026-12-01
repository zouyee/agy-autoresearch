// Session file paths. Port of pi-autoresearch extensions/pi-autoresearch/paths.ts.
// All session files live under `.auto/`; legacy flat `autoresearch.*` files are still read
// when no `.auto/` layout exists.
import fs from "node:fs";
import path from "node:path";

export const AUTO_DIR = ".auto";
const CURRENT_HOOKS_DIR = "hooks";
const LEGACY_HOOKS_DIR = "autoresearch.hooks";

const SESSION_FILE_NAMES = {
  log: { current: "log.jsonl", legacy: "autoresearch.jsonl" },
  prompt: { current: "prompt.md", legacy: "autoresearch.md" },
  ideas: { current: "ideas.md", legacy: "autoresearch.ideas.md" },
  checks: { current: "checks.sh", legacy: "autoresearch.checks.sh" },
  measure: { current: "measure.sh", legacy: "autoresearch.sh" },
  config: { current: "config.json", legacy: "autoresearch.config.json" },
};

const currentSessionPath = (dir, kind) => path.join(dir, AUTO_DIR, SESSION_FILE_NAMES[kind].current);
const legacySessionPath = (dir, kind) => path.join(dir, SESSION_FILE_NAMES[kind].legacy);

function currentLayoutExists(dir) {
  for (const kind of Object.keys(SESSION_FILE_NAMES)) if (fs.existsSync(currentSessionPath(dir, kind))) return true;
  return fs.existsSync(path.join(dir, AUTO_DIR, CURRENT_HOOKS_DIR));
}

export function sessionFileCandidates(dir, kind) {
  return { current: currentSessionPath(dir, kind), legacy: legacySessionPath(dir, kind) };
}

/** Effective path: stay in `.auto/` once any current artifact exists, else fall back to legacy. */
export function sessionFilePath(dir, kind) {
  const c = sessionFileCandidates(dir, kind);
  if (currentLayoutExists(dir)) return c.current;
  return fs.existsSync(c.legacy) ? c.legacy : c.current;
}

export function hookScriptPath(workDir, stage) {
  const current = path.join(workDir, AUTO_DIR, CURRENT_HOOKS_DIR, `${stage}.sh`);
  const legacy = path.join(workDir, LEGACY_HOOKS_DIR, `${stage}.sh`);
  if (currentLayoutExists(workDir)) return current;
  return fs.existsSync(legacy) ? legacy : current;
}

export function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export const logPath = (d) => sessionFilePath(d, "log");
export const promptPath = (d) => sessionFilePath(d, "prompt");
export const ideasPath = (d) => sessionFilePath(d, "ideas");
export const checksPath = (d) => sessionFilePath(d, "checks");
export const measurePath = (d) => sessionFilePath(d, "measure");
export const configPath = (d) => sessionFilePath(d, "config");

/** True when the directory has a playbook or log, i.e. an autoresearch session exists. */
export function hasSessionFiles(dir) {
  return fs.existsSync(promptPath(dir)) || fs.existsSync(logPath(dir));
}
