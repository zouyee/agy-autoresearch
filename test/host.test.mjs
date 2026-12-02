import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { repo, MEASURE } from "./helpers.mjs";
import { createServer } from "../src/mcp.mjs";
import { callTool } from "../src/tools.mjs";
import { exportDashboard, stopDashboard } from "../src/dashboard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "agy-autoresearch.mjs");

test("MCP: lists the three tools with eager names matching mcp_config.json", async () => {
  const server = createServer({ write: () => {} });
  const init = await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
  assert.equal(init.result.serverInfo.name, "agy-autoresearch");
  const list = await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const names = list.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["init_experiment", "run_experiment", "autoresearch"]);
  const eager = Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8")).mcpServers.autoresearch.tools);
  assert.deepEqual(eager, names);
  for (const t of list.result.tools) assert.ok(t.inputSchema.properties.toolSummary, `${t.name} lacks toolSummary`);
});

test("MCP: tools/call runs init_experiment in the given cwd", async () => {
  const cwd = repo({ conf: "N=1\n", ".auto/measure.sh": MEASURE });
  const server = createServer({ write: () => {} });
  const r = await server.handle({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "init_experiment", arguments: { cwd, toolSummary: "init", name: "n", metric_name: "total_ms" } },
  });
  assert.equal(r.result.isError, false);
  assert.match(r.result.content[0].text, /Experiment initialized/);
  assert.ok(fs.existsSync(path.join(cwd, ".auto/log.jsonl")));
});

function sessionStart(ws) {
  const hooks = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8"));
  const cmd = Object.values(hooks)[0].SessionStart[0].command;
  const r = spawnSync("/bin/sh", ["-c", cmd], { cwd: ws, input: JSON.stringify({ workspacePaths: [ws] }), encoding: "utf8", env: { ...process.env, PLUGIN_ROOT: ROOT } });
  return JSON.parse(r.stdout);
}

test("SessionStart: injects the summary for a session, nothing without one, a pause notice when paused", async () => {
  const empty = repo({ a: "1" });
  assert.deepEqual(sessionStart(empty), {});
  const cwd = repo({ conf: "N=5\n", ".auto/measure.sh": MEASURE, ".auto/prompt.md": "# Autoresearch: hook test\n" });
  await callTool("init_experiment", { name: "hook test", metric_name: "total_ms" }, { cwd });
  await callTool("run_experiment", { description: "baseline" }, { cwd });
  let text = sessionStart(cwd).injectSteps[0].systemMessage.systemMessage;
  assert.match(text, /Autoresearch session detected/);
  assert.match(text, /#1 keep +5 \| desc: baseline/);
  await callTool("autoresearch", { action: "pause" }, { cwd });
  text = sessionStart(cwd).injectSteps[0].systemMessage.systemMessage;
  assert.match(text, /PAUSED/);
});

test("export serves the dashboard and the session log over HTTP", async () => {
  const cwd = repo({ conf: "N=5\n", ".auto/measure.sh": MEASURE });
  await callTool("init_experiment", { name: "Dash <title>", metric_name: "total_ms" }, { cwd });
  const url = await exportDashboard(cwd, { open: false });
  try {
    const html = await (await fetch(url)).text();
    assert.match(html, /<title>Dash &lt;title&gt;<\/title>/);
    assert.doesNotMatch(html, /__AUTORESEARCH_/);
    const log = await (await fetch(`${url}/autoresearch.jsonl`)).text();
    assert.match(log, /"type":"config"/);
    assert.equal((await fetch(`${url}/../etc/passwd`)).status, 404);
  } finally {
    stopDashboard();
  }
});

test("CLI run, status, pause, resume, doctor, uninstall and version", () => {
  const cwd = repo({ conf: "N=7\n", ".auto/measure.sh": MEASURE, ".auto/prompt.md": "# Autoresearch: cli\n" });
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd, encoding: "utf8", env: process.env });
  assert.match(run("--version").stdout, /^agy-autoresearch \d+\.\d+\.\d+/);
  assert.equal(run("run", "init_experiment", JSON.stringify({ cwd, name: "cli", metric_name: "total_ms" })).status, 0);
  const r = run("run", "run_experiment", JSON.stringify({ cwd, description: "baseline" }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /KEEP #1/);
  assert.match(run("status", cwd).stdout, /\| 1 \| [0-9a-f]{7} \| 7 \| keep \| baseline \|/);

  const paused = run("pause", cwd);
  assert.equal(paused.status, 0, paused.stderr);
  assert.match(paused.stdout, /Autoresearch paused/);
  const resumed = run("resume", cwd);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.match(resumed.stdout, /Autoresearch resumed/);

  const pluginsDir = fs.mkdtempSync(path.join(cwd, "plugins-"));
  const inst = run("install", "--dir", pluginsDir);
  assert.equal(inst.status, 0, inst.stderr);
  const doc = run("doctor", cwd, "--dir", pluginsDir);
  assert.equal(doc.status, 0, doc.stdout + doc.stderr);
  assert.match(doc.stdout, /Node\.js v/);
  assert.match(doc.stdout, /SessionStart hook:/);
  const uninst = run("uninstall", "--dir", pluginsDir);
  assert.equal(uninst.status, 0, uninst.stderr);
  assert.equal(fs.existsSync(path.join(pluginsDir, "agy-autoresearch")), false);
});

test("plugin validates with agy when available", { skip: spawnSync("agy", ["--version"]).status !== 0 }, () => {
  const r = spawnSync("agy", ["plugin", "validate", "--strict", ROOT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
