// Install agy-autoresearch into Antigravity's plugin directory and self-check it.
// Steps: stage a copy next to the target, swap it in (previous install kept as .bak until success),
// run `agy plugin validate/enable` when agy is on PATH, then talk to the installed MCP server and
// run the installed SessionStart hook exactly as Antigravity would.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveWorkDir } from "./experiment.mjs";
import { hasSessionFiles } from "./paths.mjs";
import { readRuntime, isAlive, workerLogPath } from "./state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Runtime files only (no tests, docs or other hosts' manifests).
const RUNTIME = ["bin", "src", "rules", "skills", "assets", "plugin.json", "mcp_config.json", "hooks.json", "package.json", "LICENSE", "NOTICE", "README.md"];

export function defaultPluginsDir(env = process.env) {
  return path.join(env.GEMINI_HOME || path.join(os.homedir(), ".gemini"), "config", "plugins");
}

export async function install({ target, dryRun = false, env = process.env, agy = "agy" } = {}) {
  const dir = path.join(target || defaultPluginsDir(env), "agy-autoresearch");
  const log = [`install → ${dir}`];
  if (path.resolve(dir) === ROOT) throw new Error("target is the source checkout itself");
  if (dryRun) {
    log.push(`would copy: ${RUNTIME.join(", ")}`);
    return log.join("\n");
  }
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const stage = `${dir}.staging-${process.pid}`;
  const bak = `${dir}.bak`;
  fs.rmSync(stage, { recursive: true, force: true });
  for (const f of RUNTIME) fs.cpSync(path.join(ROOT, f), path.join(stage, f), { recursive: true });

  fs.rmSync(bak, { recursive: true, force: true });
  if (fs.existsSync(dir)) fs.renameSync(dir, bak);
  fs.renameSync(stage, dir);

  try {
    log.push(...agyCli(agy, dir, { toggle: !target }));
    log.push(await checkServer(dir));
    log.push(checkHook(dir));
  } catch (e) {
    // Roll back to the previous install so a broken copy never stays enabled.
    fs.rmSync(dir, { recursive: true, force: true });
    if (fs.existsSync(bak)) fs.renameSync(bak, dir);
    throw new Error(`self-check failed, previous install restored: ${e.message}`);
  }
  fs.rmSync(bak, { recursive: true, force: true });
  log.push("done. Start a NEW Antigravity session to load the tools, skills and session hook.");
  return log.join("\n");
}

function agyCli(agy, dir, { toggle = true } = {}) {
  const probe = spawnSync(agy, ["--version"], { encoding: "utf8", timeout: 10000 });
  if (probe.error || probe.status !== 0) return ["agy CLI not found: skipped validate/enable (enable agy-autoresearch under Customizations → Installed)"];
  const out = [`agy ${probe.stdout.trim()}`];
  const v = spawnSync(agy, ["plugin", "validate", "--strict", dir], { encoding: "utf8", timeout: 30000 });
  if (v.status !== 0) throw new Error(`agy plugin validate --strict: ${(v.stderr || v.stdout).trim()}`);
  out.push("✓ agy plugin validate --strict");
  if (toggle) {
    const e = spawnSync(agy, ["plugin", "enable", "agy-autoresearch"], { encoding: "utf8", timeout: 30000 });
    out.push(e.status === 0 ? "✓ agy plugin enable agy-autoresearch" : `! agy plugin enable failed: ${(e.stderr || e.stdout).trim()}`);
  }
  return out;
}

/** Start the installed server the way mcp_config.json says and list its tools. */
export function checkServer(dir) {
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "mcp_config.json"), "utf8"));
  const [name, srv] = Object.entries(cfg.mcpServers)[0];
  const args = srv.args.map((a) => a.replaceAll("${PLUGIN_ROOT}", dir));
  return new Promise((resolve, reject) => {
    const child = spawn(srv.command === "node" ? process.execPath : srv.command, args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    let buf = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("MCP server did not answer within 5s"));
    }, 5000);
    child.stdout.on("data", (c) => {
      buf += c;
      const line = buf.split("\n").find((l) => l.includes('"id":2'));
      if (!line) return;
      clearTimeout(timer);
      child.stdin.end();
      const tools = JSON.parse(line).result?.tools?.map((t) => t.name) || [];
      const want = Object.keys(srv.tools || {});
      const missing = want.filter((t) => !tools.includes(t));
      if (missing.length) reject(new Error(`server lacks eager tools: ${missing.join(", ")}`));
      else resolve(`✓ MCP server "${name}": ${tools.join(", ")}`);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  });
}

/** Run the installed SessionStart hook in a scratch workspace that holds a session; it must inject the summary. */
export function checkHook(dir) {
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, "hooks.json"), "utf8"));
  const cmd = Object.values(hooks)[0].SessionStart[0].command;
  // Antigravity passes the workspace in the payload; use a scratch git-less dir as the workspace.
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "agy-autoresearch-ws-"));
  fs.mkdirSync(path.join(ws, ".auto"));
  fs.writeFileSync(path.join(ws, ".auto", "prompt.md"), "# Autoresearch: install self-check\n");
  const r = spawnSync("/bin/sh", ["-c", cmd], { cwd: ws, input: JSON.stringify({ workspacePaths: [ws] }), encoding: "utf8", timeout: 5000, env: { ...process.env, PLUGIN_ROOT: dir, AGY_AUTORESEARCH_CACHE_DIR: path.join(ws, ".cache") } });
  fs.rmSync(ws, { recursive: true, force: true });
  let out;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    throw new Error(`SessionStart hook printed non-JSON: ${r.stdout.slice(0, 200)}`);
  }
  const text = out.injectSteps?.[0]?.systemMessage?.systemMessage;
  if (!text || !text.includes("install self-check")) throw new Error("SessionStart hook returned no session summary");
  return `✓ SessionStart hook: ${Buffer.byteLength(text)} B session summary`;
}

/** Uninstall agy-autoresearch from Antigravity's plugin directory. */
export function uninstall({ target, env = process.env, agy = "agy" } = {}) {
  const dir = path.join(target || defaultPluginsDir(env), "agy-autoresearch");
  if (path.resolve(dir) === ROOT) throw new Error("target is the source checkout itself");
  const log = [`uninstall ← ${dir}`];
  if (!target) {
    const probe = spawnSync(agy, ["--version"], { encoding: "utf8", timeout: 10000 });
    if (!probe.error && probe.status === 0) {
      const d = spawnSync(agy, ["plugin", "disable", "agy-autoresearch"], { encoding: "utf8", timeout: 30000 });
      log.push(d.status === 0 ? "✓ agy plugin disable agy-autoresearch" : `! agy plugin disable skipped: ${(d.stderr || d.stdout).trim()}`);
    }
  }
  const existed = fs.existsSync(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(`${dir}.bak`, { recursive: true, force: true });
  log.push(existed ? "✓ removed installed plugin files" : "✓ plugin directory was not present");
  log.push("done. Start a NEW Antigravity session for removal to take effect.");
  return log.join("\n");
}

/** Environment, plugin install, and workspace session diagnostics. */
export async function doctor({ cwd = process.cwd(), target, env = process.env, agy = "agy" } = {}) {
  const lines = [];
  let ok = true;
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 22) lines.push(`✓ Node.js v${process.versions.node} (>= 22 required)`);
  else {
    ok = false;
    lines.push(`✗ Node.js v${process.versions.node} is too old (>= 22 required)`);
  }

  for (const [bin, label] of [
    ["git", "git"],
    ["bash", "bash"],
  ]) {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (!r.error && r.status === 0) lines.push(`✓ ${label}: ${r.stdout.trim().split("\n")[0]}`);
    else {
      ok = false;
      lines.push(`✗ ${label} not found on PATH`);
    }
  }

  const pluginDir = path.join(target || defaultPluginsDir(env), "agy-autoresearch");
  const agyProbe = spawnSync(agy, ["--version"], { encoding: "utf8", timeout: 5000 });
  const hasAgy = !agyProbe.error && agyProbe.status === 0;
  lines.push(hasAgy ? `✓ agy CLI: ${agyProbe.stdout.trim().split("\n")[0]}` : "! agy CLI not found on PATH (optional for standalone CLI use)");

  if (fs.existsSync(pluginDir)) {
    lines.push(`✓ Plugin installed: ${pluginDir}`);
    if (hasAgy) {
      const v = spawnSync(agy, ["plugin", "validate", "--strict", pluginDir], { encoding: "utf8", timeout: 15000 });
      if (v.status === 0) lines.push("✓ agy plugin validate --strict");
      else {
        ok = false;
        lines.push(`✗ agy plugin validate --strict failed: ${(v.stderr || v.stdout).trim()}`);
      }
    }
    try {
      lines.push(await checkServer(pluginDir));
    } catch (e) {
      ok = false;
      lines.push(`✗ MCP server check failed: ${e.message}`);
    }
    try {
      lines.push(checkHook(pluginDir));
    } catch (e) {
      ok = false;
      lines.push(`✗ SessionStart hook check failed: ${e.message}`);
    }
  } else {
    lines.push(`! Plugin not installed at ${pluginDir} (run: agy-autoresearch install)`);
  }

  if (cwd && fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    const workDir = resolveWorkDir(cwd);
    if (hasSessionFiles(workDir)) {
      const rt = readRuntime(workDir);
      const mode = rt.paused ? "paused" : rt.finalized ? "finalized" : rt.active ? "active" : "off";
      lines.push(`• Session (${workDir}): ${mode}`);
      if (rt.worker) {
        lines.push(
          isAlive(rt.worker.pid)
            ? `• Worker alive: pid ${rt.worker.pid} (${rt.worker.description || "no description"})`
            : `! Stale worker record: pid ${rt.worker.pid} is not running (next run_experiment or pause cleans it up)`,
        );
      }
      const wlog = workerLogPath(workDir);
      if (fs.existsSync(wlog) && fs.statSync(wlog).size > 0) lines.push(`• Worker stderr log: ${wlog}`);
    } else {
      lines.push(`• Workspace (${workDir}): no active autoresearch session`);
    }
  }
  return { ok, text: lines.join("\n") };
}
