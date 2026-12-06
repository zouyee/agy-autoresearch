// Experiment core: config, baseline/best/confidence math, init_experiment and the
// run_experiment pipeline (benchmark → checks → decide → git → log → hooks).
// Port of the corresponding parts of pi-autoresearch extensions/pi-autoresearch/index.ts.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { AUTO_DIR, logPath, measurePath, checksPath, configPath, ensureParentDir } from "./paths.mjs";
import { reconstructState, parseJsonlEntry, firstSuccessfulRun, firstComparableBaseline, inferMetricUnit } from "./jsonl.mjs";
import { TimingCollector, summarizeTiming, timingSummary, formatDuration } from "./timing.mjs";
import { formatNum, formatSize, truncateTail, isBetter } from "./format.mjs";
import { fireHook } from "./hooks.mjs";
import { readRuntime, writeRuntime, spillLogsDir, runtimeDir } from "./state.mjs";
import { run } from "./exec.mjs";

export class ToolError extends Error {}

export const EXPERIMENT_MAX_LINES = 10;
export const EXPERIMENT_MAX_BYTES = 4 * 1024;
const ROLLING_BYTES = 100 * 1024;
const MAX_SPILL_LOGS = 50;
const KILL_GRACE_MS = 1500;
const DENIED_METRIC_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const DEFAULT_BRANCHES = new Set(["main", "master"]);

// ---------------------------------------------------------------------------
// Cross-session active run lock (.auto/.running.lock)
// ---------------------------------------------------------------------------

export function runLockPath(workDir) {
  return path.join(runtimeDir(workDir), "running.lock");
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Return active lock metadata if another live process holds the lock, cleaning stale locks. */
export function readActiveLock(workDir) {
  const lp = runLockPath(workDir);
  try {
    if (!fs.existsSync(lp)) return null;
    const data = JSON.parse(fs.readFileSync(lp, "utf8"));
    if (data && isPidAlive(data.pid)) return data;
    fs.unlinkSync(lp);
  } catch {
    /* best effort */
  }
  return null;
}

function acquireRunLock(workDir, { branch, description } = {}) {
  const lp = runLockPath(workDir);
  ensureParentDir(lp);
  const payload = JSON.stringify({
    pid: process.pid,
    startedAt: Date.now(),
    branch: branch || "",
    description: (description || "").slice(0, 120),
  });
  fs.writeFileSync(lp, payload, "utf8");
}

function releaseRunLock(workDir) {
  const lp = runLockPath(workDir);
  try {
    if (!fs.existsSync(lp)) return;
    const data = JSON.parse(fs.readFileSync(lp, "utf8"));
    if (data?.pid === process.pid) fs.unlinkSync(lp);
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// Config (.auto/config.json, always read from the agent's cwd)
// ---------------------------------------------------------------------------

export function readConfig(cwd) {
  try {
    const p = configPath(cwd);
    if (!fs.existsSync(p)) return {};
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

export function readMaxExperiments(cwd) {
  const c = readConfig(cwd);
  return typeof c.maxIterations === "number" && c.maxIterations > 0 ? Math.floor(c.maxIterations) : null;
}

/**
 * Optional `scope` in config: path prefixes (relative to workingDir) the loop may change.
 * Returns a normalized array, or null when unset/empty (whole tree allowed, legacy behavior).
 */
export function readScope(cwd) {
  const c = readConfig(cwd);
  if (!Array.isArray(c.scope)) return null;
  const out = c.scope
    .filter((x) => typeof x === "string" && x.trim())
    .map((x) => x.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, ""))
    .filter((x) => x && x !== "." && !x.startsWith("../") && !path.isAbsolute(x));
  return out.length ? out : null;
}

/** True when repo-relative `file` falls under one of the scope prefixes. */
export function inScope(file, scope) {
  return scope.some((s) => file === s || file.startsWith(s + "/"));
}

/** `workingDir` in config redirects file I/O, commands and git. Relative paths resolve against cwd. */
export function resolveWorkDir(cwd) {
  const c = readConfig(cwd);
  if (!c.workingDir) return cwd;
  return path.isAbsolute(c.workingDir) ? c.workingDir : path.resolve(cwd, c.workingDir);
}

export function validateWorkDir(cwd) {
  const workDir = resolveWorkDir(cwd);
  if (workDir === cwd) return null;
  try {
    if (!fs.statSync(workDir).isDirectory()) return `workingDir "${workDir}" (from .auto/config.json) is not a directory.`;
  } catch {
    return `workingDir "${workDir}" (from .auto/config.json) does not exist.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// State math
// ---------------------------------------------------------------------------

export function loadState(workDir) {
  const p = logPath(workDir);
  return reconstructState(fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
}

export const currentResults = (results, segment) => results.filter((r) => r.segment === segment);

/** pi stops auto-resuming after more than this many trailing discards/crashes in a segment. */
export const CONSECUTIVE_FAILURE_OVERRIDE_LIMIT = 20;

/** pi's auto-resume ceiling. Here: runs since the loop was last started/resumed. */
export const AUTORESUME_TURN_LIMIT = 200;

/** Why the loop must stop on its own, or null. Same rules and messages as pi. */
export function autoResumeStopReasonFor({ autoResumeTurns, state }) {
  if (autoResumeTurns >= AUTORESUME_TURN_LIMIT) return `Autoresearch auto-resume limit reached (${AUTORESUME_TURN_LIMIT} turns)`;
  const failures = countConsecutiveDiscardOrCrashResults(state);
  if (failures > CONSECUTIVE_FAILURE_OVERRIDE_LIMIT) return `Autoresearch auto-resume stopped — ${failures} consecutive discards/crashes`;
  return null;
}

/** Count trailing discard/crash results in the current segment. */
export function countConsecutiveDiscardOrCrashResults(state) {
  let count = 0;
  for (let i = state.results.length - 1; i >= 0; i--) {
    const r = state.results[i];
    if (r.segment !== state.currentSegment) break;
    if (r.status === "discard" || r.status === "crash") count++;
    else break;
  }
  return count;
}

export function findBaselineMetric(results, segment) {
  return firstSuccessfulRun(results, segment)?.metric ?? null;
}

export function findBestMetric(results, segment, direction) {
  const kept = currentResults(results, segment).filter((r) => r.status === "keep").map((r) => r.metric);
  if (kept.length === 0) return null;
  return direction === "lower" ? Math.min(...kept) : Math.max(...kept);
}

function findBaselineSecondary(results, segment, knownMetrics) {
  const cur = currentResults(results, segment).filter((r) => r.status === "keep" || r.status === "discard");
  const base = { ...firstSuccessfulRun(cur, segment)?.metrics };
  for (const sm of knownMetrics || []) {
    if (base[sm.name] !== undefined) continue;
    for (const r of cur) {
      const v = (r.metrics ?? {})[sm.name];
      if (v !== undefined) {
        base[sm.name] = v;
        break;
      }
    }
  }
  return base;
}

function sortedMedian(values) {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

/**
 * Marginal confidence: gain of the best kept metric over the previous best kept metric
 * (or the baseline), divided by min(MAD of segment values, median adjacent step delta).
 * null with fewer than 3 data points or zero noise.
 */
export function computeConfidence(results, segment, direction) {
  const cur = currentResults(results, segment).filter((r) => (r.status === "keep" || r.status === "discard") && Number.isFinite(r.metric));
  if (cur.length < 3) return null;
  const values = cur.map((r) => r.metric);
  const median = sortedMedian(values);
  const mad = sortedMedian(values.map((v) => Math.abs(v - median)));
  const steps = [];
  for (let i = 1; i < values.length; i++) {
    const d = Math.abs(values[i] - values[i - 1]);
    if (d > 0) steps.push(d);
  }
  const stepMedian = steps.length ? sortedMedian(steps) : 0;
  const noise = mad > 0 && stepMedian > 0 ? Math.min(mad, stepMedian) : mad || stepMedian;
  if (noise === 0) return null;
  const baseline = findBaselineMetric(results, segment);
  if (baseline === null) return null;
  let best = null;
  let prev = null;
  for (const r of cur) {
    if (r.status !== "keep" || !Number.isFinite(r.metric)) continue;
    if (best === null) best = r.metric;
    else if (isBetter(r.metric, best, direction)) {
      prev = best;
      best = r.metric;
    }
  }
  if (best === null || best === baseline) return null;
  return Math.abs(best - (prev ?? baseline)) / noise;
}

export function sessionSnapshot(state) {
  return {
    metric_name: state.metricName,
    metric_unit: state.metricUnit,
    direction: state.bestDirection,
    baseline_metric: findBaselineMetric(state.results, state.currentSegment),
    best_metric: findBestMetric(state.results, state.currentSegment, state.bestDirection),
    run_count: state.results.length,
    goal: state.name ?? "",
  };
}

/** Last logged run entry from the jsonl, as written (for the before hook). */
export function readLastRun(workDir) {
  const p = logPath(workDir);
  if (!fs.existsSync(p)) return null;
  const lines = fs.readFileSync(p, "utf8").split("\n").filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const e = parseJsonlEntry(lines[i]);
    if (e && typeof e.run === "number") return e;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Output parsing and command guard
// ---------------------------------------------------------------------------

/** `METRIC name=value` lines. Last occurrence wins; non-finite values and prototype keys are dropped. */
export function parseMetricLines(output) {
  const metrics = new Map();
  const re = /^METRIC\s+([\w.µ]+)=(\S+)\s*$/gm;
  let m;
  while ((m = re.exec(output)) !== null) {
    if (DENIED_METRIC_NAMES.has(m[1])) continue;
    const v = Number(m[2]);
    if (Number.isFinite(v)) metrics.set(m[1], v);
  }
  return metrics;
}

/** When `.auto/measure.sh` exists only it may run: env/time/nice/nohup wrappers allowed, chaining refused. */
export function isMeasureCommand(command) {
  if (typeof command !== "string") return false;
  const trimmed = command.trim();
  if (!trimmed || /[\r\n;&|`<>]|\$\(/.test(trimmed)) return false;
  let cmd = trimmed.replace(/^(?:\w+=\S*\s+)+/, "");
  let prev;
  do {
    prev = cmd;
    cmd = cmd.replace(/^(?:env|time|nice|nohup)(?:\s+-\S+(?:\s+\d+)?)*\s+/, "");
  } while (cmd !== prev);
  return /^(?:(?:bash|sh|source)\s+(?:-\w+\s+)*)?(?:\/|\.{1,2}\/|[\w.-]+\/)*(?:autoresearch\.sh|\.auto\/measure\.sh)(?:\s|$)/.test(cmd);
}

async function isGitRepo(workDir) {
  const r = await git(workDir, ["rev-parse", "--is-inside-work-tree"], 5000);
  return r.code === 0 && r.stdout.trim() === "true";
}

async function inspectGitSafety(workDir) {
  if (!(await isGitRepo(workDir))) return { inGit: false, warnings: [] };
  const warnings = [];
  const br = await git(workDir, ["branch", "--show-current"], 5000);
  const branch = br.code === 0 ? br.stdout.trim() : "";
  if (branch && DEFAULT_BRANCHES.has(branch)) {
    warnings.push(`You are on branch "${branch}". Prefer a dedicated branch (e.g. git checkout -b autoresearch/<goal>) so reverts never touch ${branch}.`);
  }
  const st = await git(workDir, ["status", "--porcelain", "--", ".", ...GIT_EXCLUDES], 5000);
  if (st.code === 0 && st.stdout.trim()) {
    const count = st.stdout.trim().split("\n").length;
    warnings.push(`Working tree has ${count} uncommitted change(s) outside .auto/. Commit or stash them before running experiments, or the first discard/crash will revert them.`);
  }
  return { inGit: true, branch, warnings };
}

// ---------------------------------------------------------------------------
// init_experiment
// ---------------------------------------------------------------------------

export async function initExperiment(params, cwd) {
  const err = validateWorkDir(cwd);
  if (err) return { ok: false, text: `❌ ${err}` };
  if (typeof params.name !== "string" || !params.name.trim()) throw new ToolError("name is required");
  if (typeof params.metric_name !== "string" || !params.metric_name.trim()) throw new ToolError("metric_name is required");
  const workDir = resolveWorkDir(cwd);
  const cfg = readConfig(cwd);
  const safety = await inspectGitSafety(workDir);
  if (cfg.strictSafety === true && safety.warnings.length) {
    return { ok: false, text: `❌ strictSafety blocked init_experiment:\n${safety.warnings.map((w) => `- ${w}`).join("\n")}` };
  }
  const prior = loadState(workDir);
  const isReinit = prior.results.length > 0;
  const direction = params.direction === "higher" ? "higher" : "lower";
  const header = { type: "config", name: params.name, metricName: params.metric_name, metricUnit: params.metric_unit ?? "", bestDirection: direction };
  try {
    const jp = logPath(workDir);
    ensureParentDir(jp);
    fs.appendFileSync(jp, JSON.stringify(header) + "\n");
  } catch (e) {
    return { ok: false, text: `⚠️ Failed to write .auto/log.jsonl: ${e.message}` };
  }
  const rt = readRuntime(workDir);
  const wasInactive = !rt.active || rt.paused;
  writeRuntime(workDir, { active: true, paused: false, finalized: false, iterationStartedAt: Date.now(), runsSinceActivation: 0, lastResult: null });

  let steer = null;
  if (wasInactive) {
    steer = await fireHook({ event: "before", cwd: workDir, next_run: prior.results.length + 1, last_run: readLastRun(workDir), session: sessionSnapshot(loadState(workDir)) });
  }
  const max = readMaxExperiments(cwd);
  let text = `✅ Experiment initialized: "${header.name}"${isReinit ? " (re-initialized — previous results archived, new baseline needed)" : ""}\n`;
  text += `Metric: ${header.metricName} (${header.metricUnit || "unitless"}, ${direction} is better)`;
  if (max !== null) text += `\nMax iterations: ${max} (from .auto/config.json)`;
  if (workDir !== cwd) text += `\nWorking directory: ${workDir}`;
  if (safety.warnings.length) text += `\n${safety.warnings.map((w) => `⚠️ ${w}`).join("\n")}`;
  text += `\nConfig written to .auto/log.jsonl. Now run the baseline with run_experiment.`;
  if (steer) text += `\n\n── before hook ──\n${steer}`;
  return { ok: true, text };
}

// ---------------------------------------------------------------------------
// run_experiment pipeline
// ---------------------------------------------------------------------------

function killTree(pid, sig = "SIGTERM") {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* gone */
    }
  }
}

function killGraceMs() {
  const v = Number(process.env.AGY_AUTORESEARCH_KILL_GRACE_MS);
  return Number.isFinite(v) && v >= 50 ? v : KILL_GRACE_MS;
}

function spillLogPath(workDir) {
  const dir = spillLogsDir(workDir);
  try {
    const entries = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".log"))
      .map((f) => {
        const p = path.join(dir, f);
        return { p, m: fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0 };
      })
      .sort((a, b) => b.m - a.m);
    for (const old of entries.slice(MAX_SPILL_LOGS - 1)) fs.rmSync(old.p, { force: true });
  } catch {
    /* best effort */
  }
  return path.join(dir, `exp-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.log`);
}

/** Run the benchmark with streaming TIMING collection, a rolling tail and a full-output spill file. */
function runBenchmark(command, workDir, timeoutMs, collector, signal, onBenchPid) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const child = spawn("bash", ["-c", command], { cwd: workDir, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    if (child.pid) onBenchPid?.(child.pid);
    const chunks = [];
    let chunksBytes = 0;
    let total = 0;
    let tmp;
    let tmpStream;
    let killTimer = null;
    const terminate = () => {
      if (!child.pid) return;
      killTree(child.pid, "SIGTERM");
      if (!killTimer) {
        killTimer = setTimeout(() => child.pid && killTree(child.pid, "SIGKILL"), killGraceMs());
        killTimer.unref?.();
      }
    };
    const onData = (stream) => (data) => {
      collector.feed(data, stream);
      total += data.length;
      if (total > EXPERIMENT_MAX_BYTES && !tmp) {
        tmp = spillLogPath(workDir);
        tmpStream = fs.createWriteStream(tmp);
        for (const c of chunks) tmpStream.write(c);
      }
      if (tmpStream) tmpStream.write(data);
      chunks.push(data);
      chunksBytes += data.length;
      while (chunksBytes > ROLLING_BYTES && chunks.length > 1) chunksBytes -= chunks.shift().length;
    };
    child.stdout.on("data", onData("stdout"));
    child.stderr.on("data", onData("stderr"));
    const timer = timeoutMs > 0 ? setTimeout(() => ((timedOut = true), terminate()), timeoutMs) : null;
    const onAbort = () => terminate();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const done = () => {
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      onBenchPid?.(null);
      tmpStream?.end();
    };
    child.on("error", (e) => {
      done();
      reject(e);
    });
    child.on("close", (code) => {
      done();
      if (signal?.aborted) return reject(new Error("aborted"));
      resolve({ exitCode: code, timedOut, output: Buffer.concat(chunks).toString("utf8"), tempFilePath: tmp, totalBytes: total });
    });
  });
}

const GIT_EXCLUDES = [`:(exclude,glob)**/${AUTO_DIR}`, `:(exclude,glob)**/${AUTO_DIR}/**`, `:(exclude,glob)**/autoresearch.*`, `:(exclude,glob)**/autoresearch.*/**`];
const CLEAN_EXCLUDES = ["-e", AUTO_DIR, "-e", `**/${AUTO_DIR}/**`, "-e", "autoresearch.*", "-e", "**/autoresearch.*/**"];

const git = (workDir, args, timeoutMs = 10000) => run("git", args, { cwd: workDir, timeoutMs });

async function revertWorkingTree(workDir) {
  const hasHead = (await git(workDir, ["rev-parse", "--verify", "HEAD"], 5000)).code === 0;
  const tracked = await git(workDir, ["ls-files", "--", ".", ...GIT_EXCLUDES], 5000);
  const hasTracked = tracked.code === 0 && tracked.stdout.trim().length > 0;
  if (hasHead && hasTracked) {
    const reset = await git(workDir, ["reset", "-q", "HEAD", "--", ".", ...GIT_EXCLUDES]);
    if (reset.code !== 0) return { ok: false, reason: `git reset failed (exit ${reset.code}): ${(reset.stderr || reset.stdout || reset.error || "").trim().slice(0, 200)}` };
    const co = await git(workDir, ["checkout", "--", ".", ...GIT_EXCLUDES]);
    if (co.code !== 0) return { ok: false, reason: `git checkout failed (exit ${co.code}): ${(co.stderr || co.stdout || co.error || "").trim().slice(0, 200)}` };
  } else if (!hasHead && hasTracked) {
    const rm = await git(workDir, ["reset", "-q", "--", ".", ...GIT_EXCLUDES]);
    if (rm.code !== 0) return { ok: false, reason: `git reset failed (exit ${rm.code}): ${(rm.stderr || rm.stdout || rm.error || "").trim().slice(0, 200)}` };
  }
  const clean = await git(workDir, ["clean", "-fd", ...CLEAN_EXCLUDES]);
  if (clean.code !== 0) return { ok: false, reason: `git clean failed (exit ${clean.code}): ${(clean.stderr || clean.stdout || clean.error || "").trim().slice(0, 200)}` };
  const leftover = await git(workDir, ["status", "--porcelain", "--", ".", ...GIT_EXCLUDES], 5000);
  if (leftover.code !== 0) return { ok: false, reason: `git status check failed (exit ${leftover.code})` };
  if (leftover.stdout.trim()) return { ok: false, reason: `working tree still dirty after revert: ${leftover.stdout.trim().split("\n")[0].slice(0, 120)}` };
  return { ok: true };
}

/** Changed (tracked or untracked) paths relative to workDir, excluding session files. null on git error. */
async function changedPaths(workDir) {
  const r = await git(workDir, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".", ...GIT_EXCLUDES], 5000);
  if (r.code !== 0) return null;
  const toks = r.stdout.split("\0").filter(Boolean);
  const files = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    files.push(t.slice(3));
    if (t[0] === "R" || t[0] === "C") files.push(toks[++i]); // rename/copy source follows
  }
  // `git status` paths are relative to the repo root; make them relative to workDir.
  const top = await git(workDir, ["rev-parse", "--show-prefix"], 5000);
  const prefix = top.code === 0 ? top.stdout.trim() : "";
  return files.filter(Boolean).map((f) => (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f));
}

function appendPrevLearning(workDir, runNumber, learning) {
  try {
    const jp = logPath(workDir);
    if (!fs.existsSync(jp)) return;
    const lines = fs.readFileSync(jp, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      const e = parseJsonlEntry(line);
      if (e && e.run === runNumber) {
        const asi = e.asi && typeof e.asi === "object" && !Array.isArray(e.asi) ? e.asi : {};
        e.asi = { ...asi, learning };
        lines[i] = JSON.stringify(e);
        const tmp = `${jp}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
        fs.writeFileSync(tmp, lines.join("\n"));
        fs.renameSync(tmp, jp);
        return;
      }
    }
  } catch {
    /* best effort */
  }
}

/** Guards that refuse a run before anything executes. Returns an error text or null. */
export function preflight(params, cwd) {
  const err = validateWorkDir(cwd);
  if (err) return `❌ ${err}`;
  const workDir = resolveWorkDir(cwd);
  const activeLock = readActiveLock(workDir);
  if (activeLock && activeLock.pid !== process.pid) {
    return `🛑 Another autoresearch experiment is already running in ${workDir} (PID ${activeLock.pid}, branch "${activeLock.branch || "unknown"}"). Wait for it to finish or run unrelated work in a separate git worktree.`;
  }
  const rt = readRuntime(workDir);
  if (rt.paused) return "⏸ Autoresearch is paused. Do not run experiments; wait until the user asks to resume (autoresearch action \"resume\").";
  if (rt.finalized) return "🛑 Autoresearch was finalized for this directory. Call init_experiment to start a new session.";
  const state = loadState(workDir);
  if (!state.hasConfig) return "❌ No experiment session. Call init_experiment first (name, metric_name, metric_unit, direction).";
  const max = readMaxExperiments(cwd);
  if (max !== null && currentResults(state.results, state.currentSegment).length >= max) {
    return `🛑 Maximum experiments reached (${max}). The experiment loop is done. To continue, call init_experiment to start a new segment.`;
  }
  const mp = measurePath(workDir);
  const rel = path.relative(workDir, mp) || path.basename(mp);
  const command = typeof params.command === "string" && params.command.trim() ? params.command.trim() : fs.existsSync(mp) ? `./${rel}` : "";
  if (!command) return `❌ No command provided and no ${rel} found. Pass command or create .auto/measure.sh.`;
  if (fs.existsSync(mp) && !isMeasureCommand(command)) {
    return `❌ ${rel} exists — you must run it instead of a custom command.\n\nFound: ${mp}\nYour command: ${command}\n\nOmit command (defaults to ./${rel}) or pass command: "./${rel}".`;
  }
  return null;
}

/**
 * The whole experiment. Returns `{ logged, text }`. Throws Error("aborted") when `signal` fires
 * mid-run (nothing is logged, git untouched).
 */
export async function runExperiment(params, cwd, { signal, onStart, onBenchPid } = {}) {
  const refused = preflight(params, cwd);
  if (refused) return { logged: false, text: refused };
  const workDir = resolveWorkDir(cwd);
  const cfg = readConfig(cwd);
  const curBranchRes = await git(workDir, ["branch", "--show-current"], 5000);
  const curBranch = curBranchRes.code === 0 ? curBranchRes.stdout.trim() : "";
  if (cfg.strictSafety === true && DEFAULT_BRANCHES.has(curBranch)) {
    return {
      logged: false,
      text: `🛑 strictSafety: refusing to run experiment on default branch "${curBranch}". Switch to a dedicated branch or git worktree (e.g. git worktree add ../${path.basename(workDir)}-auto -b autoresearch/<goal>) so reverts never touch ${curBranch}.`,
    };
  }
  const description = typeof params.description === "string" && params.description.trim() ? params.description.trim() : "";
  acquireRunLock(workDir, { branch: curBranch, description });
  try {
    return await runExperimentLocked(params, cwd, workDir, { signal, onStart, onBenchPid });
  } finally {
    releaseRunLock(workDir);
  }
}

async function runExperimentLocked(params, cwd, workDir, { signal, onStart, onBenchPid } = {}) {
  const state = loadState(workDir);
  const max = readMaxExperiments(cwd);
  const mp = measurePath(workDir);
  const rel = path.relative(workDir, mp) || path.basename(mp);
  const command = typeof params.command === "string" && params.command.trim() ? params.command.trim() : `./${rel}`;
  const description = typeof params.description === "string" && params.description.trim() ? params.description.trim() : command;
  const timeoutMs = (params.timeout_seconds ?? 600) * 1000;

  const hadPriorRun = state.results.length > 0;
  const lastRunNumber = hadPriorRun ? state.results[state.results.length - 1].run : null;
  const prevLearning = typeof params.prev_learning === "string" ? params.prev_learning.trim() : "";

  const t0 = Date.now();
  onStart?.(t0);
  const automaticStart = `TIMING start run_experiment ${t0}`;
  const collector = new TimingCollector(t0);
  let bench;
  let runEndedAt;
  try {
    bench = await runBenchmark(command, workDir, timeoutMs, collector, signal, onBenchPid);
  } finally {
    runEndedAt = Date.now();
  }
  const spans = collector.finish(runEndedAt);
  spans.push({ name: "run_experiment", startedAt: t0, endedAt: runEndedAt, source: "automatic" });
  const { exitCode, timedOut, output, totalBytes } = bench;
  const durationSeconds = (runEndedAt - t0) / 1000;
  const benchmarkPassed = exitCode === 0 && !timedOut;

  let checksPass = null;
  let checksTimedOut = false;
  let checksOutput = "";
  let checksDuration = 0;
  const cp = checksPath(workDir);
  if (benchmarkPassed && fs.existsSync(cp)) {
    const ct0 = Date.now();
    const r = await run("bash", [cp], { cwd: workDir, timeoutMs: (params.checks_timeout_seconds ?? 300) * 1000, signal });
    checksDuration = (Date.now() - ct0) / 1000;
    checksTimedOut = r.timedOut;
    checksPass = r.code === 0 && !r.timedOut;
    checksOutput = r.error ? r.error : `${r.stdout}\n${r.stderr}`.trim();
    spans.push({ name: "checks", startedAt: ct0, endedAt: Date.now(), source: "automatic" });
  }
  if (signal?.aborted) throw new Error("aborted");
  const runTiming = { ...summarizeTiming(spans), warnings: [...collector.warnings] };

  let fullOutputPath = bench.tempFilePath;
  if (!fullOutputPath && (totalBytes > EXPERIMENT_MAX_BYTES || output.split("\n").length > EXPERIMENT_MAX_LINES)) {
    fullOutputPath = spillLogPath(workDir);
    fs.writeFileSync(fullOutputPath, output);
  }
  const llm = truncateTail(output, { maxLines: EXPERIMENT_MAX_LINES, maxBytes: EXPERIMENT_MAX_BYTES });

  const parsed = parseMetricLines(output);
  const parsedMetrics = parsed.size ? Object.fromEntries(parsed) : null;
  const parsedPrimary = parsed.get(state.metricName) ?? null;
  const parsedSecondary = {};
  for (const [k, v] of parsed) if (k !== state.metricName) parsedSecondary[k] = v;

  // Incompatible output: passed but no primary METRIC. Do not log, commit or revert.
  if (benchmarkPassed && checksPass !== false && parsedPrimary === null) {
    const keys = parsedMetrics ? Object.keys(parsedMetrics) : [];
    let t = `❌ Incompatible benchmark output — command exited 0 in ${formatDuration(durationSeconds)} but did not emit "METRIC ${state.metricName}=<number>".\n`;
    if (keys.length) t += `Found METRIC keys: ${keys.join(", ")} (expected "${state.metricName}").\n`;
    t += `Not logged yet; working tree was NOT committed or reverted. Fix the benchmark output format and re-run run_experiment.\n`;
    t += `${automaticStart}\nTIMING end run_experiment ${runEndedAt}\n⏱ ${timingSummary(runTiming)}\n\n${llm.content}`;
    if (llm.truncated && fullOutputPath) t += `\n\n[Truncated. Full output: ${fullOutputPath}]`;
    return { logged: false, text: t };
  }

  const prevBest = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  let status;
  let metric;
  if (!benchmarkPassed) {
    status = "crash";
    metric = 0;
  } else if (checksPass === false) {
    status = "checks_failed";
    metric = parsedPrimary ?? 0;
  } else {
    metric = parsedPrimary;
    const improved = prevBest === null || isBetter(metric, prevBest, state.bestDirection);
    const keepTie = params.keep_on_tie === true && prevBest !== null && metric === prevBest;
    status = improved || keepTie ? "keep" : "discard";
  }

  const rawAsi = params.asi && typeof params.asi === "object" && !Array.isArray(params.asi) ? { ...params.asi } : {};
  if (typeof params.hypothesis === "string" && params.hypothesis.trim() && !rawAsi.hypothesis) rawAsi.hypothesis = params.hypothesis.trim();
  if (Number.isInteger(params.revisits_run) && params.revisits_run > 0) rawAsi.revisits_run = params.revisits_run;
  if (status === "crash" && !rawAsi.rollback_reason) rawAsi.rollback_reason = timedOut ? `benchmark timeout (${formatDuration(durationSeconds)})` : `benchmark failed (exit ${exitCode})`;
  else if (status === "checks_failed" && !rawAsi.rollback_reason) rawAsi.rollback_reason = checksTimedOut ? `checks timeout (${formatDuration(checksDuration)})` : "checks.sh failed";
  const mergedAsi = Object.keys(rawAsi).length ? rawAsi : undefined;

  const rt = readRuntime(workDir);
  const loopEndedAt = Date.now();
  const fullTiming = { ...summarizeTiming(runTiming.spans, rt.iterationStartedAt ?? undefined, loopEndedAt), warnings: runTiming.warnings };
  writeRuntime(workDir, { iterationStartedAt: loopEndedAt });

  const secondaryMetrics = status === "crash" ? {} : parsedSecondary;
  const inGit = await isGitRepo(workDir);
  let commit = "";
  if (inGit) {
    const h = await git(workDir, ["rev-parse", "--short=7", "HEAD"], 5000);
    if (h.code === 0) commit = h.stdout.trim().slice(0, 7);
  }

  const experiment = {
    commit,
    metric,
    metrics: secondaryMetrics,
    status,
    description,
    timestamp: loopEndedAt,
    segment: state.currentSegment,
    confidence: null,
    asi: mergedAsi,
    timing: fullTiming,
    metricName: state.metricName,
    metricUnit: state.metricUnit,
    direction: state.bestDirection,
  };
  state.results.push(experiment);
  for (const name of Object.keys(secondaryMetrics)) {
    if (!state.secondaryMetrics.find((m) => m.name === name)) state.secondaryMetrics.push({ name, unit: inferMetricUnit(name) });
  }
  const baseline = findBaselineMetric(state.results, state.currentSegment);
  const confidence = computeConfidence(state.results, state.currentSegment, state.bestDirection);
  experiment.confidence = confidence;
  const segmentCount = currentResults(state.results, state.currentSegment).length;

  // Git: commit code on keep (excluding .auto/), revert code otherwise, always commit .auto/.
  let gitSummary = "";
  // Any reason here auto-pauses the loop after logging: the git tree no longer matches the log.
  const pauseReasons = [];
  const gitErrors = [];
  let scopeBlocked = false;
  const scope = inGit ? readScope(cwd) : null;
  if (scope) {
    const changed = await changedPaths(workDir);
    const outside = changed === null ? null : changed.filter((f) => !inScope(f, scope));
    if (outside === null || outside.length) {
      scopeBlocked = true;
      if (status === "keep") experiment.commit = "";
      const list = outside === null ? "(git status failed)" : outside.slice(0, 5).join(", ") + (outside.length > 5 ? ` … +${outside.length - 5} more` : "");
      gitSummary += `\n⚠️ Git: changes outside scope [${scope.join(", ")}]: ${list} — code was NOT ${status === "keep" ? "committed" : "reverted"}`;
      gitErrors.push(`out-of-scope changes: ${list}`);
      pauseReasons.push(`Changes outside the configured scope (${list}). Nothing was committed or reverted. Move or revert those files by hand, then resume`);
    }
  }
  if (!inGit) {
    if (status === "keep") gitSummary += `\n📝 Git: skipped (not a git repository)`;
    else {
      gitSummary += `\n⚠️ Git: not a git repository — code changes were NOT reverted (${status})`;
      pauseReasons.push(`Not a git repository, so the ${status} changes could not be reverted and would contaminate the next run. Undo them by hand (or move the project into git), then resume`);
    }
  } else if (status === "keep" && !scopeBlocked) {
    const resultData = { status, [state.metricName || "metric"]: metric, ...secondaryMetrics };
    const commitFail = (msg) => {
      gitSummary += `\n⚠️ Git commit failed: ${msg}`;
      gitErrors.push(`commit failed: ${msg}`);
      experiment.commit = "";
      pauseReasons.push(`Git commit of the kept change failed (${msg}). The change is still uncommitted in the working tree and a later discard would wipe it. Commit it by hand, then resume`);
    };
    const add = await git(workDir, ["add", "-A", "--", ".", ...GIT_EXCLUDES]);
    if (add.code !== 0) commitFail(`git add exit ${add.code}: ${(add.stdout + add.stderr).trim().slice(0, 200)}`);
    else {
      const diff = await git(workDir, ["diff", "--cached", "--quiet"]);
      if (diff.code === 0) gitSummary += `\n📝 Git: nothing to commit (code tree clean)`;
      else {
        const c = await git(workDir, ["commit", "-m", `${description}\n\nResult: ${JSON.stringify(resultData)}`]);
        const out = (c.stdout + c.stderr).trim();
        if (c.code === 0) {
          gitSummary += `\n📝 Git: committed — ${out.split("\n")[0] || ""}`;
          const s = await git(workDir, ["rev-parse", "--short=7", "HEAD"], 5000);
          const sha = s.stdout.trim();
          if (sha.length >= 7) experiment.commit = sha;
        } else commitFail(`git commit exit ${c.code}: ${out.slice(0, 200)}`);
      }
    }
  }

  if (prevLearning && lastRunNumber !== null) appendPrevLearning(workDir, lastRunNumber, prevLearning);

  if (gitErrors.length) experiment.asi = { ...(experiment.asi || {}), git_error: gitErrors.join("; ") };
  const entry = { run: state.results.length, ...experiment };
  if (!entry.asi) delete entry.asi;
  try {
    const jp = logPath(workDir);
    ensureParentDir(jp);
    fs.appendFileSync(jp, JSON.stringify(entry) + "\n");
  } catch (e) {
    gitSummary += `\n⚠️ Failed to write .auto/log.jsonl: ${e.message}`;
  }

  if (inGit && status !== "keep" && !scopeBlocked) {
    const rev = await revertWorkingTree(workDir);
    if (rev.ok) {
      gitSummary += `\n📝 Git: reverted code changes (${status}) — .auto/ preserved`;
    } else {
      gitSummary += `\n⚠️ Git revert failed: ${rev.reason}`;
      pauseReasons.push(`Git revert failed (${rev.reason}), so dirty code would contaminate future runs. Fix git state`);
    }
  }

  const sessionPaths = [];
  if (fs.existsSync(path.join(workDir, AUTO_DIR))) sessionPaths.push(AUTO_DIR);
  try {
    for (const name of fs.readdirSync(workDir)) if (name.startsWith("autoresearch.")) sessionPaths.push(name);
  } catch {
    /* ignore */
  }
  if (inGit && sessionPaths.length) {
    const stage = await git(workDir, ["add", "-A", "--", ...sessionPaths]);
    if (stage.code === 0) {
      const d = await git(workDir, ["diff", "--cached", "--quiet", "--", ...sessionPaths]);
      if (d.code !== 0) {
        const c = await git(workDir, ["commit", "-m", `chore(autoresearch): #${state.results.length} ${status} — ${description}`, "--", ...sessionPaths]);
        const out = (c.stdout + c.stderr).trim();
        gitSummary += c.code === 0 ? `\n📝 Git (.auto): committed learnings — ${out.split("\n")[0] || ""}` : `\n⚠️ Git (.auto) commit failed (exit ${c.code}): ${out.slice(0, 200)}`;
      }
    }
  }

  // Result text for the agent.
  const badge = status === "keep" ? "✅ KEEP" : status === "discard" ? "– DISCARD" : status === "checks_failed" ? "⚠️ CHECKS FAILED" : "💥 CRASH";
  let text = `${badge} #${state.results.length}: ${description}\n`;
  if (timedOut) text += `⏰ TIMEOUT after ${formatDuration(durationSeconds)}\n`;
  else if (!benchmarkPassed) text += `💥 Benchmark failed (exit code ${exitCode}) in ${formatDuration(durationSeconds)}\n`;
  else if (checksTimedOut) text += `⏰ Checks timeout (.auto/checks.sh) after ${formatDuration(checksDuration)}\n`;
  else if (checksPass === false) text += `💥 Checks failed (.auto/checks.sh) in ${formatDuration(checksDuration)}\n`;

  if (baseline !== null) {
    text += `Baseline ${state.metricName}: ${formatNum(baseline, state.metricUnit)}`;
    if (segmentCount > 1 && Number.isFinite(metric) && (status === "keep" || status === "discard")) {
      const deltas = [];
      if (prevBest !== null && prevBest !== 0 && metric !== prevBest) {
        const pb = (((metric - prevBest) / Math.abs(prevBest)) * 100).toFixed(1);
        deltas.push(`${metric > prevBest ? "+" : ""}${pb}% vs best`);
      }
      if (baseline !== 0 && metric !== baseline) {
        const p0 = (((metric - baseline) / Math.abs(baseline)) * 100).toFixed(1);
        deltas.push(`${metric > baseline ? "+" : ""}${p0}% vs baseline`);
      }
      text += ` | this: ${formatNum(metric, state.metricUnit)}${deltas.length ? ` (${deltas.join(", ")})` : ""}`;
    } else if (status === "keep" && Number.isFinite(metric)) text += ` (new baseline)`;
    text += "\n";
  }
  const original = firstComparableBaseline(state.results, state.metricName, state.metricUnit, state.bestDirection);
  if (original && original.segment !== state.currentSegment && original.metric !== 0 && status === "keep") {
    const pct = ((metric - original.metric) / Math.abs(original.metric)) * 100;
    text += `Overall: ${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from first baseline\n`;
  }
  text += `${automaticStart}\nTIMING end run_experiment ${runEndedAt}\n⏱ ${timingSummary(fullTiming)}\n`;
  if (collector.warnings.length) text += `Timing notes: ${collector.warnings.join("; ")}\n`;

  if (Object.keys(secondaryMetrics).length) {
    const bases = findBaselineSecondary(state.results, state.currentSegment, state.secondaryMetrics);
    const parts = Object.entries(secondaryMetrics).map(([name, value]) => {
      const unit = state.secondaryMetrics.find((m) => m.name === name)?.unit ?? "";
      let p = `${name}: ${formatNum(value, unit)}`;
      const bv = bases[name];
      if (bv !== undefined && state.results.length > 1 && bv !== 0) {
        const d = value - bv;
        p += ` (${d > 0 ? "+" : ""}${((d / Math.abs(bv)) * 100).toFixed(1)}%)`;
      }
      return p;
    });
    text += `Secondary: ${parts.join("  ")}\n`;
  }
  if (status === "keep" && confidence !== null) {
    const c = confidence.toFixed(1);
    if (confidence >= 2) text += `📊 Marginal confidence: ${c}× noise floor — gain over previous best is likely real\n`;
    else if (confidence >= 1) text += `📊 Marginal confidence: ${c}× noise floor — gain over previous best is marginal\n`;
    else text += `⚠️ Marginal confidence: ${c}× noise floor — gain over previous best is within noise. Consider a verification rerun.\n`;
  }
  text += `(${segmentCount} experiments${max !== null ? ` / ${max} max` : ""})${gitSummary}`;

  const missing = [];
  if (!rawAsi.hypothesis) missing.push("hypothesis");
  if (hadPriorRun && !prevLearning) missing.push("prev_learning");
  if (missing.length) text += `\n💡 Tip: optional run_experiment params ${missing.join(", ")} (plus keep_on_tie, revisits_run, asi) preserve structured learnings across reverts & compactions.`;

  const steers = [];
  const after = await fireHook({ event: "after", cwd: workDir, run_entry: entry, session: sessionSnapshot(state) });
  if (after) steers.push(["after", after]);

  const limitReached = max !== null && segmentCount >= max;
  const updatedRt = writeRuntime(workDir, (cur) => ({ runsSinceActivation: (cur.runsSinceActivation ?? 0) + 1 }));
  const turns = updatedRt.runsSinceActivation;
  const stopReason = autoResumeStopReasonFor({ autoResumeTurns: turns, state });
  if (pauseReasons.length) {
    text += `\n\n🛑 autoresearch is now paused: STOP the loop and report to the user.\n${pauseReasons.map((r) => `- ${r} with {action:"resume"}.`).join("\n")}`;
    writeRuntime(workDir, { active: false, paused: true, iterationStartedAt: null });
  } else if (limitReached) {
    text += `\n\n🛑 Maximum experiments reached (${max}). STOP the experiment loop now.`;
    writeRuntime(workDir, { active: false });
  } else if (stopReason) {
    // pi's auto-resume guards: pause instead of burning more turns on a stuck or runaway loop.
    text += `\n\n🛑 ${stopReason}. Autoresearch is now paused: STOP the loop and report to the user; they can resume with {action:"resume"}.`;
    writeRuntime(workDir, { active: false, paused: true, iterationStartedAt: null });
  } else if (readRuntime(workDir).active) {
    text +=
      "\n\nBefore choosing the next experiment, consider whether this result or discovery invalidates a previous discard's rollback reason. If so, name what changed and weigh a targeted retry against other candidates. Otherwise, move on. Don't revive a discarded idea without a changed assumption. Verification reruns to resolve measurement noise are separate." +
      "\n\n▶ CONTINUE NOW: do not stop, summarize or ask the user. Pick the next hypothesis, edit the files in scope and call run_experiment again in this same turn. Only a pause, finalize, or a 🛑 limit message ends the loop.";
    const before = await fireHook({ event: "before", cwd: workDir, next_run: state.results.length + 1, last_run: entry, session: sessionSnapshot(state) });
    if (before) steers.push(["before", before]);
  }

  text += `\n\n${llm.content}`;
  if (llm.truncated) {
    text += llm.truncatedBy === "lines" ? `\n\n[Showing last ${llm.outputLines} of ${llm.totalLines} lines.` : `\n\n[Showing last ${llm.outputLines} lines (${formatSize(EXPERIMENT_MAX_BYTES)} limit).`;
    if (fullOutputPath) text += ` Full output: ${fullOutputPath}`;
    text += `]`;
  }
  if (checksPass === false) text += `\n\n── Checks output (last 80 lines) ──\n${checksOutput.split("\n").slice(-80).join("\n")}`;
  for (const [stage, msg] of steers) text += `\n\n── ${stage} hook ──\n${msg}`;
  return { logged: true, text, status, limitReached };
}
