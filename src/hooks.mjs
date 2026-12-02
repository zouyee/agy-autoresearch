// Lifecycle hooks `.auto/hooks/{before,after}.sh`. Port of pi-autoresearch hooks.ts.
// pi delivers hook stdout as a steer message; MCP has no steer channel, so the caller
// appends the returned message to the tool result the agent reads next.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { hasConfigHeader } from "./jsonl.mjs";
import { hookScriptPath, logPath } from "./paths.mjs";

const TIMEOUT_MS = 30000;
const STDOUT_MAX_BYTES = 8 * 1024;
const STDERR_MAX_BYTES = 8 * 1024;
const TRUNCATION_MARKER = "\n…[truncated: hook stdout exceeded 8KB]";
const STDERR_TRUNCATION_MARKER = "\n…[truncated: hook stderr exceeded 8KB]";
const isWin = process.platform === "win32";

function truncateAtBoundary(buf) {
  const nl = buf.lastIndexOf(0x0a);
  if (nl >= 0) return buf.subarray(0, nl + 1);
  let end = buf.length;
  while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) end--;
  if (end > 0 && (buf[end - 1] & 0xc0) === 0xc0) end--;
  return buf.subarray(0, end);
}

function isExecutableFile(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

const NOT_FIRED = { fired: false, stdout: "", stderr: "", exitCode: null, timedOut: false, durationMs: 0 };

export function runHook(payload, { timeoutMs = TIMEOUT_MS } = {}) {
  const script = hookScriptPath(payload.cwd, payload.event);
  if (!isExecutableFile(script)) return Promise.resolve(NOT_FIRED);
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn("bash", [script], { cwd: payload.cwd, detached: !isWin });
    let stdout = "";
    let stdoutBytes = 0;
    let stdoutFull = false;
    let stderr = "";
    let stderrBytes = 0;
    let stderrFull = false;
    let timedOut = false;
    let done = false;
    let forceCloseTimer = null;
    const finish = (exitCode, extraErr = "") => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      resolve({ fired: true, stdout, stderr: extraErr ? (stderr ? `${stderr}\n${extraErr}` : extraErr) : stderr, exitCode, timedOut, durationMs: Date.now() - t0 });
    };
    const killGroup = () => {
      try {
        if (!isWin && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
      // If a detached grandchild still holds stdio open, never hang past timeout.
      forceCloseTimer = setTimeout(() => finish(null), 500);
      forceCloseTimer.unref?.();
    }, Math.max(1, timeoutMs));
    child.stdout.on("data", (chunk) => {
      if (stdoutFull) return;
      const remaining = STDOUT_MAX_BYTES - stdoutBytes;
      if (chunk.length <= remaining) {
        stdout += chunk.toString("utf8");
        stdoutBytes += chunk.length;
        return;
      }
      stdout += truncateAtBoundary(chunk.subarray(0, remaining)).toString("utf8") + TRUNCATION_MARKER;
      stdoutFull = true;
    });
    child.stderr.on("data", (chunk) => {
      if (stderrFull) return;
      const remaining = STDERR_MAX_BYTES - stderrBytes;
      if (chunk.length <= remaining) {
        stderr += chunk.toString("utf8");
        stderrBytes += chunk.length;
        return;
      }
      stderr += truncateAtBoundary(chunk.subarray(0, remaining)).toString("utf8") + STDERR_TRUNCATION_MARKER;
      stderrFull = true;
    });
    child.on("error", (e) => finish(null, e.message));
    child.on("close", (code) => finish(code));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

export function steerMessageFor(stage, r) {
  if (!r.fired) return null;
  if (r.timedOut) return `[${stage} hook timed out after ${TIMEOUT_MS / 1000}s]`;
  if (r.exitCode !== 0) {
    const parts = [`[${stage} hook exited ${r.exitCode}]`];
    if (r.stderr.trim()) parts.push(r.stderr.trim());
    if (r.stdout.trim()) parts.push(r.stdout.trim());
    return parts.join("\n");
  }
  return r.stdout.trim() || null;
}

export function hookLogEntry(stage, r) {
  return { type: "hook", stage, exit_code: r.exitCode, duration_ms: r.durationMs, stdout_bytes: Buffer.byteLength(r.stdout, "utf8"), timed_out: r.timedOut };
}

/** Run a hook, log it to `.auto/log.jsonl` (only once a config header exists), return the steer text. */
export async function fireHook(payload) {
  const r = await runHook(payload);
  if (r.fired) {
    const jp = logPath(payload.cwd);
    try {
      if (fs.existsSync(jp) && hasConfigHeader(fs.readFileSync(jp, "utf8"))) fs.appendFileSync(jp, JSON.stringify(hookLogEntry(payload.event, r)) + "\n");
    } catch {
      /* best effort */
    }
  }
  return steerMessageFor(payload.event, r);
}
