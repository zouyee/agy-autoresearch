// The `autoresearch` tool: agy plugins cannot register slash commands, so pi's `/autoresearch`
// subcommands become actions of one MCP tool. The user says "pause autoresearch", the agent
// calls {action:"pause"}. Semantics follow pi-autoresearch commands.ts / index.ts.
import fs from "node:fs";
import { loadState, currentResults, findBaselineMetric, findBestMetric, resolveWorkDir, validateWorkDir, readMaxExperiments, computeConfidence, sessionSnapshot, readLastRun } from "./experiment.mjs";
import { promptPath, sessionFileCandidates, hasSessionFiles } from "./paths.mjs";
import { readRuntime, writeRuntime, isAlive } from "./state.mjs";
import { abortWorker } from "./worker.mjs";
import { exportDashboard, stopDashboard } from "./dashboard.mjs";
import { buildSummary } from "./summary.mjs";
import { fireHook } from "./hooks.mjs";
import { formatNum, formatDelta } from "./format.mjs";
import { formatDuration, timingSummary } from "./timing.mjs";

export const ACTIONS = [
  ["start", "Enter autoresearch mode. With `.auto/prompt.md`: resume the loop using `context`. Without: set up a new session (load the autoresearch-create skill)."],
  ["status", "Results table, baseline/best, confidence, running experiment (pi's dashboard)."],
  ["pause", "Pause the loop, keeping history. Aborts an in-progress run (pi's Esc)."],
  ["resume", "Resume a paused session without resetting its baseline or history."],
  ["off", "Legacy alias: pauses when `.auto/prompt.md` exists, otherwise turns the mode off."],
  ["finalize", "Stop the loop (aborting a run), then load the autoresearch-finalize skill."],
  ["clear", "Delete `.auto/log.jsonl` and reset results; stays paused when the playbook exists."],
  ["export", "Open a live dashboard in the browser (served on 127.0.0.1)."],
  ["summary", "Full persisted-state summary: playbook, ideas, last 50 runs (rehydrate after context loss)."],
  ["help", "Show this help."],
];

export function helpText() {
  const w = Math.max(...ACTIONS.map(([n]) => n.length)) + 2;
  return [
    `Usage: autoresearch {action: ${ACTIONS.map(([n]) => n).join("|")}}`,
    "",
    ...ACTIONS.map(([n, d]) => `${n.padEnd(w)}${d}`),
    "",
    "Examples (what the user says → call):",
    '  "autoresearch: optimize unit test runtime, monitor correctness" → {action:"start", context:"optimize unit test runtime, monitor correctness"}',
    '  "pause autoresearch" → {action:"pause"}   "resume" → {action:"resume"}   "show the dashboard" → {action:"export"}',
  ].join("\n");
}

function statusText(cwd, workDir) {
  const state = loadState(workDir);
  const rt = readRuntime(workDir);
  const mode = rt.paused ? "paused" : rt.finalized ? "finalized" : rt.active ? "active" : "off";
  const lines = [`autoresearch ${mode} — ${state.name ?? "(no session)"}`];
  if (!state.hasConfig) {
    lines.push("No experiment session yet. Start with {action:\"start\", context:\"<goal>\"}.");
    return lines.join("\n");
  }
  const cur = currentResults(state.results, state.currentSegment);
  const baseline = findBaselineMetric(state.results, state.currentSegment);
  const best = findBestMetric(state.results, state.currentSegment, state.bestDirection);
  const max = readMaxExperiments(cwd);
  const conf = computeConfidence(state.results, state.currentSegment, state.bestDirection);
  lines.push(`Metric: ${state.metricName} (${state.metricUnit || "unitless"}, ${state.bestDirection} is better)`);
  lines.push(
    `Runs: ${cur.length}${max !== null ? ` / ${max} max` : ""} · baseline ${formatNum(baseline, state.metricUnit)} · best ${formatNum(best, state.metricUnit)}${best !== null ? formatDelta(best, baseline) : ""}` +
      (conf !== null ? ` · confidence ${conf.toFixed(1)}×` : ""),
  );
  const w = rt.worker;
  if (w && isAlive(w.pid)) lines.push(`⏳ Running ${formatDuration((Date.now() - w.startedAt) / 1000)}: ${w.description || "(no description)"} — call run_experiment to wait for it`);
  if (cur.length) {
    lines.push("", "| # | commit | metric | status | description |", "|---|---|---|---|---|");
    for (const r of cur.slice(-30)) {
      const delta = r.status === "keep" || r.status === "discard" ? formatDelta(r.metric, baseline) : "";
      lines.push(`| ${r.run} | ${r.commit || "—"} | ${formatNum(r.metric, state.metricUnit)}${delta} | ${r.status} | ${(r.description || "").replace(/\|/g, "\\|").slice(0, 80)} |`);
    }
    const last = cur[cur.length - 1];
    if (last.timing) lines.push("", `Last run: ${timingSummary(last.timing)}`);
  }
  if (state.currentSegment > 0) lines.push(`(segment ${state.currentSegment + 1}; earlier segments in .auto/log.jsonl)`);
  return lines.join("\n");
}

async function activate(workDir) {
  writeRuntime(workDir, { active: true, paused: false, finalized: false, iterationStartedAt: Date.now(), runsSinceActivation: 0 });
  const state = loadState(workDir);
  return fireHook({ event: "before", cwd: workDir, next_run: state.results.length + 1, last_run: readLastRun(workDir), session: sessionSnapshot(state) });
}

export async function control(args, cwd) {
  const err = validateWorkDir(cwd);
  if (err) return { ok: false, text: `❌ ${err}` };
  const workDir = resolveWorkDir(cwd);
  const action = (args.action || "help").toLowerCase();
  const hasPrompt = fs.existsSync(promptPath(workDir));
  switch (action) {
    case "help":
    case "-h":
    case "--help":
      return { ok: true, text: helpText() };
    case "status":
      return { ok: true, text: statusText(cwd, workDir) };
    case "summary":
      return { ok: true, text: hasSessionFiles(workDir) ? buildSummary(workDir) : "No autoresearch session in this directory." };
    case "start": {
      const context = (args.context || "").trim();
      if (hasPrompt) {
        const steer = await activate(workDir);
        let text = buildSummary(workDir, {
          header: `# Autoresearch resumed\n\nAutoresearch mode ON.${context ? ` User context for this resume: ${context}` : ""}\nRead the state below, update .auto/prompt.md if the context changes the plan, then continue the loop with run_experiment.`,
        });
        if (!loadState(workDir).hasConfig) text += "\n\nNo tool-managed config exists yet: call init_experiment immediately.";
        if (steer) text += `\n\n── before hook ──\n${steer}`;
        return { ok: true, text };
      }
      const steer = await activate(workDir);
      return {
        ok: true,
        text:
          `Autoresearch mode ON (new session).${context ? `\nGoal from the user: ${context}` : ""}\n` +
          "Load the `autoresearch-create` skill now and follow it: infer goal and metric, call init_experiment immediately, then write .auto/prompt.md, .auto/measure.sh (and .auto/checks.sh if correctness matters) and start the loop." +
          (steer ? `\n\n── before hook ──\n${steer}` : ""),
      };
    }
    case "pause": {
      const aborted = await abortWorker(workDir);
      writeRuntime(workDir, { active: false, paused: true, iterationStartedAt: null, ...(aborted ? {} : { lastResult: null }) });
      return {
        ok: true,
        text: `⏸ Autoresearch paused${aborted ? " — aborted the running experiment (not logged; working tree left as is)" : ""}. Stop the loop now. Resume with {action:"resume"}; stop for good with {action:"finalize"} or by deleting .auto/.`,
      };
    }
    case "off": {
      if (hasPrompt) return control({ ...args, action: "pause" }, cwd);
      const aborted = await abortWorker(workDir);
      writeRuntime(workDir, { active: false, paused: false, lastResult: null });
      stopDashboard();
      return { ok: true, text: aborted ? "Autoresearch mode OFF — aborted current run" : "Autoresearch mode OFF" };
    }
    case "resume": {
      const rt = readRuntime(workDir);
      if (!hasSessionFiles(workDir)) return { ok: false, text: "No autoresearch session to resume here. Use {action:\"start\", context:\"<goal>\"}." };
      if (rt.finalized) return { ok: false, text: "This session was finalized. Call init_experiment (or {action:\"start\"}) to begin a new one." };
      const steer = await activate(workDir);
      let text = buildSummary(workDir, { header: "# Autoresearch resumed\n\nAutoresearch mode ON. Baseline and history are unchanged. Continue the loop with run_experiment." });
      if (steer) text += `\n\n── before hook ──\n${steer}`;
      return { ok: true, text };
    }
    case "finalize": {
      const aborted = await abortWorker(workDir);
      const state = loadState(workDir);
      const hasRuns = state.results.length > 0;
      writeRuntime(workDir, { active: false, paused: false, finalized: hasRuns, lastResult: null });
      stopDashboard();
      const head = `🛑 Autoresearch loop stopped${aborted ? " (aborted the running experiment)" : ""}.`;
      if (!hasRuns) return { ok: true, text: `${head} No experiments were logged, so there is nothing to finalize.` };
      return { ok: true, text: `${head}\nLoad the \`autoresearch-finalize\` skill now and follow it: group kept experiments into independent branches and wait for the user's approval of the grouping.` };
    }
    case "clear": {
      const aborted = await abortWorker(workDir);
      const c = sessionFileCandidates(workDir, "log");
      for (const p of [c.current, c.legacy]) fs.rmSync(p, { force: true });
      writeRuntime(workDir, { active: false, paused: hasPrompt, finalized: false, iterationStartedAt: null, lastResult: null });
      stopDashboard();
      return {
        ok: true,
        text: `🗑 Deleted .auto/log.jsonl${aborted ? " (aborted the running experiment)" : ""}.${hasPrompt ? " Session remains paused because .auto/prompt.md exists; resume with {action:\"resume\"} and call init_experiment for a new baseline." : ""}`,
      };
    }
    case "export": {
      try {
        const url = await exportDashboard(workDir);
        return { ok: true, text: `Dashboard at ${url} (live updates; opened in the browser). It stays up while this MCP server runs.` };
      } catch (e) {
        return { ok: false, text: `Export failed: ${e.message}` };
      }
    }
    default:
      return { ok: false, text: `Unknown action "${args.action}".\n\n${helpText()}` };
  }
}
