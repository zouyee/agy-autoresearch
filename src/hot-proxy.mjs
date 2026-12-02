// Thin zero-dependency MCP stdio hot-reload proxy (blue-green process swap).
// Holds the host's stdin/stdout permanently while running the real MCP server in a child
// `serve-inner` process. Before each request (when idle), checks file fingerprints by path
// (surviving install.mjs's atomic directory rename). On change, starts and handshakes a new
// child first; only swaps if healthy, keeping the old child alive if the new code fails to boot.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(PKG_ROOT, "bin", "agy-autoresearch.mjs");
const BOOT_TIMEOUT_MS = 5000;

/** Path-based fingerprint of runtime code; returns null if mid-swap (required files temporarily absent). */
export function computeFingerprint(root = PKG_ROOT) {
  const files = ["package.json", "bin/agy-autoresearch.mjs", "assets/template.html"];
  try {
    const srcDir = path.join(root, "src");
    for (const name of fs.readdirSync(srcDir).sort()) {
      if (name.endsWith(".mjs")) files.push(`src/${name}`);
    }
  } catch {
    return null;
  }
  const parts = [];
  for (const rel of files) {
    const st = fs.statSync(path.join(root, rel), { throwIfNoEntry: false });
    if (!st) {
      if (rel === "package.json" || rel === "bin/agy-autoresearch.mjs" || rel === "src/mcp.mjs") return null;
      continue;
    }
    parts.push(`${rel}:${st.dev}:${st.ino}:${st.size}:${Math.trunc(st.mtimeMs)}`);
  }
  return parts.join("|");
}

function createFrameParser(onMessage) {
  let buf = Buffer.alloc(0);
  let detected = "ndjson";
  return {
    get framing() {
      return detected;
    },
    feed(chunk) {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const head = buf.subarray(0, 64).toString("latin1");
        if (/^(?:Content-Length|Content-Type):/i.test(head.trimStart())) {
          detected = "lsp";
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
          onMessage(body);
          continue;
        }
        const nl = buf.indexOf(10);
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString("utf8").trim();
        buf = buf.subarray(nl + 1);
        if (line) onMessage(line);
      }
    },
  };
}

function encodeFrame(msg, framing) {
  const body = typeof msg === "string" ? msg : JSON.stringify(msg);
  return framing === "lsp" ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : `${body}\n`;
}

function stopChild(child) {
  if (!child) return;
  try {
    child.stdin.end();
  } catch {
    /* ignore */
  }
  const t = setTimeout(() => {
    try {
      child.kill("SIGTERM");
    } catch {
      /* gone */
    }
  }, 1000);
  t.unref?.();
}

export function createHotProxy({
  write,
  pkgRoot = PKG_ROOT,
  binPath = BIN,
  env = process.env,
  cwd = process.cwd(),
  onLog = () => {},
} = {}) {
  let active = null; // { proc, fingerprint, closed }
  let initMsg = null;
  let initializedNote = null;
  let lastToolsJson = null;
  let failedFingerprint = null;
  let reloadPromise = null;
  const inFlight = new Map(); // client request id -> true
  let drainWaiters = [];
  let closing = false;

  const sendToParent = (msg) => write(encodeFrame(msg, parentParser.framing));

  const checkDrain = () => {
    if (inFlight.size === 0 && drainWaiters.length) {
      const ws = drainWaiters;
      drainWaiters = [];
      for (const fn of ws) fn();
    }
  };

  function spawnInner(fingerprint) {
    const proc = spawn(process.execPath, [binPath, "serve-inner"], {
      cwd,
      env: { ...env, AGY_AUTORESEARCH_NO_HOT_RELOAD: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const inst = { proc, fingerprint, closed: false, pendingInternal: new Map(), stderr: "" };
    proc.stderr.on("data", (c) => {
      if (inst.stderr.length < 4096) inst.stderr += c.toString("utf8");
    });
    let lineBuf = "";
    proc.stdout.on("data", (c) => {
      lineBuf += c.toString("utf8");
      for (;;) {
        const nl = lineBuf.indexOf("\n");
        if (nl < 0) break;
        const raw = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!raw) continue;
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          continue;
        }
        // Handle proxy-internal handshake/probe responses first.
        if (msg.method === undefined && msg.id !== undefined && inst.pendingInternal.has(msg.id)) {
          const cb = inst.pendingInternal.get(msg.id);
          inst.pendingInternal.delete(msg.id);
          cb(msg);
          continue;
        }
        if (inst !== active) continue;
        // Normal response to a client request (object or batch).
        if (Array.isArray(msg)) {
          for (const item of msg) if (item?.id !== undefined && item?.method === undefined) inFlight.delete(item.id);
          sendToParent(msg);
          checkDrain();
          continue;
        }
        if (msg.method === undefined && msg.id !== undefined) {
          inFlight.delete(msg.id);
          if (initMsg && msg.id === initMsg.id && msg.result?.capabilities?.tools) {
            msg.result.capabilities.tools.listChanged = true;
          }
          if (Array.isArray(msg.result?.tools)) {
            lastToolsJson = JSON.stringify(msg.result.tools);
          }
          sendToParent(msg);
          checkDrain();
          continue;
        }
        // Server-initiated request or notification (e.g., roots/list).
        sendToParent(msg);
      }
    });
    proc.on("close", () => {
      inst.closed = true;
      for (const cb of inst.pendingInternal.values()) cb(null);
      inst.pendingInternal.clear();
      if (inst === active) {
        active = null;
        if (inFlight.size) {
          for (const id of inFlight.keys()) {
            sendToParent({ jsonrpc: "2.0", id, error: { code: -32603, message: "inner MCP server exited unexpectedly" } });
          }
          inFlight.clear();
          checkDrain();
        }
      }
    });
    return inst;
  }

  function internalRequest(inst, msg, timeoutMs = BOOT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (inst.closed) return reject(new Error("inner process already closed"));
      const timer = setTimeout(() => {
        inst.pendingInternal.delete(msg.id);
        reject(new Error(`inner MCP handshake timed out (${msg.method})`));
      }, timeoutMs);
      inst.pendingInternal.set(msg.id, (reply) => {
        clearTimeout(timer);
        if (!reply) return reject(new Error(`inner MCP exited during ${msg.method}: ${inst.stderr.trim().slice(0, 300)}`));
        resolve(reply);
      });
      inst.proc.stdin.write(JSON.stringify(msg) + "\n");
    });
  }

  async function bootAndHandshake(fingerprint) {
    const inst = spawnInner(fingerprint);
    try {
      if (initMsg) {
        const initId = "__proxy_init__";
        await internalRequest(inst, { ...initMsg, id: initId });
        if (initializedNote) inst.proc.stdin.write(JSON.stringify(initializedNote) + "\n");
        const list = await internalRequest(inst, { jsonrpc: "2.0", id: "__proxy_tools__", method: "tools/list", params: {} });
        const toolsJson = JSON.stringify(list?.result?.tools ?? null);
        const toolsChanged = lastToolsJson !== null && toolsJson !== lastToolsJson;
        lastToolsJson = toolsJson;
        return { inst, toolsChanged };
      }
      return { inst, toolsChanged: false };
    } catch (e) {
      stopChild(inst.proc);
      throw e;
    }
  }

  async function ensureChild() {
    if (reloadPromise) return reloadPromise;
    const fp = computeFingerprint(pkgRoot);
    const needsBoot = !active || active.closed;
    const needsReload = !needsBoot && inFlight.size === 0 && fp !== null && fp !== active.fingerprint && fp !== failedFingerprint;
    if (!needsBoot && !needsReload) return active;

    reloadPromise = (async () => {
      const targetFp = fp ?? active?.fingerprint ?? "";
      if (needsBoot) {
        const { inst } = await bootAndHandshake(targetFp);
        active = inst;
        failedFingerprint = null;
        return active;
      }
      // Blue-green swap: boot new child first; keep old child if new code is broken.
      try {
        const { inst, toolsChanged } = await bootAndHandshake(targetFp);
        const old = active;
        active = inst;
        failedFingerprint = null;
        stopChild(old?.proc);
        onLog(`hot-reloaded inner MCP server`);
        if (toolsChanged) sendToParent({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
      } catch (e) {
        failedFingerprint = targetFp;
        onLog(`hot-reload failed, keeping current server: ${e.message}`);
      }
      return active;
    })();
    try {
      return await reloadPromise;
    } finally {
      reloadPromise = null;
    }
  }

  let chain = Promise.resolve();
  function enqueue(fn) {
    chain = chain.then(fn, fn);
    return chain;
  }

  async function handleParentRaw(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      sendToParent({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      return;
    }

    // Response from parent to a server-initiated request (e.g. roots/list): bypass queue to avoid deadlock.
    if (!Array.isArray(msg) && msg && typeof msg === "object" && msg.method === undefined && msg.id !== undefined) {
      if (active && !active.closed) active.proc.stdin.write(raw + "\n");
      return;
    }

    await enqueue(async () => {
      if (closing) return;
      if (!Array.isArray(msg) && msg?.method === "initialize") {
        initMsg = msg;
        if (!active || active.closed) {
          const fp = computeFingerprint(pkgRoot) ?? "";
          active = spawnInner(fp);
        }
        if (msg.id !== undefined) inFlight.set(msg.id, true);
        active.proc.stdin.write(raw + "\n");
        return;
      }
      if (!Array.isArray(msg) && msg?.method === "notifications/initialized") {
        initializedNote = msg;
        if (active && !active.closed) active.proc.stdin.write(raw + "\n");
        return;
      }

      let inst;
      try {
        inst = await ensureChild();
      } catch (e) {
        if (!Array.isArray(msg) && msg?.id !== undefined) {
          sendToParent({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: `failed to start MCP server: ${e.message}` } });
        }
        return;
      }
      if (!inst || inst.closed) return;

      if (Array.isArray(msg)) {
        for (const item of msg) if (item?.id !== undefined && item?.method !== undefined) inFlight.set(item.id, true);
      } else if (msg?.id !== undefined && msg?.method !== undefined) {
        inFlight.set(msg.id, true);
      }
      inst.proc.stdin.write(raw + "\n");
    });
  }

  const parentParser = createFrameParser((raw) => {
    handleParentRaw(raw);
  });

  const drain = (timeoutMs = 5000) =>
    chain.then(() =>
      inFlight.size === 0
        ? undefined
        : new Promise((resolve) => {
            const t = setTimeout(resolve, timeoutMs);
            t.unref?.();
            drainWaiters.push(() => {
              clearTimeout(t);
              resolve();
            });
          }),
    );

  const shutdown = () => {
    closing = true;
    stopChild(active?.proc);
    active = null;
  };

  return { feed: (c) => parentParser.feed(c), drain, shutdown };
}

export function serveProxy() {
  const proxy = createHotProxy({
    write: (s) => process.stdout.write(s),
    onLog: (m) => process.stderr.write(`[agy-autoresearch] ${m}\n`),
  });
  const exit = () => {
    proxy.shutdown();
    process.exit(0);
  };
  process.on("SIGTERM", exit);
  process.on("SIGINT", exit);
  process.stdin.on("data", (c) => proxy.feed(c));
  process.stdin.on("end", () => {
    proxy.drain(5000).then(exit);
  });
  process.stdout.on("error", exit);
}
