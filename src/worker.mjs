// Background experiment runner.
// agy drops tool results after 180 s, while pi's default benchmark timeout is 600 s. So every
// run_experiment executes in a detached worker process; the tool waits up to the call budget
// and, if the run is still going, returns "still running". The next run_experiment call
// attaches to the same run instead of starting a new one. Pause kills the worker (= pi's Esc).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runExperiment, resolveWorkDir } from "./experiment.mjs";
import { runtimeDir, readRuntime, writeRuntime, isAlive, workerLogPath } from "./state.mjs";
import { formatDuration } from "./timing.mjs";

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "agy-autoresearch.mjs");
export const CALL_BUDGET_MS = 150000;
const POLL_MS = 200;

function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

const ABORTED_RESULT = {
  logged: false,
  aborted: true,
  text: "⏸ Experiment aborted (autoresearch paused). Nothing was logged; the working tree was not committed or reverted.",
};

function readWorkerLogTail(workDir) {
  try {
    const p = workerLogPath(workDir);
    if (!fs.existsSync(p)) return "";
    const txt = fs.readFileSync(p, "utf8").trim();
    if (!txt) return "";
    return txt.split("\n").slice(-20).join("\n").slice(-1500);
  } catch {
    return "";
  }
}

/** Entry point of `agy-autoresearch worker <job.json>`. */
export async function workerMain(jobFile) {
  const job = readJson(jobFile);
  if (!job) process.exit(2);
  const workDir = resolveWorkDir(job.cwd);
  const ac = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => ac.abort());
  const onBenchPid = (benchPid) => {
    writeRuntime(workDir, (cur) => (cur.worker?.id === job.id ? { worker: { ...cur.worker, benchPid } } : {}));
  };
  let result;
  try {
    result = await runExperiment(job.params, job.cwd, { signal: ac.signal, onBenchPid });
  } catch (e) {
    result = e?.message === "aborted" ? ABORTED_RESULT : { logged: false, text: `💥 run_experiment internal error: ${e?.stack || e}` };
  }
  writeJson(job.resultFile, result);
  process.exit(0);
}

function spawnWorker(params, cwd, workDir) {
  const dir = runtimeDir(workDir);
  const id = crypto.randomBytes(6).toString("hex");
  const jobFile = path.join(dir, `job-${id}.json`);
  const resultFile = path.join(dir, `result-${id}.json`);
  writeJson(jobFile, { id, params, cwd, resultFile });
  let errFd = null;
  try {
    errFd = fs.openSync(workerLogPath(workDir), "w");
  } catch {
    errFd = null;
  }
  let child;
  try {
    child = spawn(process.execPath, [BIN, "worker", jobFile], {
      cwd: workDir,
      detached: true,
      stdio: ["ignore", "ignore", errFd ?? "ignore"],
    });
  } finally {
    if (errFd !== null) {
      try {
        fs.closeSync(errFd);
      } catch {
        /* ignore */
      }
    }
  }
  child.unref();
  const worker = { id, pid: child.pid, benchPid: null, startedAt: Date.now(), description: params.description || "", jobFile, resultFile };
  writeRuntime(workDir, { worker, lastResult: null });
  return worker;
}

function cleanup(workDir, worker, result) {
  for (const f of [worker.jobFile, worker.resultFile]) fs.rmSync(f, { force: true });
  writeRuntime(workDir, (cur) => {
    const patch = {};
    if (cur.worker?.id === worker.id) patch.worker = null;
    // Kept so a second waiter (or a retry after a lost tool result) can still read it.
    if (result) patch.lastResult = { id: worker.id, description: worker.description, finishedAt: Date.now(), ...result };
    return patch;
  });
}

/** Wait for the worker's result until `deadline`. Returns the result or null if still running. */
async function waitFor(workDir, worker, deadline) {
  for (;;) {
    const r = readJson(worker.resultFile);
    if (r) {
      cleanup(workDir, worker, r);
      return r;
    }
    if (!isAlive(worker.pid)) {
      // Died without a result (killed hard, crashed): re-check once for a late rename.
      const late = readJson(worker.resultFile);
      if (late) {
        cleanup(workDir, worker, late);
        return late;
      }
      const last = readRuntime(workDir).lastResult;
      if (last?.id === worker.id) return last; // another waiter or abortWorker already recorded it
      cleanup(workDir, worker);
      const tail = readWorkerLogTail(workDir);
      return {
        logged: false,
        text:
          "💥 Experiment worker exited without a result. Nothing was logged; check the working tree with git status before the next run." +
          (tail ? `\n\n── worker stderr ──\n${tail}` : ""),
      };
    }
    if (Date.now() >= deadline) return null;
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
}

function stillRunning(worker) {
  const elapsed = formatDuration((Date.now() - worker.startedAt) / 1000);
  return (
    `⏳ Experiment still running (${elapsed}): ${worker.description || "(no description)"}\n` +
    `Call run_experiment again with {"description": "${(worker.description || "").replace(/"/g, "'")}", "wait": true} to keep waiting for this run. ` +
    `Do not edit files in scope meanwhile; the result is logged, committed or reverted when it finishes.`
  );
}

/** The run_experiment tool: start (or attach to) a background run and wait within the call budget. */
export async function runExperimentTool(params, cwd, { preflight }) {
  const workDir = resolveWorkDir(cwd);
  const budget = Number(process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS) || CALL_BUDGET_MS;
  const deadline = Date.now() + Math.max(1000, budget - 10000);
  let worker = readRuntime(workDir).worker;
  let note = "";
  if (worker && !isAlive(worker.pid) && !fs.existsSync(worker.resultFile)) {
    cleanup(workDir, worker);
    worker = null;
  }
  if (!worker && params.wait === true) {
    const last = readRuntime(workDir).lastResult;
    if (last) return { ok: last.logged || !!last.aborted, text: `(result of the run that already finished)\n${last.text}` };
    return { ok: false, text: "No experiment is running and no finished result is waiting. Call run_experiment without wait to start one." };
  }
  if (worker) {
    if (params.description && worker.description && params.description !== worker.description) {
      note = `Note: run "${worker.description}" was already in progress; returning its result. Your new description was not started.\n\n`;
    }
  } else {
    const refused = preflight(params, cwd);
    if (refused) return { ok: false, text: refused };
    // Two concurrent calls must not start two runs on one working tree.
    const lock = path.join(runtimeDir(workDir), "spawn.lock");
    let fd;
    try {
      fd = fs.openSync(lock, "wx");
    } catch {
      const stale = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0) > 30000;
      if (stale) fs.rmSync(lock, { force: true });
      return { ok: false, text: "❌ Another run_experiment call is starting a run right now. Call run_experiment again (not in parallel) to wait for it." };
    }
    try {
      worker = readRuntime(workDir).worker;
      if (!worker || !isAlive(worker.pid)) worker = spawnWorker(params, cwd, workDir);
    } finally {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
    }
  }
  const r = await waitFor(workDir, worker, deadline);
  if (!r) return { ok: true, text: stillRunning(worker) };
  return { ok: r.logged || !!r.aborted, text: note + r.text };
}

function hardKill(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

/** Kill a running worker (pause/finalize/clear). Returns true if one was running. */
export async function abortWorker(workDir) {
  const worker = readRuntime(workDir).worker;
  if (!worker) return false;
  const alive = isAlive(worker.pid);
  if (alive) {
    try {
      process.kill(worker.pid, "SIGTERM");
    } catch {
      /* gone */
    }
    const until = Date.now() + 5000;
    while (isAlive(worker.pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    const latest = readRuntime(workDir).worker;
    const benchPid = latest?.id === worker.id ? latest.benchPid : worker.benchPid;
    if (isAlive(worker.pid)) hardKill(worker.pid);
    if (benchPid && isAlive(benchPid)) hardKill(benchPid);
  }
  cleanup(workDir, worker, alive ? ABORTED_RESULT : undefined);
  return alive;
}
