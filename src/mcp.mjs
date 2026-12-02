// Minimal zero-dependency MCP stdio server (JSON-RPC 2.0).
// Accepts NDJSON and Content-Length framing, answers in the framing the client used.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { listTools, callTool, ToolError } from "./tools.mjs";
import { stopDashboard } from "./dashboard.mjs";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version;

export const INSTRUCTIONS = [
  "agy-autoresearch runs an autonomous optimization loop: try an idea, measure it, keep what works, revert what doesn't, repeat.",
  "- The user starts it (\"autoresearch <goal>\") → call `autoresearch` {action:\"start\", context}; pause/resume/finalize/status/export the same way.",
  "- Setup and loop rules live in the `autoresearch-create` skill; call `init_experiment` before any benchmark, then `run_experiment` for every attempt.",
  "- Never replace these tools with hand-written logs or shell loops.",
].join("\n");

export function createServer({ write, env = process.env, processCwd = process.cwd() }) {
  let framing = "ndjson";
  let clientCaps = {};
  let roots = null;
  let nextId = 1;
  const pending = new Map();

  const send = (msg) => {
    const body = JSON.stringify(msg);
    write(framing === "lsp" ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : `${body}\n`);
  };

  function request(method, params, timeoutMs = 1000) {
    const id = `srv-${nextId++}`;
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        pending.delete(id);
        resolve(null);
      }, timeoutMs);
      pending.set(id, (m) => {
        clearTimeout(t);
        resolve(m.result ?? null);
      });
      send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async function resolveCwd(args) {
    if (typeof args.cwd === "string" && args.cwd) {
      if (!path.isAbsolute(args.cwd)) throw new ToolError("cwd must be an absolute path");
      if (!fs.statSync(args.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new ToolError(`cwd is not a directory: ${args.cwd}`);
      return args.cwd;
    }
    if (clientCaps.roots && roots === null) {
      const r = await request("roots/list", {});
      roots = (r?.roots || []).map((x) => x.uri).filter((u) => u?.startsWith("file://")).map((u) => fileURLToPath(u));
    }
    if (roots?.length) return roots[0];
    const envCwd = env.AGY_AUTORESEARCH_CWD || env.CLAUDE_PROJECT_DIR;
    if (envCwd && path.isAbsolute(envCwd)) return envCwd;
    const p = path.resolve(processCwd);
    const bad = p === path.parse(p).root || p === os.homedir() || p === PKG_ROOT || p.startsWith(PKG_ROOT + path.sep);
    if (bad) throw new ToolError(`no workspace known (server cwd is ${p}); pass "cwd": "<absolute workspace path>"`);
    return p;
  }

  let inFlight = 0;
  let onDrain = null;
  const finishOne = () => {
    inFlight--;
    if (inFlight === 0 && onDrain) {
      const fn = onDrain;
      onDrain = null;
      fn();
    }
  };

  async function handle(msg) {
    if (!msg || typeof msg !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
    if (msg.method === undefined && msg.id !== undefined) {
      pending.get(msg.id)?.(msg);
      pending.delete(msg.id);
      return null;
    }
    const { id, method, params = {} } = msg;
    const isNote = id === undefined;
    const ok = (result) => (isNote ? null : { jsonrpc: "2.0", id, result });
    const fail = (code, message) => (isNote ? null : { jsonrpc: "2.0", id, error: { code, message } });
    switch (method) {
      case "initialize": {
        clientCaps = params.capabilities || {};
        const v = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[1];
        return ok({ protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: "agy-autoresearch", version: VERSION }, instructions: INSTRUCTIONS });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "notifications/roots/list_changed":
        roots = null;
        return null;
      case "ping":
        return ok({});
      case "tools/list":
        return ok({ tools: listTools() });
      case "resources/list":
        return ok({ resources: [] });
      case "resources/templates/list":
        return ok({ resourceTemplates: [] });
      case "prompts/list":
        return ok({ prompts: [] });
      case "tools/call": {
        let args = params.arguments ?? {};
        if (typeof args === "string") {
          try {
            args = JSON.parse(args);
          } catch {
            return ok(textResult("arguments is a string that is not valid JSON", true));
          }
        }
        try {
          const cwd = await resolveCwd(args);
          const r = await callTool(params.name, args, { cwd });
          return ok(textResult(r.text, r.ok === false));
        } catch (e) {
          return ok(textResult(e instanceof ToolError ? e.message : `internal error: ${e?.stack || e}`, true));
        }
      }
      default:
        return isNote ? null : fail(-32601, `method not found: ${method}`);
    }
  }

  async function dispatch(raw) {
    inFlight++;
    try {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
        return;
      }
      if (Array.isArray(msg)) {
        if (!msg.length) return send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "empty batch" } });
        const out = (await Promise.all(msg.map(handle))).filter(Boolean);
        if (out.length) send(out);
        return;
      }
      const r = await handle(msg);
      if (r) send(r);
    } finally {
      finishOne();
    }
  }

  let buf = Buffer.alloc(0);
  function feed(chunk) {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const head = buf.subarray(0, 64).toString("latin1");
      if (/^(?:Content-Length|Content-Type):/i.test(head.trimStart())) {
        framing = "lsp";
        const sep = buf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const m = buf.subarray(0, sep).toString("latin1").match(/Content-Length:\s*(\d+)/i);
        const len = m ? +m[1] : -1;
        if (len < 0) {
          buf = buf.subarray(sep + 4);
          continue;
        }
        if (buf.length < sep + 4 + len) return;
        const body = buf.subarray(sep + 4, sep + 4 + len).toString("utf8");
        buf = buf.subarray(sep + 4 + len);
        dispatch(body);
        continue;
      }
      const nl = buf.indexOf(10);
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (line) dispatch(line);
    }
  }
  const drain = (timeoutMs = 5000) =>
    inFlight === 0
      ? Promise.resolve()
      : new Promise((resolve) => {
          const t = setTimeout(resolve, timeoutMs);
          t.unref?.();
          onDrain = () => {
            clearTimeout(t);
            resolve();
          };
        });
  return { feed, handle, drain };
}

function textResult(text, isError) {
  return { content: [{ type: "text", text }], isError };
}

export function serve() {
  const server = createServer({ write: (s) => process.stdout.write(s) });
  const shutdown = () => {
    stopDashboard();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.stdin.on("data", (c) => server.feed(c));
  process.stdin.on("end", () => {
    server.drain(5000).then(shutdown);
  });
  process.stdout.on("error", shutdown);
}
