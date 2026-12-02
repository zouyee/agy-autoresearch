#!/usr/bin/env node
// agy-autoresearch entry point.
//   agy-autoresearch [serve]                        MCP stdio server
//   agy-autoresearch run <tool> <json|@file|->      call a tool once (no MCP)
//   agy-autoresearch status|summary|pause|resume [dir]  manage or inspect a session
//   agy-autoresearch export [dir]                   serve the live dashboard until Ctrl-C
//   agy-autoresearch install [--dir d] [--dry-run]  install into Antigravity
//   agy-autoresearch uninstall [--dir d]            remove from Antigravity
//   agy-autoresearch doctor [dir] [--dir d]         verify environment, plugin and session
//   agy-autoresearch session-start                  SessionStart hook (reads JSON on stdin)
//   agy-autoresearch worker <job.json>              internal: background experiment runner
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [cmd = "serve", ...rest] = process.argv.slice(2);
const PKG_VERSION = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version;

function flag(name) {
  const i = rest.indexOf(name);
  if (i < 0) return undefined;
  const v = rest[i + 1];
  rest.splice(i, 2);
  return v;
}

async function main() {
  switch (cmd) {
    case "serve": {
      if (process.env.AGY_AUTORESEARCH_NO_HOT_RELOAD === "1") {
        const { serve } = await import("../src/mcp.mjs");
        return serve();
      }
      const { serveProxy } = await import("../src/hot-proxy.mjs");
      return serveProxy();
    }
    case "serve-inner": {
      const { serve } = await import("../src/mcp.mjs");
      return serve();
    }
    case "session-start": {
      const { runSessionStart } = await import("../src/session-start.mjs");
      return runSessionStart();
    }
    case "worker": {
      const { workerMain } = await import("../src/worker.mjs");
      return workerMain(rest[0]);
    }
    case "run": {
      const [tool, src = "-"] = rest;
      if (!tool) throw new Error("usage: agy-autoresearch run <tool> <json|@file|->");
      const raw = src === "-" ? fs.readFileSync(0, "utf8") : src.startsWith("@") ? fs.readFileSync(src.slice(1), "utf8") : src;
      const args = JSON.parse(raw);
      const { callTool } = await import("../src/tools.mjs");
      const r = await callTool(tool, args, { cwd: path.resolve(args.cwd || process.cwd()) });
      process.stdout.write(r.text + "\n");
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case "status":
    case "summary":
    case "pause":
    case "resume": {
      const { control } = await import("../src/control.mjs");
      const r = await control({ action: cmd }, path.resolve(rest[0] || process.cwd()));
      process.stdout.write(r.text + "\n");
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case "export": {
      const { exportDashboard } = await import("../src/dashboard.mjs");
      const { resolveWorkDir } = await import("../src/experiment.mjs");
      const url = await exportDashboard(resolveWorkDir(path.resolve(rest[0] || process.cwd())), { keepAlive: true });
      process.stdout.write(`Dashboard at ${url} (live updates). Ctrl-C to stop.\n`);
      return;
    }
    case "install": {
      const { install } = await import("../src/install.mjs");
      const target = flag("--dir");
      process.stdout.write((await install({ target, dryRun: rest.includes("--dry-run") })) + "\n");
      return;
    }
    case "uninstall": {
      const { uninstall } = await import("../src/install.mjs");
      const target = flag("--dir");
      process.stdout.write(uninstall({ target }) + "\n");
      return;
    }
    case "doctor": {
      const { doctor } = await import("../src/install.mjs");
      const target = flag("--dir");
      const r = await doctor({ cwd: path.resolve(rest[0] || process.cwd()), target });
      process.stdout.write(r.text + "\n");
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case "-v":
    case "--version":
    case "version":
      process.stdout.write(`agy-autoresearch ${PKG_VERSION}\n`);
      return;
    case "-h":
    case "--help":
    case "help":
      process.stdout.write(
        fs
          .readFileSync(new URL(import.meta.url), "utf8")
          .split("\n")
          .slice(1, 11)
          .map((l) => l.replace(/^\/\/ ?/, ""))
          .join("\n") + "\n",
      );
      return;
    default:
      throw new Error(`unknown command ${cmd}; try --help`);
  }
}

main().catch((e) => {
  process.stderr.write(`agy-autoresearch: ${e.message}\n`);
  process.exit(2);
});
