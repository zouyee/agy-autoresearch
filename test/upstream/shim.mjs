// Maps pi-autoresearch's TypeScript module exports to this port, so upstream unit tests
// (copied unchanged apart from import paths) check the port against pi's own expectations.
import fs from "node:fs";
import { buildSummary } from "../../src/summary.mjs";
import { hookLogEntry } from "../../src/hooks.mjs";
import { hasConfigHeader } from "../../src/jsonl.mjs";
import { logPath, promptPath, ideasPath } from "../../src/paths.mjs";

export { TimingCollector, summarizeTiming, formatDuration, parseTiming, timingSummary } from "../../src/timing.mjs";
export { sessionFilePath, sessionFileCandidates, hookScriptPath, ensureParentDir, AUTO_DIR } from "../../src/paths.mjs";
export {
  firstComparableBaseline,
  firstSuccessfulRun,
  parseJsonlEntry,
  reconstructState as reconstructJsonlState,
  hasConfigHeader as hasAutoresearchConfigHeader,
  sessionName as extractAutoresearchSessionName,
  isConfigEntry as isAutoresearchConfigEntry,
  isRunEntry as isAutoresearchRunEntry,
} from "../../src/jsonl.mjs";
export { AUTORESUME_TURN_LIMIT, CONSECUTIVE_FAILURE_OVERRIDE_LIMIT, autoResumeStopReasonFor, countConsecutiveDiscardOrCrashResults } from "../../src/experiment.mjs";

export function appendHookLogEntryIfConfigured(jsonlPath, stage, result) {
  if (!result.fired || !fs.existsSync(jsonlPath)) return false;
  try {
    if (!hasConfigHeader(fs.readFileSync(jsonlPath, "utf8"))) return false;
    fs.appendFileSync(jsonlPath, JSON.stringify(hookLogEntry(stage, result)) + "\n");
    return true;
  } catch {
    return false;
  }
}

export const autoresearchSummaryPathsFor = (workDir) => ({ workDir, jsonlPath: logPath(workDir), mdPath: promptPath(workDir), ideasPath: ideasPath(workDir) });

export const buildAutoresearchCompactionSummary = (paths) =>
  buildSummary(paths.workDir, {
    header: [
      "# Autoresearch Compaction Summary",
      "",
      "The conversation history was discarded; the persisted autoresearch state below is the source of truth.",
      "Continue the experiment loop using only what is included here plus the live tools.",
    ].join("\n"),
  });
