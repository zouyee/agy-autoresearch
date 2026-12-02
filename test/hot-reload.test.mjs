import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { repo } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME = ["bin", "src", "assets", "package.json"];

/** Copy minimal runtime into a temp dir so tests can mutate code and swap directories freely. */
function copyRuntime(dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const rel of RUNTIME) fs.cpSync(path.join(ROOT, rel), path.join(dest, rel), { recursive: true });
}

function startMcpClient(binPath, { framing = "ndjson" } = {}) {
  const child = spawn(process.execPath, [binPath, "serve"], {
    cwd: os.tmpdir(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = Buffer.alloc(0);
  const waiters = new Map();
  const notifications = [];
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c.toString("utf8")));

  const onMessage = (raw) => {
    const msg = JSON.parse(raw);
    if (msg.id !== undefined && msg.method === undefined && waiters.has(msg.id)) {
      const fn = waiters.get(msg.id);
      waiters.delete(msg.id);
      fn(msg);
      return;
    }
    notifications.push(msg);
  };

  child.stdout.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    for (;;) {
      if (framing === "lsp") {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const m = buf.subarray(0, sep).toString("latin1").match(/Content-Length:\s*(\d+)/i);
        const len = m ? +m[1] : -1;
        if (len < 0 || buf.length < sep + 4 + len) return;
        const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
        buf = buf.subarray(sep + 4 + len);
        onMessage(body);
        continue;
      }
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (line) onMessage(line);
    }
  });

  const sendRaw = (obj) => {
    const body = JSON.stringify(obj);
    if (framing === "lsp") child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    else child.stdin.write(body + "\n");
  };

  const request = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`timeout waiting for id=${id} (${method}); stderr=${stderr}`));
      }, 8000);
      waiters.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      sendRaw({ jsonrpc: "2.0", id, method, params });
    });

  const notify = (method, params = {}) => sendRaw({ jsonrpc: "2.0", method, params });
  const close = () =>
    new Promise((resolve) => {
      child.once("close", resolve);
      child.stdin.end();
    });

  return { request, notify, notifications, close, getStderr: () => stderr };
}

test("hot-reload: picks up code edits, atomic directory swaps, tools/list_changed, and rolls back broken edits", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ar-hot-"));
  const liveDir = path.join(base, "plugin");
  const ws = repo({ a: "1\n" });
  copyRuntime(liveDir);
  const binPath = path.join(liveDir, "bin", "agy-autoresearch.mjs");
  const client = startMcpClient(binPath);

  try {
    const init = await client.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    assert.equal(init.result.capabilities.tools.listChanged, true);
    client.notify("notifications/initialized");
    const list1 = await client.request(2, "tools/list");
    assert.equal(list1.result.tools.length, 3);

    const r1 = await client.request(3, "tools/call", { name: "autoresearch", arguments: { cwd: ws, action: "help" } });
    assert.match(r1.result.content[0].text, /Usage: autoresearch/);

    // 1) In-place file edit hot-reloads on the next tools/call over the SAME stdio pipe.
    const ctrlPath = path.join(liveDir, "src", "control.mjs");
    const origCtrl = fs.readFileSync(ctrlPath, "utf8");
    fs.writeFileSync(ctrlPath, origCtrl.replace("Usage: autoresearch", "Usage: HOT-RELOADED-V2"));

    const r2 = await client.request(4, "tools/call", { name: "autoresearch", arguments: { cwd: ws, action: "help" } });
    assert.match(r2.result.content[0].text, /Usage: HOT-RELOADED-V2/);

    // 2) Broken code edit keeps the healthy running inner server alive (blue-green rollback).
    fs.writeFileSync(ctrlPath, "export function broken( { !!! syntax error");
    const r3 = await client.request(5, "tools/call", { name: "autoresearch", arguments: { cwd: ws, action: "help" } });
    assert.match(r3.result.content[0].text, /Usage: HOT-RELOADED-V2/);

    // 3) Atomic directory swap (exact install.mjs pattern) + tool description change emits list_changed.
    const stageDir = path.join(base, "plugin.stage");
    const bakDir = path.join(base, "plugin.bak");
    copyRuntime(stageDir);
    const stageCtrl = path.join(stageDir, "src", "control.mjs");
    fs.writeFileSync(stageCtrl, fs.readFileSync(stageCtrl, "utf8").replace("Usage: autoresearch", "Usage: ATOMIC-SWAP-V3"));
    const stageTools = path.join(stageDir, "src", "tools.mjs");
    fs.writeFileSync(stageTools, fs.readFileSync(stageTools, "utf8").replace("Show this help", "Show this help (v3)").replace("Initialize the experiment session.", "Initialize the experiment session (v3)."));
    fs.renameSync(liveDir, bakDir);
    fs.renameSync(stageDir, liveDir);

    const r4 = await client.request(6, "tools/call", { name: "autoresearch", arguments: { cwd: ws, action: "help" } });
    assert.match(r4.result.content[0].text, /Usage: ATOMIC-SWAP-V3/);
    assert.ok(
      client.notifications.some((n) => n.method === "notifications/tools/list_changed"),
      `expected notifications/tools/list_changed, got ${JSON.stringify(client.notifications)}`,
    );
  } finally {
    await client.close();
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("hot-reload: supports Content-Length (LSP) framing end-to-end", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ar-hot-lsp-"));
  const liveDir = path.join(base, "plugin");
  copyRuntime(liveDir);
  const client = startMcpClient(path.join(liveDir, "bin", "agy-autoresearch.mjs"), { framing: "lsp" });
  try {
    const init = await client.request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {} });
    assert.equal(init.result.serverInfo.name, "agy-autoresearch");
    client.notify("notifications/initialized");
    const ping = await client.request(2, "ping");
    assert.deepEqual(ping.result, {});
  } finally {
    await client.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
