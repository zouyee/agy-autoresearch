// Deterministic session summary built from persisted state (.auto/prompt.md, ideas.md, log.jsonl).
// Port of pi-autoresearch compaction.ts. pi uses it to replace LLM compaction; agy has no
// compaction hook, so it is injected at SessionStart and returned by `autoresearch status`,
// which is where a fresh or compacted agent rehydrates.
import fs from "node:fs";
import path from "node:path";
import { reconstructState, firstSuccessfulRun, firstComparableBaseline } from "./jsonl.mjs";
import { logPath, promptPath, ideasPath } from "./paths.mjs";
import { timingSummary } from "./timing.mjs";
import { formatMetric, formatDelta, isBetter } from "./format.mjs";

const RECENT_RUN_LIMIT = 50;
const STATUS_WIDTH = "checks_failed".length;

const read = (p) => {
  try {
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  } catch {
    return "";
  }
};

function readable(workDir, p) {
  const r = path.relative(workDir, p);
  return !r || r.startsWith("..") || path.isAbsolute(r) ? p : r;
}

const segmentRuns = (s) => s.results.filter((r) => r.segment === s.currentSegment);

function bestRun(runs, direction) {
  const kept = runs.filter((r) => r.status === "keep" && Number.isFinite(r.metric));
  if (!kept.length) return null;
  return kept.reduce((b, r) => (isBetter(r.metric, b.metric, direction) ? r : b));
}

function sessionSection(s) {
  const runs = segmentRuns(s);
  const lines = ["## Session", "", `Goal: ${s.name ?? "—"}`, `Metric: ${s.metricName} — ${s.bestDirection} is better`];
  if (!runs.length) lines.push("Runs so far: 0");
  else {
    const c = { keep: 0, discard: 0, crash: 0, checks_failed: 0 };
    for (const r of runs) c[r.status]++;
    const parts = [`${c.keep} keep`, c.discard ? `${c.discard} discard` : "", c.crash ? `${c.crash} crash` : "", c.checks_failed ? `${c.checks_failed} checks_failed` : ""].filter(Boolean);
    lines.push(`Runs so far: ${runs.length} (${parts.join(" · ")})`);
  }
  const baseline = runs.find((r) => r.status === "keep" && Number.isFinite(r.metric));
  if (baseline) {
    lines.push(`Baseline (#${baseline.run}): ${formatMetric(baseline.metric)}${s.metricUnit}`);
    const best = bestRun(runs, s.bestDirection);
    if (best && best.run !== baseline.run) {
      let l = `Best     (#${best.run}): ${formatMetric(best.metric)}${s.metricUnit}${formatDelta(best.metric, baseline.metric)}`;
      const original = firstComparableBaseline(s.results, s.metricName, s.metricUnit, s.bestDirection);
      if (original && original.segment !== s.currentSegment && original.metric !== 0) {
        const pct = ((best.metric - original.metric) / Math.abs(original.metric)) * 100;
        l += ` (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}% from first baseline)`;
      }
      lines.push(l);
    }
  }
  return lines.join("\n");
}

function milestonesSection(s) {
  const kept = segmentRuns(s).filter((r) => r.status === "keep" && Number.isFinite(r.metric));
  if (kept.length <= 1) return "";
  const base = kept[0];
  const lines = kept.slice(-15).map((r) => {
    const finding = typeof r.asi?.finding === "string" && r.asi.finding.trim() ? ` — ${r.asi.finding.trim().slice(0, 180)}` : "";
    return `- #${r.run} ${formatMetric(r.metric)}${s.metricUnit}${formatDelta(r.metric, base.metric)}: ${r.description || "(no description)"}${finding}`;
  });
  return `## Kept Milestones (current segment)\n\n${lines.join("\n")}`;
}

function asiField(asi, key, label) {
  const v = asi?.[key];
  return typeof v === "string" && v.trim() ? `${label}: ${v.trim()}` : "";
}

function runLine(r, all) {
  const baseline = r.status === "crash" || r.status === "checks_failed" ? null : (firstSuccessfulRun(all, r.segment)?.metric ?? null);
  const head = `#${r.run} ${r.status.padEnd(STATUS_WIDTH)} ${formatMetric(r.metric)}${formatDelta(r.metric, baseline)}`;
  return [
    head,
    r.description ? `desc: ${r.description}` : "",
    r.timing ? timingSummary(r.timing) : "",
    asiField(r.asi, "hypothesis", "hyp"),
    asiField(r.asi, "next_action_hint", "next"),
    asiField(r.asi, "rollback_reason", "rollback"),
  ]
    .filter(Boolean)
    .join(" | ");
}

function recentRunsSection(s, workDir, jp) {
  const runs = s.results.slice(-RECENT_RUN_LIMIT);
  if (!runs.length) return "## Recent Runs\n\nNo runs yet — start with the first hypothesis.";
  return [
    `## Recent Runs (last ${runs.length})`,
    "",
    "Format: `#run status metric (delta) | desc | hyp: ... | next: ... | rollback: ...`",
    "",
    ...runs.map((r) => runLine(r, s.results)),
    "",
    `If you need more details, read additional lines from ${readable(workDir, jp)}.`,
  ].join("\n");
}

/** Full markdown summary of the persisted session. `header` replaces the default first section. */
export function buildSummary(workDir, { header, nextStep = true } = {}) {
  const jp = logPath(workDir);
  const mp = promptPath(workDir);
  const ip = ideasPath(workDir);
  const s = reconstructState(read(jp));
  const rules = read(mp).trim();
  const ideas = read(ip).trim();
  return [
    header ??
      [
        "# Autoresearch Session Summary",
        "",
        "The persisted autoresearch state below is the source of truth.",
        "Continue the experiment loop using only what is included here plus the live tools.",
      ].join("\n"),
    sessionSection(s),
    milestonesSection(s),
    rules ? `## Experiment Rules (${readable(workDir, mp)})\n\n${rules}` : "",
    ideas ? `## Ideas Backlog (${readable(workDir, ip)})\n\n${ideas}` : "",
    recentRunsSection(s, workDir, jp),
    nextStep
      ? [
          "## Next Step",
          "",
          "Pick the most promising hypothesis (from the ideas backlog or the latest `next:` hints in recent runs)",
          "and run the next experiment immediately. Do not stop until interrupted.",
        ].join("\n")
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
