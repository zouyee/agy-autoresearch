// Number and output formatting shared by tool results, status and the session summary.
// Ports of the helpers in pi-autoresearch index.ts / compaction.ts.

function commas(digits) {
  const parts = [];
  for (let i = digits.length; i > 0; i -= 3) parts.unshift(digits.slice(Math.max(0, i - 3), i));
  return parts.join(",");
}

function fmtNum(n, decimals = 0) {
  if (!Number.isFinite(n)) return "—";
  const fixed = Math.abs(n).toFixed(decimals);
  const neg = n < 0 && Number(fixed) !== 0 ? "-" : "";
  const [intPart, fracPart] = fixed.split(".");
  return neg + commas(intPart) + (fracPart !== undefined ? `.${fracPart}` : "");
}

/** 15586 → "15,586ms", 1.234 → "1.23s". */
export function formatNum(value, unit = "") {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value === Math.round(value)) return fmtNum(value) + unit;
  return fmtNum(value, 2) + unit;
}

/** Plain metric (no thousands separators) used in compact run lines. */
export function formatMetric(value) {
  if (!Number.isFinite(value)) return "—";
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(2);
}

export function formatDelta(value, baseline) {
  if (baseline === null || baseline === undefined || baseline === 0 || value === baseline) return "";
  const pct = ((value - baseline) / Math.abs(baseline)) * 100;
  return ` (${pct > 0 ? "+" : ""}${pct.toFixed(1)}%)`;
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** Keep the last `maxLines` lines within `maxBytes` (whole lines, UTF-8 safe). */
export function truncateTail(text, { maxLines, maxBytes }) {
  const lines = text.replace(/\n+$/, "").split("\n");
  const totalLines = lines.length;
  const out = [];
  let bytes = 0;
  let truncatedBy = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (out.length >= maxLines) {
      truncatedBy = "lines";
      break;
    }
    const b = Buffer.byteLength(lines[i], "utf8") + 1;
    if (bytes + b > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    out.unshift(lines[i]);
    bytes += b;
  }
  return { content: out.join("\n"), truncated: truncatedBy !== null, truncatedBy, outputLines: out.length, totalLines };
}

export const isBetter = (current, best, direction) => (direction === "lower" ? current < best : current > best);
