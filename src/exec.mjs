// Child process helpers with timeouts, output caps, and process-group kill (from flash-agy).
import { spawn } from "node:child_process";

const isWin = process.platform === "win32";

/**
 * Run a binary (no shell) or a shell command line.
 * @returns {Promise<{code:number|null, stdout:string, stderr:string, ms:number, timedOut:boolean, aborted?:boolean, error?:string}>}
 */
export function run(cmd, args, { cwd, timeoutMs = 60000, maxBytes = 4 * 1024 * 1024, shell = false, env, input, signal } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = shell
        ? spawn(isWin ? "cmd.exe" : "/bin/sh", isWin ? ["/d", "/s", "/c", cmd] : ["-c", cmd], {
            cwd,
            env: env || process.env,
            detached: !isWin,
            windowsVerbatimArguments: isWin,
          })
        : spawn(cmd, args, { cwd, env: env || process.env, detached: !isWin });
    } catch (e) {
      resolve({ code: null, stdout: "", stderr: "", ms: 0, timedOut: false, error: String(e.message || e) });
      return;
    }
    const out = [];
    const err = [];
    let outN = 0;
    let errN = 0;
    let timedOut = false;
    const cap = (arr, chunk, n) => {
      if (n < maxBytes) arr.push(chunk.subarray(0, maxBytes - n));
      return n + chunk.length;
    };
    child.stdout.on("data", (c) => (outN = cap(out, c, outN)));
    child.stderr.on("data", (c) => (errN = cap(err, c, errN)));
    const kill = () => {
      try {
        if (!isWin && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.max(1, timeoutMs));
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      kill();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code: null, stdout: "", stderr: "", ms: Date.now() - t0, timedOut, error: String(e.message || e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        ms: Date.now() - t0,
        timedOut,
        aborted,
      });
    });
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });
}
