import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { repo, git, MEASURE, read, write, logRuns } from "./helpers.mjs";
import { callTool } from "../src/tools.mjs";

const call = (cwd, name, args = {}) => callTool(name, args, { cwd });
const session = (extra = {}) => repo({ conf: "N=50\n", ".auto/measure.sh": MEASURE, ".auto/prompt.md": "# Autoresearch: speed\n", ...extra });
const init = (cwd) => call(cwd, "init_experiment", { name: "speed", metric_name: "total_ms", metric_unit: "ms" });

async function withBudget(ms, fn) {
  const prev = process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS;
  process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS = String(ms);
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS;
    else process.env.AGY_AUTORESEARCH_CALL_BUDGET_MS = prev;
  }
}

test("code commits never contain .auto/; .auto learnings get their own commit on keep and discard", async () => {
  const cwd = session();
  await init(cwd);
  await call(cwd, "run_experiment", { description: "baseline" });
  write(cwd, "conf", "N=10\n");
  write(cwd, ".auto/ideas.md", "- try more\n");
  await call(cwd, "run_experiment", { description: "faster" });
  const files = (rev) => git(cwd, "diff-tree", "--no-commit-id", "--name-only", "-r", rev).split("\n").filter(Boolean).sort();
  const keepSha = git(cwd, "log", "--format=%H", "--grep=^faster$");
  assert.deepEqual(files(keepSha), ["conf"]);
  assert.match(git(cwd, "log", "-1", "--format=%B", keepSha), /Result: \{"status":"keep","total_ms":10\}/);
  assert.deepEqual(files("HEAD"), [".auto/ideas.md", ".auto/log.jsonl"]);
  write(cwd, "conf", "N=20\n");
  await call(cwd, "run_experiment", { description: "slower" });
  assert.deepEqual(files("HEAD"), [".auto/log.jsonl"]);
  assert.equal(read(cwd, "conf"), "N=10\n");
});

test("benchmark timeout is a crash; long output is truncated with a full-output file; custom TIMING spans are kept", async () => {
  const cwd = session();
  await init(cwd);
  write(cwd, "conf", "N=5\nSLEEP=5\n");
  let r = await call(cwd, "run_experiment", { description: "hangs", timeout_seconds: 1 });
  assert.match(r.text, /💥 CRASH #1/);
  assert.match(r.text, /⏰ TIMEOUT after 1s/);
  assert.equal(logRuns(cwd)[0].asi.rollback_reason, "benchmark timeout (1s)");

  write(cwd, ".auto/measure.sh", '#!/bin/bash\necho "TIMING start build"\nfor i in $(seq 1 50); do echo "line $i"; done\necho "TIMING end build"\necho "METRIC total_ms=5"\n');
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "verbose measure");
  r = await call(cwd, "run_experiment", { description: "verbose" });
  assert.match(r.text, /KEEP #2/);
  const m = r.text.match(/\[Showing last 10 of 53 lines\. Full output: (\S+)\]/);
  assert.ok(m, r.text);
  assert.match(fs.readFileSync(m[1], "utf8"), /line 1\n/);
  const spans = logRuns(cwd)[1].timing.spans.map((s) => `${s.name}:${s.source}`);
  assert.ok(spans.includes("build:custom") && spans.includes("run_experiment:automatic"), spans.join());
});

test("pausing during checks aborts them and leaves the work and the log untouched", async () => {
  await withBudget(11000, async () => {
    const cwd = session({ ".auto/checks.sh": "#!/bin/bash\nsleep 30\n" });
    await init(cwd);
    write(cwd, "conf", "N=1\n");
    const r = await call(cwd, "run_experiment", { description: "in checks" });
    assert.match(r.text, /still running/);
    const p = await call(cwd, "autoresearch", { action: "pause" });
    assert.match(p.text, /aborted the running experiment/);
    assert.equal(logRuns(cwd).length, 0);
    assert.equal(read(cwd, "conf"), "N=1\n");
  });
});

test("concurrent run_experiment calls attach to one run instead of starting two", async () => {
  await withBudget(11000, async () => {
    const cwd = session();
    await init(cwd);
    write(cwd, "conf", "N=50\nSLEEP=1.5\n");
    const results = await Promise.all([call(cwd, "run_experiment", { description: "a" }), call(cwd, "run_experiment", { description: "a" })]);
    const finals = [];
    for (let r of results) {
      for (let i = 0; i < 10 && /still running|Another run_experiment/.test(r.text); i++) r = await call(cwd, "run_experiment", { description: "a", wait: true });
      finals.push(r.text);
    }
    for (const t of finals) assert.match(t, /KEEP #1: a/);
    let last = await call(cwd, "autoresearch", { action: "status" });
    for (let i = 0; i < 20 && /Running/.test(last.text); i++) {
      await new Promise((res) => setTimeout(res, 300));
      last = await call(cwd, "autoresearch", { action: "status" });
    }
    assert.equal(logRuns(cwd).length, 1);
  });
});

test("more than 20 consecutive discards/crashes pauses the loop (pi's auto-resume guard)", async () => {
  const cwd = session({ ".auto/measure.sh": "#!/bin/bash\nexit 1\n" });
  await init(cwd);
  let r;
  for (let i = 1; i <= 21; i++) r = await call(cwd, "run_experiment", { description: `fail ${i}` });
  assert.match(r.text, /21 consecutive discards\/crashes\. Autoresearch is now paused/);
  r = await call(cwd, "run_experiment", { description: "one more" });
  assert.match(r.text, /Autoresearch is paused/);
  assert.equal(logRuns(cwd).length, 21);
});

test("works in a directory that is not a git repository", async () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agy-ar-nogit-")));
  fs.mkdirSync(path.join(cwd, ".auto"));
  write(cwd, "conf", "N=3\n");
  write(cwd, ".auto/measure.sh", MEASURE);
  fs.chmodSync(path.join(cwd, ".auto/measure.sh"), 0o755);
  await init(cwd);
  const r = await call(cwd, "run_experiment", { description: "baseline" });
  assert.match(r.text, /KEEP #1/);
  assert.equal(logRuns(cwd)[0].commit, "");
});

test("active loop results end with an explicit continue directive; limit results do not", async () => {
  const cwd = session({ ".auto/config.json": JSON.stringify({ maxIterations: 2 }) });
  await init(cwd);
  let r = await call(cwd, "run_experiment", { description: "baseline" });
  assert.match(r.text, /▶ CONTINUE NOW/);
  r = await call(cwd, "run_experiment", { description: "second" });
  assert.doesNotMatch(r.text, /CONTINUE NOW/);
  assert.match(r.text, /STOP the experiment loop now/);
});
