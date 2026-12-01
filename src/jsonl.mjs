// `.auto/log.jsonl` parsing and state reconstruction.
// Port of pi-autoresearch extensions/pi-autoresearch/jsonl.ts. The log is the source of truth:
// every tool call rebuilds state from it, so restarts and context resets lose nothing.
import { parseTiming } from "./timing.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** The first kept, finite measurement is the baseline; failures never are. */
export function firstSuccessfulRun(runs, segment) {
  return runs.find((r) => r.segment === segment && r.status === "keep" && Number.isFinite(r.metric));
}

/** Compare resets only when metric identity, unit and direction still agree. */
export function firstComparableBaseline(runs, metricName, metricUnit, direction) {
  return runs.find(
    (r) => r.status === "keep" && Number.isFinite(r.metric) && r.metricName === metricName && r.metricUnit === metricUnit && r.direction === direction,
  );
}

export function inferMetricUnit(name) {
  if (name.endsWith("µs")) return "µs";
  if (name.endsWith("_ms")) return "ms";
  if (name.endsWith("_s") || name.endsWith("_sec")) return "s";
  if (name.endsWith("_kb")) return "kb";
  if (name.endsWith("_mb")) return "mb";
  return "";
}

function metricMapFrom(v) {
  if (!isObj(v)) return {};
  const out = {};
  for (const [k, x] of Object.entries(v)) if (typeof x === "number") out[k] = x;
  return out;
}

const statusFrom = (v) => (v === "discard" || v === "crash" || v === "checks_failed" ? v : "keep");

export function parseJsonlEntry(line) {
  try {
    const p = JSON.parse(line);
    return isObj(p) ? p : null;
  } catch {
    return null;
  }
}

export const isConfigEntry = (e) => isObj(e) && e.type === "config";
export const isRunEntry = (e) => isObj(e) && typeof e.run === "number";

export function hasConfigHeader(content) {
  return content.split("\n").filter(Boolean).some((l) => isConfigEntry(parseJsonlEntry(l)));
}

export function sessionName(content) {
  for (const l of content.split("\n").filter(Boolean)) {
    const e = parseJsonlEntry(l);
    if (isConfigEntry(e)) return e.name || "Autoresearch";
  }
  return "Autoresearch";
}

/** Rebuild session state. A config header after runs starts a new segment (re-init). */
export function reconstructState(content) {
  const state = { name: null, metricName: "metric", metricUnit: "", bestDirection: "lower", currentSegment: 0, results: [], secondaryMetrics: [], hasConfig: false };
  let segment = 0;
  for (const line of content.split("\n").filter(Boolean)) {
    const e = parseJsonlEntry(line);
    if (!e) continue;
    if (isConfigEntry(e)) {
      if (typeof e.name === "string") state.name = e.name;
      if (typeof e.metricName === "string") state.metricName = e.metricName;
      if (typeof e.metricUnit === "string") state.metricUnit = e.metricUnit;
      state.bestDirection = e.bestDirection === "higher" ? "higher" : "lower";
      if (state.results.length > 0) {
        state.secondaryMetrics = [];
        segment++;
      }
      state.currentSegment = segment;
      state.hasConfig = true;
      continue;
    }
    if (!isRunEntry(e)) continue;
    const run = {
      run: e.run,
      commit: typeof e.commit === "string" ? e.commit : "",
      metric: typeof e.metric === "number" ? e.metric : 0,
      metrics: metricMapFrom(e.metrics),
      status: statusFrom(e.status),
      description: typeof e.description === "string" ? e.description : "",
      timestamp: typeof e.timestamp === "number" ? e.timestamp : 0,
      segment,
      confidence: typeof e.confidence === "number" ? e.confidence : null,
      asi: isObj(e.asi) ? e.asi : undefined,
      timing: parseTiming(e.timing),
      metricName: state.metricName,
      metricUnit: state.metricUnit,
      direction: state.bestDirection,
    };
    state.results.push(run);
    for (const name of Object.keys(run.metrics)) {
      if (!state.secondaryMetrics.find((m) => m.name === name)) state.secondaryMetrics.push({ name, unit: inferMetricUnit(name) });
    }
  }
  return state;
}
