import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Database } from "../db.ts";
import { FIXED_CASES, type EvalCase } from "./cases.ts";
import { datasetHashes, EVAL_NOW, EVAL_TIMEZONE, runEvaluation, type RunResult } from "./harness.ts";
import { createRecorder, liveLlm, resolveMode, withNetworkBlocked, type EvalMode } from "./model.ts";
import { captureSheet, type CsvFiles, type RunInfo } from "./report.ts";
import { createScriptedLlm } from "./scripted-llm.ts";

export type EvaluateOptions = {
  database: Database;
  datasetDir: string;
  env: NodeJS.ProcessEnv;
  cases?: EvalCase[];
  appSha?: string;
  runId?: string;
  /** Where the CSVs and the synthetic transcripts go; nothing is written when omitted. */
  outDir?: string;
};
export type Evaluation = { mode: EvalMode; info: RunInfo; run: RunResult; files: CsvFiles; blockedCalls: string[] };

export const HARNESS_REVISION = "eval-harness-v1";

/**
 * Runs the evaluation. Without OPENROUTER_API_KEY, EVAL_SPEND_CAP and EVAL_MODEL this is a dry run: the scripted model
 * answers and global fetch refuses every call.
 */
export async function evaluate(options: EvaluateOptions): Promise<Evaluation> {
  const mode = resolveMode(options.env);
  const recorder = createRecorder();
  const cases = options.cases ?? FIXED_CASES;
  const hashes = await datasetHashes(options.datasetDir);
  const runId = options.runId ?? `${mode.kind}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  const info: RunInfo = {
    runId, appSha: options.appSha ?? "unknown", harnessRevision: HARNESS_REVISION, datasetHash: hashes.dataset, guideHash: hashes.guide,
    utcDate: new Date().toISOString().slice(0, 10), timezone: EVAL_TIMEZONE, clock: `frozen ${EVAL_NOW.toISOString()}`,
    requestedModel: mode.model, routePolicy: mode.kind === "live" ? "single model, no fallback" : "dry run, no network",
    persona: "sample persona", cohort: "en fixed cases", spendCap: mode.kind === "live" ? mode.spendCap : null,
    currency: mode.kind === "live" ? mode.currency : null, mode: mode.kind === "live" ? "live" : `dry-run (${mode.reason})`, incomplete: null,
  };
  const common = { database: options.database, datasetDir: options.datasetDir, recorder, cases };
  let run: RunResult;
  let blockedCalls: string[] = [];
  if (mode.kind === "live") {
    const live = liveLlm(mode, recorder);
    const restore = live.install();
    try { run = await runEvaluation({ ...common, llm: live.llm, model: mode.model, recordAttempts: false }); } finally { restore(); }
  } else {
    const blocked = await withNetworkBlocked(() => runEvaluation({ ...common, llm: createScriptedLlm(), model: "", recordAttempts: true }));
    run = blocked.result;
    blockedCalls = blocked.blockedCalls;
  }
  info.incomplete = run.incomplete;
  const files = captureSheet(info, run, recorder.attempts);
  if (options.outDir) {
    const dir = join(options.outDir, runId);
    await mkdir(dir, { recursive: true });
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
    const transcripts = Object.fromEntries(run.cases.map((r) => [`case-${r.case.id}`, r.transcript]));
    await writeFile(join(dir, "transcripts.json"), JSON.stringify(transcripts, null, 2));
  }
  return { mode, info, run, files, blockedCalls };
}
