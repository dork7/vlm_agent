import { createAgentLlm, type AgentLlm } from "../agents/llm.ts";
import type { ToolCallObservation } from "./scoring.ts";

/** One request to a model, including failures (capture sheet: model attempt). Unknown values stay null, never zero. */
export type Attempt = {
  caseId: string; turn: number; round: number; attempt: number;
  modelRequested: string; modelServed: string | null; provider: string | null;
  status: "ok" | "error"; error: string | null; requestId: string | null; elapsedMs: number;
  promptTokens: number | null; cachedInputTokens: number | null; completionTokens: number | null; otherTokens: number | null;
  reportedCharge: number | null; currency: string | null; reconciledCharge: number | null; reconciledCurrency: string | null;
  costKind: "actual" | "estimate" | "missing"; costSource: string; costDate: string | null;
};

export type EvalMode =
  | { kind: "dry-run"; reason: string; model: string }
  | { kind: "live"; apiKey: string; baseUrl: string; model: string; spendCap: number; currency: "USD" };

export const DRY_RUN_MODEL = "dry-run/scripted";

/**
 * Live calls need OPENROUTER_API_KEY, an explicit positive EVAL_SPEND_CAP (USD) and EVAL_MODEL. Anything less runs
 * the scripted model with the network blocked.
 */
export function resolveMode(env: NodeJS.ProcessEnv): EvalMode {
  const key = env.OPENROUTER_API_KEY?.trim();
  const capText = env.EVAL_SPEND_CAP?.trim();
  const model = env.EVAL_MODEL?.trim();
  const dry = (reason: string): EvalMode => ({ kind: "dry-run", reason, model: DRY_RUN_MODEL });
  if (!key) return dry("OPENROUTER_API_KEY is not set");
  if (!capText) return dry("EVAL_SPEND_CAP is not set");
  const cap = Number(capText);
  if (!Number.isFinite(cap) || cap <= 0) return dry(`EVAL_SPEND_CAP "${capText}" is not a positive number`);
  if (!model) return dry("EVAL_MODEL is not set");
  return { kind: "live", apiKey: key, baseUrl: (env.OPENROUTER_BASE_URL?.trim() || "https://openrouter.ai/api/v1").replace(/\/+$/, ""), model, spendCap: cap, currency: "USD" };
}

export class NetworkBlockedError extends Error {}
export class SpendCapError extends Error {}

/** Replaces global fetch for the duration of `run`; every call is refused and counted. */
export async function withNetworkBlocked<T>(run: () => Promise<T>): Promise<{ result: T; blockedCalls: string[] }> {
  const original = globalThis.fetch;
  const blockedCalls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    blockedCalls.push(url);
    throw new NetworkBlockedError(`Dry run: refused a network call to ${url}`);
  }) as typeof fetch;
  try {
    return { result: await run(), blockedCalls };
  } finally {
    globalThis.fetch = original;
  }
}

/** Where the harness is in the run, so each model call is attributed to a case, turn and tool round. */
export type CallContext = { caseId: string; turn: number; round: number };

export type Recorder = {
  context: CallContext;
  attempts: Attempt[];
  /** Tool calls the model made, keyed by `${caseId}:${turn}`. */
  toolCalls: Map<string, ToolCallObservation[]>;
  /** Listing ids the model saw in tool results, keyed by case. */
  seenListingIds: Map<string, Set<string>>;
  errors: Map<string, string[]>;
  /** Set when the spend cap stops the run; later cases are not attempted. */
  stopped: string | null;
};

export const createRecorder = (): Recorder => ({ context: { caseId: "", turn: 0, round: 0 }, attempts: [], toolCalls: new Map(), seenListingIds: new Map(), errors: new Map(), stopped: null });

const push = <V>(map: Map<string, V[]>, key: string, value: V) => map.set(key, [...(map.get(key) ?? []), value]);

/**
 * Wraps the engine's model seam: counts tool rounds, keeps tool calls and the Listing ids in tool results for scoring,
 * and (in a dry run) records one attempt per call with usage and charges missing.
 */
export function instrumentLlm(llm: AgentLlm, recorder: Recorder, options: { recordAttempts: boolean; model: string }): AgentLlm {
  return async (request) => {
    const { caseId, turn } = recorder.context;
    const round = recorder.context.round++;
    const seen = recorder.seenListingIds.get(caseId) ?? new Set<string>();
    recorder.seenListingIds.set(caseId, seen);
    for (const m of request.messages) {
      if (m.role !== "tool") continue;
      try {
        const result = JSON.parse(m.content) as { listings?: Array<{ id?: string }>; closest_alternatives?: Array<{ id?: string }> };
        for (const l of [...(result.listings ?? []), ...(result.closest_alternatives ?? [])]) if (l.id) seen.add(l.id);
      } catch { /* not JSON */ }
    }
    const started = performance.now();
    try {
      const reply = await llm(request);
      for (const call of reply.toolCalls) push(recorder.toolCalls, `${caseId}:${turn}`, { name: call.name, arguments: call.arguments });
      if (options.recordAttempts) recorder.attempts.push(dryAttempt(recorder.context, round, options.model, performance.now() - started, null));
      return reply;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      push(recorder.errors, caseId, message);
      if (options.recordAttempts) recorder.attempts.push(dryAttempt(recorder.context, round, options.model, performance.now() - started, message));
      throw error;
    }
  };
}

const dryAttempt = (context: CallContext, round: number, model: string, elapsedMs: number, error: string | null): Attempt => ({
  caseId: context.caseId, turn: context.turn, round, attempt: 1, modelRequested: model, modelServed: model, provider: "local",
  status: error ? "error" : "ok", error, requestId: null, elapsedMs,
  promptTokens: null, cachedInputTokens: null, completionTokens: null, otherTokens: null,
  reportedCharge: null, currency: null, reconciledCharge: null, reconciledCurrency: null,
  costKind: "missing", costSource: "dry run: no model call", costDate: null,
});

type Usage = { prompt_tokens?: number; completion_tokens?: number; cost?: number; prompt_tokens_details?: { cached_tokens?: number }; completion_tokens_details?: { reasoning_tokens?: number } };
const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * A fetch for the live run: only the approved chat-completions endpoint is reachable, OpenRouter usage accounting is
 * requested, and each attempt is recorded. Calls stop once reported spend plus the largest charge so far would reach the cap, or once a charge comes back
 * unknown (the cap could no longer be enforced).
 */
export function capturingFetch(base: typeof fetch, mode: Extract<EvalMode, { kind: "live" }>, recorder: Recorder): typeof fetch {
  const endpoint = `${mode.baseUrl}/chat/completions`;
  let attemptInRound = { key: "", n: 0 };
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== endpoint) throw new NetworkBlockedError(`Only ${endpoint} is allowed during the evaluation, not ${url}`);
    const spent = recorder.attempts.reduce((sum, a) => sum + (a.reportedCharge ?? 0), 0);
    // The cap is checked before the call, so the next call is reserved at the largest charge seen so far; the cap then holds
    // unless one call costs more than every earlier one (the first call is not reserved, as nothing is known yet).
    const reserve = recorder.attempts.reduce((max, a) => Math.max(max, a.reportedCharge ?? 0), 0);
    const stop = recorder.stopped
      ?? (recorder.attempts.some((a) => a.status === "ok" && a.costKind === "missing") ? "A charge came back unknown, so the spend cap cannot be enforced." : null)
      ?? (spent + reserve >= mode.spendCap ? `Reported spend ${spent} ${mode.currency} plus the largest charge so far (${reserve}) would reach the cap ${mode.spendCap}.` : null);
    if (stop) { recorder.stopped = stop; throw new SpendCapError(stop); }
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const { caseId, turn } = recorder.context;
    const round = recorder.context.round - 1;
    const key = `${caseId}:${turn}:${round}`;
    attemptInRound = attemptInRound.key === key ? { key, n: attemptInRound.n + 1 } : { key, n: 1 };
    const attempt: Attempt = {
      ...dryAttempt(recorder.context, round, String(body.model ?? mode.model), 0, null),
      attempt: attemptInRound.n, modelServed: null, provider: null, costSource: "OpenRouter usage.cost (response)",
    };
    const started = performance.now();
    try {
      const response = await base(url, { ...init, body: JSON.stringify({ ...body, usage: { include: true } }) });
      attempt.elapsedMs = performance.now() - started;
      const json = (await response.clone().json().catch(() => null)) as { id?: string; model?: string; provider?: string; usage?: Usage } | null;
      attempt.requestId = json?.id ?? response.headers.get("x-request-id");
      attempt.modelServed = json?.model ?? null;
      attempt.provider = json?.provider ?? null;
      attempt.promptTokens = count(json?.usage?.prompt_tokens);
      attempt.cachedInputTokens = count(json?.usage?.prompt_tokens_details?.cached_tokens);
      attempt.completionTokens = count(json?.usage?.completion_tokens);
      attempt.otherTokens = count(json?.usage?.completion_tokens_details?.reasoning_tokens);
      const cost = count(json?.usage?.cost);
      if (cost !== null) Object.assign(attempt, { reportedCharge: cost, currency: mode.currency, costKind: "actual", costDate: new Date().toISOString().slice(0, 10) });
      if (!response.ok) Object.assign(attempt, { status: "error", error: `HTTP ${response.status}` });
      recorder.attempts.push(attempt);
      return response;
    } catch (error) {
      recorder.attempts.push({ ...attempt, elapsedMs: performance.now() - started, status: "error", error: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }) as typeof fetch;
}

/**
 * The live model: the production `createAgentLlm` with one candidate and no fallback, its transport wrapped by
 * `capturingFetch`. Only called when `resolveMode` returned a live mode.
 */
export function liveLlm(mode: Extract<EvalMode, { kind: "live" }>, recorder: Recorder, base: typeof fetch = globalThis.fetch): { llm: AgentLlm; install: () => () => void } {
  const llm = createAgentLlm({ apiKey: mode.apiKey, baseUrl: mode.baseUrl, models: [mode.model] });
  return {
    llm,
    install: () => {
      const original = globalThis.fetch;
      globalThis.fetch = capturingFetch(base, mode, recorder);
      return () => { globalThis.fetch = original; };
    },
  };
}
