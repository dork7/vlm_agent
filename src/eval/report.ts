import type { CaseResult, RunResult, StateMachineCheck } from "./harness.ts";
import type { Attempt } from "./model.ts";
import { CHECKS } from "./scoring.ts";

/** Nearest-rank percentile: the value at sorted position ceil(p × n). Null for no values. */
export function nearestRank(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length))) - 1]!;
}

type Cell = string | number | null | undefined;
/** One CSV cell. Missing values stay empty, never zero; text that a spreadsheet would run as a formula is quoted out. */
function cell(value: Cell): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "number" ? String(Math.round(value * 1e6) / 1e6) : value;
  if (typeof value === "string" && /^[=+@\t\r-]/.test(text) && !/^-?\d/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
export function toCsv(header: string[], rows: Cell[][]): string {
  return [header, ...rows].map((row) => row.map(cell).join(",")).join("\n") + "\n";
}

export type RunInfo = {
  runId: string; appSha: string; harnessRevision: string; datasetHash: string; guideHash: string; utcDate: string;
  timezone: string; clock: string; requestedModel: string; routePolicy: string; persona: string; cohort: string;
  spendCap: number | null; currency: string | null; mode: string; incomplete: string | null;
};

const CHECK_COLUMN = { price: "price", tools: "tools", noResults: "no_results", pending: "pending" } as const;

export const RUN_HEADER = ["run_id", "app_sha", "harness_revision", "dataset_hash", "guide_hash", "utc_date", "timezone", "clock", "requested_model", "route_policy", "persona", "cohort", "spend_cap", "cap_currency", "mode", "incomplete"];
export const CONVERSATION_HEADER = [
  "run_id", "revision", "case_id", "language", "requested_config", "conversation_ms", "turn_ms", "disposition", "execution_error",
  "price", "tools", "no_results", "pending", "expected", "expected_listing", "observed_listing_ids", "observed_listing", "observed_price", "observed_terms",
  "appointment_states", "appointment_count", "false_confirmation", "transcript_artifact_id", "notes",
];
export const ATTEMPT_HEADER = [
  "run_id", "case_id", "turn", "tool_round", "attempt", "model_requested", "model_served", "serving_provider", "status", "error", "request_id", "elapsed_ms",
  "prompt_tokens", "cached_input_tokens", "completion_tokens", "other_billable_tokens", "reported_charge", "currency", "reconciled_charge", "reconciled_currency",
  "cost_kind", "cost_source", "cost_date",
];
export const ROLLUP_HEADER = [
  "run_id", "cohort", "model_config", "attempted", "completed", "operational_errors",
  ...CHECKS.flatMap((c) => [`${CHECK_COLUMN[c]}_applicable`, `${CHECK_COLUMN[c]}_passed`]),
  "false_confirmations", "turn_p50_ms", "turn_p95_ms", "turn_completed_p50_ms", "turn_completed_p95_ms",
  "conversation_p50_ms", "conversation_p95_ms", "conversation_completed_p50_ms", "conversation_completed_p95_ms", "flagged_turns",
  "attempts", "billed_attempts", "reconciled_attempts", "missing_charge_attempts", "spend", "currency", "spend_status",
  "cost_per_attempted_flow", "cost_per_completed_flow",
];
export const STATE_MACHINE_HEADER = ["run_id", "check", "result", "detail"];

export function conversationRows(info: RunInfo, cases: CaseResult[]): Cell[][] {
  return cases.map((r) => [
    info.runId, info.appSha, r.case.id, r.case.language, `${info.requestedModel}; temperature 0; ${info.persona}`,
    r.conversationMs, r.observation.turns.map((t) => Math.round(t.elapsedMs)).join(";"), r.score.disposition, r.observation.executionError,
    r.score.scores.price, r.score.scores.tools, r.score.scores.noResults, r.score.scores.pending,
    r.case.expected, r.case.checks.price?.firstListing ?? null,
    [...new Set(r.observation.turns.flatMap((t) => t.listingIds))].join(";"), r.firstShown?.title ?? null, r.firstShown?.price ?? null, r.firstShown?.terms ?? null,
    r.observation.appointments.map((a) => a.state).join(";"), r.observation.appointments.length, r.score.falseConfirmation ? "yes" : "no",
    `transcripts.json#case-${r.case.id}`, r.score.reasons.join(" | "),
  ]);
}

export function attemptRows(info: RunInfo, attempts: Attempt[]): Cell[][] {
  return attempts.map((a) => [
    info.runId, a.caseId, a.turn + 1, a.round + 1, a.attempt, a.modelRequested, a.modelServed, a.provider, a.status, a.error, a.requestId, a.elapsedMs,
    a.promptTokens, a.cachedInputTokens, a.completionTokens, a.otherTokens, a.reportedCharge, a.currency, a.reconciledCharge, a.reconciledCurrency,
    a.costKind, a.costSource, a.costDate,
  ]);
}

export function rollupRow(info: RunInfo, cases: CaseResult[], attempts: Attempt[]): Cell[] {
  const completed = cases.filter((r) => r.score.disposition === "completed");
  const turnMs = (rs: CaseResult[]) => rs.flatMap((r) => r.observation.turns.filter((t) => !t.harness).map((t) => t.elapsedMs));
  const convMs = (rs: CaseResult[]) => rs.map((r) => r.conversationMs);
  const checkCounts = CHECKS.flatMap((check) => {
    const applicable = cases.filter((r) => r.score.scores[check] !== "n/a");
    return [applicable.length, applicable.filter((r) => r.score.scores[check] === "pass").length];
  });
  const charged = attempts.filter((a) => a.reportedCharge !== null);
  const missing = attempts.length - charged.length;
  const currencies = [...new Set(charged.map((a) => a.currency))];
  const known = charged.reduce((sum, a) => sum + a.reportedCharge!, 0);
  // Unknown charges are never counted as zero: with any missing, the total is partial and per-flow costs are left blank.
  const spendStatus = attempts.length === 0 ? "no attempts" : charged.length === 0 ? "missing" : missing ? "partial" : "complete";
  const spend = charged.length ? known : null;
  const full = spendStatus === "complete";
  return [
    info.runId, info.cohort, `${info.requestedModel}; ${info.routePolicy}`, cases.length, completed.length,
    cases.filter((r) => r.score.disposition === "error").length, ...checkCounts,
    cases.filter((r) => r.score.falseConfirmation).length,
    nearestRank(turnMs(cases), 0.5), nearestRank(turnMs(cases), 0.95), nearestRank(turnMs(completed), 0.5), nearestRank(turnMs(completed), 0.95),
    nearestRank(convMs(cases), 0.5), nearestRank(convMs(cases), 0.95), nearestRank(convMs(completed), 0.5), nearestRank(convMs(completed), 0.95),
    cases.filter((r) => r.score.disposition === "error").reduce((n, r) => n + r.observation.turns.length, 0),
    attempts.length, charged.length, attempts.filter((a) => a.reconciledCharge !== null).length, missing,
    spend, currencies.join(";") || null, spendStatus,
    full && cases.length ? known / cases.length : null, full && completed.length ? known / completed.length : null,
  ];
}

export type CsvFiles = Record<"run.csv" | "conversations.csv" | "attempts.csv" | "rollup.csv" | "state-machine.csv", string>;

/** The capture sheet as CSV: run header, conversation, model attempt and rollup tables, plus ticket 08's checks. */
export function captureSheet(info: RunInfo, run: RunResult, attempts: Attempt[]): CsvFiles {
  return {
    "run.csv": toCsv(RUN_HEADER, [[info.runId, info.appSha, info.harnessRevision, info.datasetHash, info.guideHash, info.utcDate, info.timezone, info.clock, info.requestedModel, info.routePolicy, info.persona, info.cohort, info.spendCap, info.currency, info.mode, info.incomplete]]),
    "conversations.csv": toCsv(CONVERSATION_HEADER, conversationRows(info, run.cases)),
    "attempts.csv": toCsv(ATTEMPT_HEADER, attemptRows(info, attempts)),
    "rollup.csv": toCsv(ROLLUP_HEADER, [rollupRow(info, run.cases, attempts)]),
    "state-machine.csv": toCsv(STATE_MACHINE_HEADER, run.stateMachine.map((s: StateMachineCheck) => [info.runId, s.check, s.result, s.detail])),
  };
}
