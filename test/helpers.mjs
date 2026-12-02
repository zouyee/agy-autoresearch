import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Keep runtime state out of the real ~/.cache and never open a browser.
process.env.AGY_AUTORESEARCH_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ar-cache-"));
process.env.AGY_AUTORESEARCH_NO_BROWSER = "1";
process.env.AGY_AUTORESEARCH_LOCK_WAIT_MS ||= "1000";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
for (const [k, v] of Object.entries(GIT_ENV)) if (k.startsWith("GIT_")) process.env[k] = v;

export const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: GIT_ENV }).trim();

/** Scratch git repo with `files` committed. */
export function repo(files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-ar-")));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    if (rel.endsWith(".sh")) fs.chmodSync(p, 0o755);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** measure.sh that reports METRIC total_ms from ./conf (N=…), optionally sleeping first. */
export const MEASURE = `#!/bin/bash
set -euo pipefail
source ./conf
[ -n "\${SLEEP:-}" ] && sleep "$SLEEP"
echo "METRIC total_ms=$N"
`;

export const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
export const write = (dir, rel, s) => fs.writeFileSync(path.join(dir, rel), s);
export const logRuns = (dir) =>
  read(dir, ".auto/log.jsonl")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => typeof e.run === "number");
