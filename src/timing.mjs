// Loop timing. Port of pi-autoresearch extensions/pi-autoresearch/timing.ts.
import { StringDecoder } from "node:string_decoder";

export const RESERVED_SPANS = ["run_experiment", "checks", "agent/other"];

/** Rounded whole seconds, with compact minute/hour formatting. */
export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
  return `${Math.floor(total / 3600)}h ${Math.floor(total / 60) % 60}m ${total % 60}s`;
}

/** Parses `TIMING start|end <name> [unix_ms]` markers from streamed stdout/stderr. */
export class TimingCollector {
  constructor(startedAt) {
    this.spans = [];
    this.warnings = [];
    this.streams = new Map();
    this.open = new Map();
    this.markers = 0;
    this.startedAt = startedAt;
  }
  warn(message) {
    if (this.warnings.length < 8) this.warnings.push(message);
  }
  feed(chunk, stream = "stdout", now = Date.now()) {
    let state = this.streams.get(stream);
    if (!state) {
      state = { decoder: new StringDecoder("utf8"), pending: "" };
      this.streams.set(stream, state);
    }
    state.pending += typeof chunk === "string" ? chunk : state.decoder.write(chunk);
    const lines = state.pending.split("\n");
    state.pending = lines.pop();
    for (const line of lines) this.line(line.trim(), now);
    if (state.pending.length > 4096) state.pending = "";
  }
  line(line, now) {
    if (!line.startsWith("TIMING ")) return;
    if (++this.markers > 512) {
      this.warn("TIMING marker limit reached (512)");
      return;
    }
    const match = /^TIMING (start|end) ([a-zA-Z0-9_.:/-]{1,80})(?: (\d+(?:\.\d+)?))?$/.exec(line);
    if (!match) {
      this.warn("Ignored malformed TIMING marker");
      return;
    }
    const [, event, name, timestamp] = match;
    if (RESERVED_SPANS.includes(name)) {
      this.warn(`Reserved TIMING span name: ${name}`);
      return;
    }
    const at = timestamp === undefined ? now : Number(timestamp);
    if (!Number.isFinite(at) || at < this.startedAt) {
      this.warn(`Invalid TIMING timestamp: ${name}`);
      return;
    }
    const stack = this.open.get(name) || [];
    if (event === "start") {
      stack.push(at);
      this.open.set(name, stack);
      return;
    }
    const start = stack.pop();
    if (start === undefined || at < start) {
      this.warn(`Unmatched TIMING end: ${name}`);
      return;
    }
    this.spans.push({ name, startedAt: start, endedAt: at, source: "custom" });
  }
  finish(endedAt = Date.now()) {
    for (const state of this.streams.values()) this.line((state.pending + state.decoder.end()).trim(), endedAt);
    this.streams.clear();
    for (const [name, starts] of this.open) if (starts.length) this.warn(`Unclosed TIMING span: ${name}`);
    this.open.clear();
    return this.spans.filter((span) => {
      if (span.endedAt <= endedAt) return true;
      this.warn(`TIMING span outside run: ${span.name}`);
      return false;
    });
  }
}

function unionMilliseconds(spans, start, end) {
  const intervals = spans
    .map((s) => [Math.max(start, s.startedAt), Math.min(end, s.endedAt)])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let cursor = start;
  for (const [a, b] of intervals) {
    if (b > cursor) covered += b - Math.max(a, cursor);
    cursor = Math.max(cursor, b);
  }
  return covered;
}

/** Exclusive phase costs: nested spans and automatic wrappers are not double-counted. */
export function summarizeTiming(spans, loopStart, loopEnd) {
  const seconds = (name) =>
    spans.filter((s) => s.source === "automatic" && s.name === name).reduce((sum, s) => sum + Math.max(0, s.endedAt - s.startedAt) / 1000, 0);
  const hasLoop = loopStart !== undefined && loopEnd !== undefined && loopEnd >= loopStart;
  const phases = new Map();
  const exclusive = new Map();
  for (const span of spans) {
    const children = spans.filter(
      (o) =>
        o !== span &&
        o.startedAt >= span.startedAt &&
        o.endedAt <= span.endedAt &&
        (o.startedAt > span.startedAt || o.endedAt < span.endedAt || (span.source === "automatic" && o.source === "custom")),
    );
    const intervals = exclusive.get(span.name) || [];
    let cursor = span.startedAt;
    for (const child of children.sort((a, b) => a.startedAt - b.startedAt)) {
      if (child.startedAt > cursor) intervals.push({ ...span, startedAt: cursor, endedAt: child.startedAt });
      cursor = Math.max(cursor, child.endedAt);
    }
    if (cursor < span.endedAt) intervals.push({ ...span, startedAt: cursor });
    exclusive.set(span.name, intervals);
  }
  for (const [name, intervals] of exclusive) phases.set(name, unionMilliseconds(intervals, -Infinity, Infinity) / 1000);
  if (hasLoop) phases.set("agent/other", Math.max(0, loopEnd - loopStart - unionMilliseconds(spans, loopStart, loopEnd)) / 1000);
  const longest = [...phases.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    ...(hasLoop ? { loopSeconds: (loopEnd - loopStart) / 1000 } : {}),
    runSeconds: seconds("run_experiment"),
    checksSeconds: seconds("checks"),
    spans,
    ...(longest ? { longest: { name: longest[0], seconds: longest[1] } } : {}),
  };
}

/** Read old logs without manufacturing timings for historical experiments. */
export function parseTiming(value) {
  if (!value || typeof value !== "object") return undefined;
  const item = value;
  if (!Number.isFinite(item.runSeconds) || item.runSeconds < 0 || !Number.isFinite(item.checksSeconds) || item.checksSeconds < 0 || !Array.isArray(item.spans)) return undefined;
  const spans = item.spans.filter(
    (s) => s && typeof s.name === "string" && Number.isFinite(s.startedAt) && Number.isFinite(s.endedAt) && s.endedAt >= s.startedAt && (s.source === "custom" || s.source === "automatic"),
  );
  return {
    ...item,
    spans,
    loopSeconds: Number.isFinite(item.loopSeconds) && item.loopSeconds >= 0 ? item.loopSeconds : undefined,
    longest:
      item.longest && typeof item.longest.name === "string" && Number.isFinite(item.longest.seconds) && item.longest.seconds >= 0 ? { ...item.longest } : undefined,
    warnings: Array.isArray(item.warnings) ? item.warnings.filter((w) => typeof w === "string").slice(0, 8) : undefined,
  };
}

export function timingSummary(t) {
  const loop = t.loopSeconds === undefined ? "" : `Loop ${formatDuration(t.loopSeconds)} · `;
  return (
    `${loop}run ${formatDuration(t.runSeconds)}${t.checksSeconds ? ` · checks ${formatDuration(t.checksSeconds)}` : ""}` +
    (t.longest ? ` · longest: ${t.longest.name} ${formatDuration(t.longest.seconds)}` : "")
  );
}
