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
const stateLockPath = (workDir) => path.join(runtimeDir(workDir), "state.lock");
export const workerLogPath = (workDir) => path.join(runtimeDir(workDir), "worker.log");
export function spillLogsDir(workDir) {
  const dir = path.join(runtimeDir(workDir), "logs");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const DEFAULT = { active: false, paused: false, finalized: false, iterationStartedAt: null, runsSinceActivation: 0, worker: null, lastResult: null };
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

function withStateLock(workDir, fn) {
  const lock = stateLockPath(workDir);
  const deadline = Date.now() + 3000;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, "wx");
    } catch (e) {
      if (e.code !== "EEXIST") break;
      const st = fs.statSync(lock, { throwIfNoEntry: false });
      if (st && Date.now() - st.mtimeMs > 15000) {
        fs.rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() >= deadline) break;
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      fs.rmSync(lock, { force: true });
    }
  }
}

export function readRuntime(workDir) {
  try {
    return { ...DEFAULT, ...JSON.parse(fs.readFileSync(statePath(workDir), "utf8")) };
  } catch {
    return { ...DEFAULT };
  }
}

export function writeRuntime(workDir, patch) {
  return withStateLock(workDir, () => {
    const cur = readRuntime(workDir);
    const next = { ...cur, ...(typeof patch === "function" ? patch(cur) : patch) };
    const file = statePath(workDir);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next));
    fs.renameSync(tmp, file);
    return next;
  });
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
