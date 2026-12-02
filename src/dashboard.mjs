// Live browser dashboard (pi's `/autoresearch export`). Serves assets/template.html and the
// session log on 127.0.0.1 with Server-Sent Events. Runs inside the long-lived MCP server;
// the log is polled because the background worker, not this process, appends to it.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { logPath } from "./paths.mjs";
import { sessionName } from "./jsonl.mjs";

const TEMPLATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "template.html");

let server = null;
let serverPort = null;
let serverWorkDir = null;
let watched = null;
const clients = new Set();

const escapeHtml = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export function renderHtml(workDir) {
  const title = sessionName(fs.readFileSync(logPath(workDir), "utf8"));
  return fs
    .readFileSync(TEMPLATE, "utf8")
    .replace("__AUTORESEARCH_TITLE__", () => escapeHtml(title))
    .replace("__AUTORESEARCH_LOGO__", "");
}

function broadcast() {
  for (const res of clients) {
    try {
      res.write(`event: jsonl-updated\ndata: ${Date.now()}\n\n`);
    } catch {
      clients.delete(res);
    }
  }
}

export function stopDashboard() {
  for (const c of clients) {
    try {
      c.end();
    } catch {
      /* ignore */
    }
  }
  clients.clear();
  if (watched) fs.unwatchFile(watched, broadcast);
  watched = null;
  server?.close();
  server = null;
  serverPort = null;
  serverWorkDir = null;
}

function openInBrowser(url) {
  const child =
    process.platform === "win32"
      ? spawn("cmd", ["/c", "start", "", url], { detached: true, shell: true, stdio: "ignore" })
      : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

const LOCAL_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

/** Start (or reuse) the dashboard server for `workDir`. Returns the URL. */
export async function exportDashboard(workDir, { open = true, keepAlive = false } = {}) {
  const jp = logPath(workDir);
  if (!fs.existsSync(jp)) throw new Error(`No ${path.basename(jp)} found — run some experiments first`);
  if (!(server && serverWorkDir === workDir)) {
    stopDashboard();
    const s = http.createServer((req, res) => {
      const host = req.headers.host;
      if (host && !LOCAL_HOST_RE.test(host)) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("Forbidden: invalid Host header");
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        res.write("retry: 1000\n\n");
        clients.add(res);
        res.on("close", () => clients.delete(res));
        return;
      }
      try {
        if (url.pathname === "/") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          return res.end(renderHtml(workDir));
        }
        if (url.pathname === "/autoresearch.jsonl") {
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          return res.end(fs.readFileSync(jp));
        }
      } catch {
        /* fall through */
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve, reject) => {
      s.once("error", reject);
      s.listen(0, "127.0.0.1", resolve);
    });
    if (!keepAlive) s.unref();
    server = s;
    serverPort = s.address().port;
    serverWorkDir = workDir;
    watched = jp;
    fs.watchFile(jp, { interval: 1000, persistent: keepAlive }, broadcast);
  }
  const url = `http://127.0.0.1:${serverPort}`;
  if (open && !process.env.AGY_AUTORESEARCH_NO_BROWSER) openInBrowser(url);
  return url;
}
