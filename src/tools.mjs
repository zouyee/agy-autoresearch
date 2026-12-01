// Tool registry. Schemas mirror pi-autoresearch's InitParams / RunParams; `autoresearch`
// replaces the /autoresearch slash command, which agy plugins cannot register.
import { initExperiment, preflight, ToolError } from "./experiment.mjs";
import { runExperimentTool } from "./worker.mjs";
import { control, ACTIONS } from "./control.mjs";

export { ToolError };

const cwd = { type: "string", description: "Absolute workspace root (the directory that holds .auto/)." };

export const TOOLS = [
  {
    name: "init_experiment",
    description:
      "Initialize the experiment session. Call once before the first run_experiment to set the name, primary metric, unit, and direction. Writes the config header to .auto/log.jsonl. If the log already has a config, do NOT call it again unless the optimization target changes (different benchmark, metric, or workload): a new call starts a new segment and resets the baseline.",
    inputSchema: {
      type: "object",
      properties: {
        cwd,
        name: { type: "string", description: 'Human-readable session name (e.g. "Optimizing liquid for fastest execution and parsing")' },
        metric_name: { type: "string", description: 'Primary metric name as emitted in METRIC lines (e.g. "total_µs", "bundle_kb", "val_bpb")' },
        metric_unit: { type: "string", description: 'Unit: "µs", "ms", "s", "kb", "mb", or "" for unitless. Default ""' },
        direction: { enum: ["lower", "higher"], description: 'Which is better for the primary metric. Default "lower"' },
      },
      required: ["name", "metric_name"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (a, ctx) => initExperiment(a, ctx.cwd),
  },
  {
    name: "run_experiment",
    description:
      'Run an experiment: execute .auto/measure.sh (default), then .auto/checks.sh when present, parse METRIC/TIMING lines, decide keep/discard/crash/checks_failed, auto-commit (keep) or revert (otherwise) code, and commit .auto/ learnings. Output is the last 10 lines / 4KB. If the benchmark exits 0 without "METRIC <primary>=<number>", reports the format error without logging or touching git. Long runs continue in the background: if the result says "still running", call run_experiment again with wait:true to keep waiting for the same run.',
    inputSchema: {
      type: "object",
      properties: {
        cwd,
        description: { type: "string", description: "What this experiment tries (commit message on keep, log description)." },
        hypothesis: { type: "string", description: "Why you expect this change to improve the primary metric (recorded before seeing results)." },
        command: { type: "string", description: "Shell command. Optional; defaults to ./.auto/measure.sh, which is mandatory when it exists." },
        timeout_seconds: { type: "number", description: "Kill benchmark after this many seconds (default 600)." },
        checks_timeout_seconds: { type: "number", description: "Kill .auto/checks.sh after this many seconds (default 300)." },
        keep_on_tie: { type: "boolean", description: "Keep even if the primary metric ties the current best (pure simplifications)." },
        revisits_run: { type: "integer", minimum: 1, description: "Earlier discarded run number retried after its assumptions changed." },
        prev_learning: { type: "string", description: "Takeaway from the previous run's output (attached to the previous run's ASI)." },
        asi: { type: "object", additionalProperties: true, description: "Extra structured notes (key/value) persisted in .auto/log.jsonl." },
        wait: { type: "boolean", description: 'Only wait for the run already in progress (after a "still running" result); never starts a new run.' },
      },
      required: ["description"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: (a, ctx) => runExperimentTool(a, ctx.cwd, { preflight }),
  },
  {
    name: "autoresearch",
    description:
      "Control the autoresearch loop (the /autoresearch command). Call it when the user asks to start/resume/pause/stop/finalize autoresearch, see progress or open the dashboard. Actions: " +
      ACTIONS.map(([n]) => n).join(", ") +
      ".",
    inputSchema: {
      type: "object",
      properties: {
        cwd,
        action: { enum: ACTIONS.map(([n]) => n) },
        context: { type: "string", description: 'For "start": the user\'s goal or extra context.' },
      },
      required: ["action"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (a, ctx) => control(a, ctx.cwd),
  },
];

const BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));
const TOOL_SUMMARY = { type: "string", description: "Short plain summary of this call (shown to the user / safety review)." };

export function listTools() {
  return TOOLS.map(({ name, description, inputSchema, annotations }) => ({
    name,
    description,
    inputSchema: { ...inputSchema, properties: { toolSummary: TOOL_SUMMARY, ...inputSchema.properties } },
    annotations,
  }));
}

/** agy `call_mcp_tool` sometimes serialises nested objects; re-parse `asi` if it arrives as JSON text. */
function repairArgs(args) {
  if (typeof args.asi === "string" && args.asi.trim().startsWith("{")) {
    try {
      args.asi = JSON.parse(args.asi);
    } catch {
      throw new ToolError("asi arrived as a string that is not valid JSON; resend it as a native object");
    }
  }
  for (const k of ["timeout_seconds", "checks_timeout_seconds", "revisits_run"]) {
    if (typeof args[k] === "string" && args[k].trim() !== "" && Number.isFinite(Number(args[k]))) args[k] = Number(args[k]);
  }
  for (const k of ["keep_on_tie", "wait"]) if (typeof args[k] === "string") args[k] = args[k] === "true";
  return args;
}

export async function callTool(name, args, ctx) {
  const t = BY_NAME.get(name);
  if (!t) throw new ToolError(`unknown tool ${name}`);
  args = repairArgs({ ...(args ?? {}) });
  delete args.toolSummary;
  delete args.cwd;
  return t.run(args, ctx);
}
