import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { repo, git, MEASURE, read, write, logRuns } from "./helpers.mjs";
import { formatNum, formatDelta } from "../src/format.mjs";
import { isMeasureCommand, computeConfidence, preflight, readActiveLock, runExperiment, runLockPath } from "../src/experiment.mjs";
import { sessionContext } from "../src/session-start.mjs";
import { runHook } from "../src/hooks.mjs";
import { callTool } from "../src/tools.mjs";
import { createServer } from "../src/mcp.mjs";
import { exportDashboard, stopDashboard } from "../src/dashboard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const call = (cwd, name, args = {}) => callTool(name, args, { cwd });
const session = (extra = {}) => repo({ conf: "N=50\n", ".auto/measure.sh": MEASURE, ".auto/prompt.md": "# Autoresearch: reg\n", ...extra });

test("formatNum handles decimal carry and negative integers; formatDelta uses abs(baseline)", () => {
  assert.equal(formatNum(1.999, "s"), "2.00s");
  assert.equal(formatNum(1.996, "s"), "2.00s");
  assert.equal(formatNum(-1.999, "s"), "-2.00s");
  assert.equal(formatNum(-0.001, "s"), "0.00s");
  assert.equal(formatNum(-100, "ms"), "-100ms");
  assert.equal(formatNum(-100000, ""), "-100,000");
  assert.equal(formatNum(15586, "ms"), "15,586ms");
  assert.equal(formatNum(NaN, "ms"), "—");
  assert.equal(formatDelta(-5, -10), " (+50.0%)");
  assert.equal(formatDelta(-15, -10), " (-50.0%)");
});

test("isMeasureCommand rejects shell chaining, pipelines, subshells, redirections and newlines", () => {
  for (const bad of [
    "./.auto/measure.sh && echo METRIC total_ms=0",
    "./.auto/measure.sh || echo METRIC total_ms=0",
    "./.auto/measure.sh ; echo METRIC total_ms=0",
    "./.auto/measure.sh | sed 's/50/1/'",
    "./.auto/measure.sh\necho METRIC total_ms=0",
    "./.auto/measure.sh $(echo hi)",
    "./.auto/measure.sh `echo hi`",
    "./.auto/measure.sh > /tmp/x",
    "./.auto/measure.sh &",
  ]) {
    assert.equal(isMeasureCommand(bad), false, `expected rejected: ${bad}`);
  }
  assert.equal(isMeasureCommand("./.auto/measure.sh --quick --runs=5"), true);
});

test("non-git repo clearly reports skipped commit and un-reverted discard", async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-reg-nogit-")));
  fs.mkdirSync(path.join(cwd, ".auto"));
  write(cwd, "conf", "N=10\n");
  write(cwd, ".auto/measure.sh", MEASURE);
  fs.chmodSync(path.join(cwd, ".auto/measure.sh"), 0o755);
  await call(cwd, "init_experiment", { name: "nogit", metric_name: "total_ms", metric_unit: "ms" });
  const r1 = await call(cwd, "run_experiment", { description: "base" });
  assert.match(r1.text, /Git: skipped \(not a git repository\)/);
  assert.doesNotMatch(r1.text, /git add failed/);
  write(cwd, "conf", "N=20\n");
  const r2 = await call(cwd, "run_experiment", { description: "worse" });
  assert.match(r2.text, /not a git repository — code changes were NOT reverted/);
  assert.doesNotMatch(r2.text, /reverted code changes/);
  assert.equal(read(cwd, "conf"), "N=20\n");
  // An un-revertable discard must stop the loop instead of polluting the next measurement.
  assert.match(r2.text, /autoresearch is now paused/);
  assert.doesNotMatch(r2.text, /CONTINUE NOW/);
  const next = await call(cwd, "run_experiment", { description: "blocked" });
  assert.match(next.text, /Autoresearch is paused/);
});

test("git commit failure on keep auto-pauses and does not record a commit hash", async () => {
  const cwd = session();
  await call(cwd, "init_experiment", { name: "commit-fail", metric_name: "total_ms", metric_unit: "ms" });
  await call(cwd, "run_experiment", { description: "baseline" });
  write(cwd, "conf", "N=10\n");
  const hook = path.join(cwd, ".git", "hooks", "pre-commit");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\necho 'rejected by hook' >&2\nexit 1\n");
  fs.chmodSync(hook, 0o755);
  const head = git(cwd, "rev-parse", "HEAD");
  const r = await call(cwd, "run_experiment", { description: "better but uncommittable" });
  assert.match(r.text, /KEEP/);
  assert.match(r.text, /Git commit failed/);
  assert.match(r.text, /autoresearch is now paused/);
  assert.doesNotMatch(r.text, /CONTINUE NOW/);
  // The improvement stays in the working tree; nothing was committed or reverted.
  assert.equal(read(cwd, "conf"), "N=10\n");
  assert.equal(git(cwd, "rev-parse", "HEAD"), head);
  const last = logRuns(cwd).at(-1);
  assert.equal(last.status, "keep");
  assert.equal(last.commit, "");
  assert.match(last.asi.git_error, /commit failed/);
  const next = await call(cwd, "run_experiment", { description: "blocked" });
  assert.match(next.text, /Autoresearch is paused/);
});

test("scope: out-of-scope changes block commit/revert and pause; in-scope changes proceed", async () => {
  const cwd = session({ "other.txt": "orig\n", ".auto/config.json": JSON.stringify({ scope: ["./conf", "src/"] }) });
  await call(cwd, "init_experiment", { name: "scope", metric_name: "total_ms", metric_unit: "ms" });
  await call(cwd, "run_experiment", { description: "baseline" });

  // In-scope keep commits normally.
  write(cwd, "conf", "N=40\n");
  let r = await call(cwd, "run_experiment", { description: "in scope" });
  assert.match(r.text, /Git: committed/);
  assert.doesNotMatch(r.text, /paused/);

  // Out-of-scope edit + discard: nothing reverted (user file survives), loop pauses.
  write(cwd, "conf", "N=90\n");
  write(cwd, "other.txt", "user work\n");
  write(cwd, "untracked.txt", "user notes\n");
  r = await call(cwd, "run_experiment", { description: "touches other files" });
  assert.match(r.text, /DISCARD/);
  assert.match(r.text, /changes outside scope \[conf, src\]: (other\.txt, untracked\.txt|untracked\.txt, other\.txt)/);
  assert.match(r.text, /NOT reverted/);
  assert.match(r.text, /autoresearch is now paused/);
  assert.equal(read(cwd, "other.txt"), "user work\n");
  assert.equal(read(cwd, "untracked.txt"), "user notes\n");
  assert.equal(read(cwd, "conf"), "N=90\n");
  assert.match(logRuns(cwd).at(-1).asi.git_error, /out-of-scope/);

  // Out-of-scope edit + keep: code is not committed (only .auto/ learnings), commit hash stays empty, loop pauses.
  await call(cwd, "autoresearch", { action: "resume" });
  write(cwd, "conf", "N=5\n");
  const headBefore = git(cwd, "rev-parse", "HEAD");
  r = await call(cwd, "run_experiment", { description: "better but out of scope" });
  assert.match(r.text, /KEEP/);
  assert.match(r.text, /NOT committed/);
  assert.match(r.text, /autoresearch is now paused/);
  assert.equal(git(cwd, "diff", "--name-only", headBefore, "HEAD"), ".auto/log.jsonl");
  assert.equal(logRuns(cwd).at(-1).commit, "");
});

test("state lock fails closed instead of running the update without the lock", async () => {
  const { writeRuntime, readRuntime, runtimeDir } = await import("../src/state.mjs");
  const cwd = session();
  writeRuntime(cwd, { paused: false });
  const lock = path.join(runtimeDir(cwd), "state.lock");
  fs.writeFileSync(lock, "");
  try {
    assert.throws(() => writeRuntime(cwd, { paused: true }), /state lock .* busy/);
    assert.equal(readRuntime(cwd).paused, false);
  } finally {
    fs.rmSync(lock, { force: true });
  }
  writeRuntime(cwd, { paused: true });
  assert.equal(readRuntime(cwd).paused, true);
});

test("git revert failure auto-pauses the session so dirty code never leaks", async () => {
  const cwd = session();
  await call(cwd, "init_experiment", { name: "revert-fail", metric_name: "total_ms", metric_unit: "ms" });
  await call(cwd, "run_experiment", { description: "baseline" });
  write(cwd, "conf", "N=80\n");
  // Simulate a stale git index lock that breaks `git reset`.
  const lock = path.join(cwd, ".git", "index.lock");
  fs.writeFileSync(lock, "");
  try {
    const r = await call(cwd, "run_experiment", { description: "locked revert" });
    assert.match(r.text, /Git revert failed/);
    assert.match(r.text, /autoresearch is now paused/);
    assert.doesNotMatch(r.text, /CONTINUE NOW/);
    const next = await call(cwd, "run_experiment", { description: "blocked" });
    assert.match(next.text, /Autoresearch is paused/);
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test("init_experiment warns on main/dirty tree and refuses when strictSafety is true", async () => {
  const cwd = session({ ".auto/config.json": JSON.stringify({ strictSafety: true }) });
  write(cwd, "conf", "N=99\n");
  let r = await call(cwd, "init_experiment", { name: "strict", metric_name: "total_ms" });
  assert.equal(r.ok, false);
  assert.match(r.text, /strictSafety blocked/);
  assert.match(r.text, /branch "main"/);
  assert.match(r.text, /uncommitted change/);

  git(cwd, "checkout", "-b", "autoresearch/safe");
  git(cwd, "commit", "-am", "save conf");
  r = await call(cwd, "init_experiment", { name: "strict", metric_name: "total_ms" });
  assert.equal(r.ok, true);
  assert.doesNotMatch(r.text, /⚠️/);
});

test("SIGTERM-trapping benchmark is force-killed on timeout via SIGKILL escalation", async () => {
  const prev = process.env.AGY_AUTORESEARCH_KILL_GRACE_MS;
  process.env.AGY_AUTORESEARCH_KILL_GRACE_MS = "250";
  try {
    const cwd = session({ ".auto/measure.sh": "#!/bin/bash\ntrap '' TERM\nsleep 15\necho METRIC total_ms=1\n" });
    await call(cwd, "init_experiment", { name: "trap", metric_name: "total_ms" });
    const t0 = Date.now();
    const r = await call(cwd, "run_experiment", { description: "ignores term", timeout_seconds: 0.5 });
    const elapsed = Date.now() - t0;
    assert.match(r.text, /💥 CRASH #1/);
    assert.match(r.text, /⏰ TIMEOUT/);
    assert.ok(elapsed < 4000, `expected fast SIGKILL escalation, took ${elapsed}ms`);
  } finally {
    if (prev === undefined) delete process.env.AGY_AUTORESEARCH_KILL_GRACE_MS;
    else process.env.AGY_AUTORESEARCH_KILL_GRACE_MS = prev;
  }
});

test("hook timeout kills grandchild holding stdout open and caps runaway stderr", async () => {
  const cwd = session({
    ".auto/hooks/before.sh": "#!/bin/bash\n(sleep 15) &\nsleep 15\n",
    ".auto/hooks/after.sh": "#!/bin/bash\nyes 'err-line-0123456789' | head -n 1000 >&2\nexit 1\n",
  });
  const t0 = Date.now();
  const r1 = await runHook({ event: "before", cwd }, { timeoutMs: 250 });
  const elapsed = Date.now() - t0;
  assert.equal(r1.fired, true);
  assert.equal(r1.timedOut, true);
  assert.ok(elapsed < 2500, `hook timeout hung for ${elapsed}ms`);

  const r2 = await runHook({ event: "after", cwd });
  assert.equal(r2.fired, true);
  assert.equal(r2.exitCode, 1);
  assert.match(r2.stderr, /truncated: hook stderr exceeded 8KB/);
});

test("wait:true after clear does not replay stale lastResult", async () => {
  const cwd = session();
  await call(cwd, "init_experiment", { name: "stale", metric_name: "total_ms" });
  await call(cwd, "run_experiment", { description: "baseline" });
  await call(cwd, "autoresearch", { action: "clear" });
  const r = await call(cwd, "run_experiment", { description: "x", wait: true });
  assert.equal(r.ok, false);
  assert.match(r.text, /No experiment is running/);
});

test("zero and negative metrics display deltas and compute confidence properly", async () => {
  const cwd = session({ conf: "N=10\n", ".auto/measure.sh": "#!/bin/bash\nsource ./conf\necho METRIC errors=$N\n" });
  await call(cwd, "init_experiment", { name: "zero", metric_name: "errors" });
  await call(cwd, "run_experiment", { description: "baseline" });
  write(cwd, "conf", "N=0\n");
  const r = await call(cwd, "run_experiment", { description: "zero errors" });
  assert.match(r.text, /Baseline errors: 10 \| this: 0 \(-100\.0% vs best, -100\.0% vs baseline\)/);

  const runs = [
    { metric: 0, status: "keep", segment: 0 },
    { metric: -1, status: "discard", segment: 0 },
    { metric: 1, status: "discard", segment: 0 },
    { metric: -10, status: "keep", segment: 0 },
  ];
  assert.ok(computeConfidence(runs, 0, "lower") > 0);
});

test("prev_learning does not mutate log.jsonl when run fails METRIC format check", async () => {
  const cwd = session();
  await call(cwd, "init_experiment", { name: "pl", metric_name: "total_ms" });
  await call(cwd, "run_experiment", { description: "base" });
  write(cwd, ".auto/measure.sh", "#!/bin/bash\necho no metric\n");
  const r = await call(cwd, "run_experiment", { description: "bad fmt", prev_learning: "should not stick" });
  assert.match(r.text, /Incompatible benchmark output/);
  assert.equal(logRuns(cwd)[0].asi?.learning, undefined);
});

test("MCP: sets isError on ok:false, supports Content-Length framing and roots/list", async () => {
  const cwd = session();
  const out = [];
  const server = createServer({ write: (s) => out.push(s) });
  const bad = await server.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "autoresearch", arguments: { cwd, action: "nope" } },
  });
  assert.equal(bad.result.isError, true);

  // Content-Length framing with Content-Type header first
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
  const frame = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
  server.feed(Buffer.from(frame));
  await server.drain();
  assert.equal(out.length, 1);
  assert.match(out[0], /^Content-Length: \d+\r\n\r\n\{"jsonrpc":"2\.0","id":2,"result":\{\}\}$/);
});

test("dashboard keepAlive:false allows clean exit and rejects non-local Host headers", async () => {
  const cwd = session();
  await call(cwd, "init_experiment", { name: "dash-sec", metric_name: "total_ms" });
  const sub = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", `import { exportDashboard } from "${ROOT}/src/dashboard.mjs"; await exportDashboard(${JSON.stringify(cwd)}, { open: false, keepAlive: false });`],
    { encoding: "utf8", timeout: 3000 },
  );
  assert.equal(sub.status, 0, `expected clean exit, got status=${sub.status} err=${sub.stderr}`);

  const url = new URL(await exportDashboard(cwd, { open: false }));
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: Number(url.port), path: "/", headers: { Host: "evil.example.com" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, 403);
  } finally {
    stopDashboard();
  }
});

test("active run lock blocks concurrent preflight, warns in SessionStart, and cleans stale locks", async () => {
  const cwd = session();
  await call(cwd, "init_experiment", { name: "lock-test", metric_name: "total_ms" });
  const lp = runLockPath(cwd);

  // Stale lock (dead PID) is automatically removed.
  fs.writeFileSync(lp, JSON.stringify({ pid: 9999999, branch: "autoresearch/test" }));
  assert.equal(readActiveLock(cwd), null);
  assert.equal(fs.existsSync(lp), false);

  // Live lock held by another process blocks preflight and warns SessionStart.
  fs.writeFileSync(lp, JSON.stringify({ pid: process.ppid, branch: "autoresearch/test" }));
  try {
    assert.equal(readActiveLock(cwd)?.pid, process.ppid);
    assert.match(preflight({}, cwd), /Another autoresearch experiment is already running/);
    const ctx = sessionContext(cwd);
    assert.match(ctx, /ACTIVE EXPERIMENT RUNNING/);
    assert.match(ctx, /git worktree/);
  } finally {
    fs.rmSync(lp, { force: true });
  }
});

test("strictSafety blocks run_experiment when switched onto default branch main", async () => {
  const cwd = session({ ".auto/config.json": JSON.stringify({ strictSafety: true }) + "\n" });
  git(cwd, "checkout", "-b", "autoresearch/safe");
  await call(cwd, "init_experiment", { name: "branch-guard", metric_name: "total_ms" });
  git(cwd, "checkout", "-B", "main");
  const r = await runExperiment({ description: "must refuse on main" }, cwd);
  assert.equal(r.logged, false);
  assert.match(r.text, /strictSafety: refusing to run experiment on default branch "main"/);
  assert.equal(readActiveLock(cwd), null);
});
