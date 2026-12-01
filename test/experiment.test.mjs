import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { repo, git, MEASURE, read, write, logRuns } from "./helpers.mjs";
import { callTool } from "../src/tools.mjs";
import { parseMetricLines, isMeasureCommand, computeConfidence } from "../src/experiment.mjs";
import { reconstructState } from "../src/jsonl.mjs";

const call = (cwd, name, args = {}) => callTool(name, args, { cwd });
const session = (extra = {}) => repo({ conf: "N=50\n", ".auto/measure.sh": MEASURE, ".auto/prompt.md": "# Autoresearch: speed\n", ...extra });
const init = (cwd, args = {}) => call(cwd, "init_experiment", { name: "speed", metric_name: "total_ms", metric_unit: "ms", ...args });

test("keep commits code, discard reverts tracked and untracked changes, .auto is committed every run", async () => {
  const cwd = session();
  await init(cwd);
  let r = await call(cwd, "run_experiment", { description: "baseline" });
  assert.match(r.text, /✅ KEEP #1: baseline/);
  assert.match(r.text, /\(new baseline\)/);

  write(cwd, "conf", "N=40\n");
  r = await call(cwd, "run_experiment", { description: "faster" });
  assert.match(r.text, /✅ KEEP #2/);
  assert.match(r.text, /-20\.0% vs baseline/);
  assert.equal(git(cwd, "log", "-1", "--format=%s", "--", "conf"), "faster");

  write(cwd, "conf", "N=45\n");
  write(cwd, "stray.txt", "x");
  r = await call(cwd, "run_experiment", { description: "slower", prev_learning: "40 is good" });
  assert.match(r.text, /– DISCARD #3/);
  assert.equal(read(cwd, "conf"), "N=40\n");
  assert.equal(fs.existsSync(path.join(cwd, "stray.txt")), false);
  assert.equal(git(cwd, "status", "--porcelain"), "");

  const runs = logRuns(cwd);
  assert.deepEqual(runs.map((x) => x.status), ["keep", "keep", "discard"]);
  assert.equal(runs[1].asi.learning, "40 is good");
  assert.match(git(cwd, "log", "-1", "--format=%s"), /^chore\(autoresearch\): #3 discard — slower$/);
});

test("crash and checks_failed are logged, reverted and never become the baseline", async () => {
  const cwd = session({ ".auto/checks.sh": "#!/bin/bash\n[ ! -f broken ]\necho 'checks: broken file present' >&2\n" });
  // checks.sh above fails only when ./broken exists; make it pass otherwise.
  write(cwd, ".auto/checks.sh", "#!/bin/bash\nif [ -f broken ]; then echo 'broken file present' >&2; exit 1; fi\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "checks");
  await init(cwd);

  write(cwd, "conf", "N=oops; exit 3\n");
  let r = await call(cwd, "run_experiment", { description: "bad conf" });
  assert.match(r.text, /💥 CRASH #1/);
  assert.match(r.text, /exit code 3/);
  assert.equal(read(cwd, "conf"), "N=50\n");

  write(cwd, "broken", "1");
  git(cwd, "add", "broken");
  r = await call(cwd, "run_experiment", { description: "breaks checks" });
  assert.match(r.text, /⚠️ CHECKS FAILED #2/);
  assert.match(r.text, /broken file present/);
  assert.equal(fs.existsSync(path.join(cwd, "broken")), false);

  r = await call(cwd, "run_experiment", { description: "baseline" });
  assert.match(r.text, /✅ KEEP #3/);
  // Failed runs never set the baseline: the first keep (#3) does.
  assert.match(r.text, /^Baseline total_ms: 50ms/m);
  const runs = logRuns(cwd);
  assert.equal(runs[0].asi.rollback_reason, "benchmark failed (exit 3)");
  assert.equal(runs[1].asi.rollback_reason, "checks.sh failed");
});

test("missing primary METRIC is reported without logging or touching git", async () => {
  const cwd = session();
  await init(cwd);
  write(cwd, ".auto/measure.sh", "#!/bin/bash\necho 'METRIC other=1'\n");
  write(cwd, "conf", "N=1\n");
  const r = await call(cwd, "run_experiment", { description: "x" });
  assert.match(r.text, /Incompatible benchmark output/);
  assert.match(r.text, /Found METRIC keys: other/);
  assert.equal(logRuns(cwd).length, 0);
  assert.equal(read(cwd, "conf"), "N=1\n");
});

test("guards: init required, measure.sh is mandatory when present, maxIterations stops the loop", async () => {
  const cwd = session({ ".auto/config.json": JSON.stringify({ maxIterations: 2 }) });
  let r = await call(cwd, "run_experiment", { description: "x" });
  assert.match(r.text, /Call init_experiment first/);
  await init(cwd);
  r = await call(cwd, "run_experiment", { description: "x", command: "echo METRIC total_ms=1" });
  assert.match(r.text, /you must run it instead of a custom command/);
  r = await call(cwd, "run_experiment", { description: "wrapped", command: "FOO=1 nice -n 5 ./.auto/measure.sh" });
  assert.match(r.text, /KEEP #1/);
  r = await call(cwd, "run_experiment", { description: "second" });
  assert.match(r.text, /Maximum experiments reached \(2\)\. STOP/);
  r = await call(cwd, "run_experiment", { description: "third" });
  assert.match(r.text, /Maximum experiments reached \(2\)\. The experiment loop is done/);
  assert.equal(logRuns(cwd).length, 2);
});

test("keep_on_tie keeps an equal metric; re-init starts a new segment with a fresh baseline", async () => {
  const cwd = session();
  await init(cwd);
  await call(cwd, "run_experiment", { description: "baseline" });
  write(cwd, "x.txt", "simpler");
  let r = await call(cwd, "run_experiment", { description: "tie", keep_on_tie: true });
  assert.match(r.text, /✅ KEEP #2/);
  r = await init(cwd, { name: "speed v2" });
  assert.match(r.text, /re-initialized/);
  write(cwd, "conf", "N=70\n");
  r = await call(cwd, "run_experiment", { description: "new workload" });
  assert.match(r.text, /✅ KEEP #3/);
  assert.match(r.text, /Baseline total_ms: 70ms \(new baseline\)/);
  const s = reconstructState(read(cwd, ".auto/log.jsonl"));
  assert.equal(s.currentSegment, 1);
  assert.deepEqual(s.results.map((x) => x.segment), [0, 0, 1]);
});

test("long runs continue in the background and the next call attaches to the same run", async () => {
  const prev = process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS;
  process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS = "11000"; // waits ~1 s per call
  try {
    const cwd = session();
    await init(cwd);
    write(cwd, "conf", "N=50\nSLEEP=2.5\n");
    let r = await call(cwd, "run_experiment", { description: "slow" });
    assert.match(r.text, /⏳ Experiment still running/);
    r = await call(cwd, "run_experiment", { description: "something else" });
    assert.match(r.text, /already in progress|KEEP #1: slow|still running/);
    for (let i = 0; i < 10 && /still running/.test(r.text); i++) r = await call(cwd, "run_experiment", { description: "slow", wait: true });
    assert.match(r.text, /KEEP #1: slow/);
    assert.equal(logRuns(cwd).length, 1);
    r = await call(cwd, "run_experiment", { description: "slow", wait: true });
    assert.match(r.text, /result of the run that already finished[\s\S]*KEEP #1: slow/);
    assert.equal(logRuns(cwd).length, 1);
  } finally {
    if (prev === undefined) delete process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS;
    else process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS = prev;
  }
});

test("pause aborts the running experiment without logging; paused sessions refuse runs until resume", async () => {
  const prev = process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS;
  process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS = "11000";
  try {
    const cwd = session();
    await init(cwd);
    write(cwd, "conf", "N=50\nSLEEP=30\n");
    let r = await call(cwd, "run_experiment", { description: "very slow" });
    assert.match(r.text, /still running/);
    r = await call(cwd, "autoresearch", { action: "pause" });
    assert.match(r.text, /paused — aborted the running experiment/);
    assert.equal(logRuns(cwd).length, 0);
    write(cwd, "conf", "N=50\n");
    r = await call(cwd, "run_experiment", { description: "while paused" });
    assert.match(r.text, /Autoresearch is paused/);
    r = await call(cwd, "autoresearch", { action: "resume" });
    assert.match(r.text, /Autoresearch resumed/);
    r = await call(cwd, "run_experiment", { description: "after resume" });
    assert.match(r.text, /KEEP #1: after resume/);
  } finally {
    if (prev === undefined) delete process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS;
    else process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS = prev;
  }
});

test("hooks: before fires on init, after+before on each run; stdout is appended and logged", async () => {
  const cwd = session({
    ".auto/hooks/before.sh": '#!/bin/bash\nread -r p; echo "BEFORE next=$(echo "$p" | sed -E \'s/.*"next_run":([0-9]+).*/\\1/\')"\n',
    ".auto/hooks/after.sh": "#!/bin/bash\ncat >/dev/null; echo AFTER-RAN\n",
  });
  let r = await init(cwd);
  assert.match(r.text, /── before hook ──\nBEFORE next=1/);
  r = await call(cwd, "run_experiment", { description: "baseline" });
  assert.match(r.text, /── after hook ──\nAFTER-RAN/);
  assert.match(r.text, /── before hook ──\nBEFORE next=2/);
  const hooks = read(cwd, ".auto/log.jsonl").split("\n").filter((l) => l.includes('"type":"hook"')).map((l) => JSON.parse(l).stage);
  assert.deepEqual(hooks, ["before", "after", "before"]);
});

test("autoresearch control: start without playbook, status, summary, finalize, clear", async () => {
  const cwd = repo({ conf: "N=50\n" });
  let r = await call(cwd, "autoresearch", { action: "start", context: "optimize speed" });
  assert.match(r.text, /Load the `autoresearch-create` skill/);
  fs.mkdirSync(path.join(cwd, ".auto"));
  write(cwd, ".auto/measure.sh", MEASURE);
  fs.chmodSync(path.join(cwd, ".auto/measure.sh"), 0o755);
  write(cwd, ".auto/prompt.md", "# Autoresearch: speed\n## Objective\nfast\n");
  await init(cwd);
  await call(cwd, "run_experiment", { description: "baseline", hypothesis: "h1" });
  r = await call(cwd, "autoresearch", { action: "status" });
  assert.match(r.text, /autoresearch active — speed/);
  assert.match(r.text, /\| 1 \| [0-9a-f]{7} \| 50ms \| keep \| baseline \|/);
  r = await call(cwd, "autoresearch", { action: "summary" });
  assert.match(r.text, /## Experiment Rules \(\.auto\/prompt\.md\)/);
  assert.match(r.text, /#1 keep +50 \| desc: baseline .*\| hyp: h1/);
  r = await call(cwd, "autoresearch", { action: "finalize" });
  assert.match(r.text, /autoresearch-finalize/);
  r = await call(cwd, "run_experiment", { description: "after finalize" });
  assert.match(r.text, /finalized/);
  r = await call(cwd, "autoresearch", { action: "clear" });
  assert.match(r.text, /Deleted \.auto\/log\.jsonl.*remains paused/);
  assert.equal(fs.existsSync(path.join(cwd, ".auto/log.jsonl")), false);
});

test("workingDir in .auto/config.json redirects commands, logs and git", async () => {
  const target = session();
  const cwd = repo({ ".auto/config.json": JSON.stringify({ workingDir: target }) });
  const r1 = await init(cwd);
  assert.match(r1.text, new RegExp(`Working directory: ${target}`));
  const r2 = await call(cwd, "run_experiment", { description: "baseline" });
  assert.match(r2.text, /KEEP #1/);
  assert.equal(logRuns(target).length, 1);
  assert.equal(fs.existsSync(path.join(cwd, ".auto/log.jsonl")), false);
});

test("parsers and confidence", () => {
  const m = parseMetricLines("METRIC a=1\nnoise METRIC b=2\nMETRIC a=3\nMETRIC __proto__=1\nMETRIC c=NaN\nMETRIC total_µs=1.5e3\n");
  assert.deepEqual(Object.fromEntries(m), { a: 3, total_µs: 1500 });
  assert.ok(isMeasureCommand("./.auto/measure.sh"));
  assert.ok(isMeasureCommand("bash -x .auto/measure.sh --quick"));
  assert.ok(isMeasureCommand("FOO=1 time nice -n 5 ./autoresearch.sh"));
  assert.ok(!isMeasureCommand("time env FOO=1 ./autoresearch.sh")); // same as pi: env assignments only before wrappers
  assert.ok(!isMeasureCommand("evil.sh; ./.auto/measure.sh"));
  assert.ok(!isMeasureCommand("npm test"));
  const runs = [100, 99, 101, 80].map((metric, i) => ({ metric, status: i === 0 || i === 3 ? "keep" : "discard", segment: 0 }));
  assert.equal(computeConfidence(runs.slice(0, 2), 0, "lower"), null);
  assert.equal(computeConfidence(runs, 0, "lower"), 20 / 1);
});
