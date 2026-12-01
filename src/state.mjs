// Loop runtime state: active / paused / finalized, the iteration timing window and the
// background worker. pi keeps this in its session entries; agy has no such store, so it
// lives per working directory under ~/.cache/agy-autoresearch/<hash>/ (never in git).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export function runtimeDir(workDir) {
  let real = workDir;
  try {
    real = fs.realpathSync.native(workDir);
  } catch {
    /* keep as-is */
  }
  const base = process.env.AGY_AUTORESEARCH_CACHE_DIR || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "agy-autoresearch");
  const dir = path.join(base, crypto.createHash("sha1").update(real).digest("hex").slice(0, 16));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const statePath = (workDir) => path.join(runtimeDir(workDir), "state.json");

const DEFAULT = { active: false, paused: false, finalized: false, iterationStartedAt: null, runsSinceActivation: 0, worker: null };

export function readRuntime(workDir) {
  try {
    return { ...DEFAULT, ...JSON.parse(fs.readFileSync(statePath(workDir), "utf8")) };
  } catch {
    return { ...DEFAULT };
  }
}

export function writeRuntime(workDir, patch) {
  const next = { ...readRuntime(workDir), ...patch };
  const file = statePath(workDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next));
  fs.renameSync(tmp, file);
  return next;
}

export function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** The running worker, or null (stale records of dead workers are cleared). */
export function liveWorker(workDir) {
  const rt = readRuntime(workDir);
  if (!rt.worker) return null;
  if (isAlive(rt.worker.pid)) return rt.worker;
  return null;
}
