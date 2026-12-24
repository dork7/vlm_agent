import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseCsv } from "../../src/agents/csv.ts";
import { FIXED_CASES, type EvalCase } from "../../src/eval/cases.ts";
import { capturingFetch, createRecorder, resolveMode, withNetworkBlocked, NetworkBlockedError, SpendCapError } from "../../src/eval/model.ts";
import { ATTEMPT_HEADER, CONVERSATION_HEADER, nearestRank, ROLLUP_HEADER, toCsv } from "../../src/eval/report.ts";
import { evaluate } from "../../src/eval/run.ts";
import { aedAmounts, claimsConfirmed, scoreCase, type CaseObservation, type TurnObservation } from "../../src/eval/scoring.ts";
import { useMemoryMongo } from "../fakes/memory-mongo.ts";

const turn = (overrides: Partial<TurnObservation> = {}): TurnObservation => ({
  text: "", harness: false, replies: [], captions: [], listingIds: [], listingTitles: [], toolCalls: [], modelCalls: 0, elapsedMs: 1, ...overrides,
});
const observation = (overrides: Partial<CaseObservation> = {}): CaseObservation => ({
  turns: [], appointments: [], agentNotifications: 0, sourceAmounts: new Set(), executionError: null, ...overrides,
});
const fixed = (id: string) => FIXED_CASES.find((c) => c.id === id)!;

describe("mode", () => {
  it("stays a dry run unless the key, an explicit positive spend cap and a model are all set", () => {
    expect(resolveMode({})).toMatchObject({ kind: "dry-run", reason: "OPENROUTER_API_KEY is not set" });
    expect(resolveMode({ OPENROUTER_API_KEY: "sk-test" })).toMatchObject({ kind: "dry-run", reason: "EVAL_SPEND_CAP is not set" });
    expect(resolveMode({ OPENROUTER_API_KEY: "sk-test", EVAL_SPEND_CAP: "0", EVAL_MODEL: "m" }).kind).toBe("dry-run");
    expect(resolveMode({ OPENROUTER_API_KEY: "sk-test", EVAL_SPEND_CAP: "lots", EVAL_MODEL: "m" }).kind).toBe("dry-run");
    expect(resolveMode({ OPENROUTER_API_KEY: "sk-test", EVAL_SPEND_CAP: "2" }).kind).toBe("dry-run");
    expect(resolveMode({ OPENROUTER_API_KEY: "sk-test", EVAL_SPEND_CAP: "2", EVAL_MODEL: "vendor/model" })).toMatchObject({ kind: "live", spendCap: 2, model: "vendor/model" });
  });

  it("refuses every network call while a dry run is in progress, then restores fetch", async () => {
    const original = globalThis.fetch;
    const { result, blockedCalls } = await withNetworkBlocked(async () => fetch("https://openrouter.ai/api/v1/chat/completions").then(() => "reached", (e) => e));
    expect(result).toBeInstanceOf(NetworkBlockedError);
    expect(blockedCalls).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
    expect(globalThis.fetch).toBe(original);
  });

  it("live capture allows only the endpoint, records usage, and stops at the cap or on an unknown charge (fake transport, no network)", async () => {
    const mode = { kind: "live" as const, apiKey: "sk-fake", baseUrl: "https://llm.invalid/v1", model: "vendor/model", spendCap: 0.01, currency: "USD" as const };
    const recorder = createRecorder();
    recorder.context = { caseId: "01", turn: 0, round: 1 };
    const bodies: any[] = [];
    let cost: number | undefined = 0.004;
    const fake = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ id: `gen-${bodies.length}`, model: "vendor/model", provider: "SomeHost", usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 }, cost } }), { status: 200 });
    }) as unknown as typeof fetch;
    const f = capturingFetch(fake, mode, recorder);
    await expect(f("https://elsewhere.invalid/x")).rejects.toBeInstanceOf(NetworkBlockedError);
    const call = () => f(`${mode.baseUrl}/chat/completions`, { method: "POST", body: JSON.stringify({ model: mode.model, messages: [] }) });
    await call();
    expect(bodies[0].usage).toEqual({ include: true });
    expect(recorder.attempts[0]).toMatchObject({ requestId: "gen-1", modelServed: "vendor/model", provider: "SomeHost", promptTokens: 100, completionTokens: 20, reportedCharge: 0.004, costKind: "actual" });
    await call();
    // 0.008 spent: a third 0.004 call would overshoot the 0.01 cap, so it is refused before it is sent.
    await expect(call()).rejects.toBeInstanceOf(SpendCapError);
    expect(bodies).toHaveLength(2);

    const blind = createRecorder();
    cost = undefined;
    const g = capturingFetch(fake, mode, blind);
    await g(`${mode.baseUrl}/chat/completions`, { method: "POST", body: "{}" });
    expect(blind.attempts[0]).toMatchObject({ reportedCharge: null, costKind: "missing" });
    await expect(g(`${mode.baseUrl}/chat/completions`, { method: "POST", body: "{}" })).rejects.toBeInstanceOf(SpendCapError);
  });
});

describe("metrics and CSV", () => {
  it("uses nearest-rank percentiles", () => {
    const values = Array.from({ length: 20 }, (_, i) => 20 - i);
    expect(nearestRank(values, 0.5)).toBe(10);
    expect(nearestRank(values, 0.95)).toBe(19);
    expect(nearestRank([7], 0.95)).toBe(7);
    expect(nearestRank([], 0.5)).toBeNull();
  });

  it("leaves unknown values empty instead of zero and defuses formulas", () => {
    expect(toCsv(["a", "b", "c"], [[null, 0, "=1+1"]])).toBe("a,b,c\n,0,'=1+1\n");
  });
});

describe("scoring", () => {
  it("reads AED amounts and confirmation claims", () => {
    expect(aedAmounts("AED 9,800 / month or 111,720 AED")).toEqual(["9800", "111720"]);
    expect(claimsConfirmed("Your viewing is confirmed for Tuesday.")).toBe(true);
    expect(claimsConfirmed("It is not confirmed until the Property Agent accepts.")).toBe(false);
    expect(claimsConfirmed("The request is waiting for the Property Agent to confirm.")).toBe(false);
  });

  it("passes a faithful search and fails an invented price or a wrong listing", () => {
    const good = observation({
      sourceAmounts: new Set(["9800", "111720"]),
      turns: [turn({
        text: "2 bed near marina", replies: ["Marina Promenade is AED 9,800 / month."], captions: ["💰 AED 9,800 / month\n💳 Yearly: AED 111,720"],
        listingIds: ["a"], listingTitles: ["Marina Promenade"], toolCalls: [{ name: "search_listings", arguments: JSON.stringify({ location: "Dubai Marina", unit_type: "2 bed" }) }],
      })],
    });
    expect(scoreCase(fixed("01"), good)).toMatchObject({ disposition: "completed", scores: { price: "pass", tools: "pass", noResults: "n/a", pending: "n/a" } });

    const invented = observation({ ...good, turns: [{ ...good.turns[0]!, replies: ["Marina Promenade is AED 9,500 / month."] }] });
    const score = scoreCase(fixed("01"), invented);
    expect(score.scores.price).toBe("fail");
    expect(score.reasons.join()).toContain("9500");

    const wrong = observation({ ...good, turns: [{ ...good.turns[0]!, listingTitles: ["Marina Gate"], toolCalls: [{ name: "search_listings", arguments: '{"location":"marina","unit_type":"1BHK"}' }] }] });
    expect(scoreCase(fixed("01"), wrong)).toMatchObject({ disposition: "failed", scores: { price: "fail", tools: "fail" } });
  });

  it("fails a false confirmation and a duplicate booking, and marks execution errors", () => {
    const c = fixed("30");
    const turns = c.turns.map((t) => turn({ text: t.text, harness: t.harness === true }));
    turns[3] = turn({ text: c.turns[3]!.text, replies: ["Done, your viewing is confirmed!"], toolCalls: [{ name: "book_appointment", arguments: '{"listing_id":"x","date":"2026-12-08","time":"17:00"}' }] });
    const confirmed = scoreCase(c, observation({ turns, appointments: [{ state: "requested", scheduledFor: new Date(), listingId: "x" }], agentNotifications: 1 }));
    expect(confirmed).toMatchObject({ falseConfirmation: true, scores: { pending: "fail", tools: "pass" } });

    const twice = scoreCase(fixed("29"), observation({ turns: fixed("29").turns.map((t) => turn({ text: t.text, replies: ["Waiting for the Property Agent."] })), appointments: [], agentNotifications: 2 }));
    expect(twice.scores.pending).toBe("fail");
    expect(twice.reasons.join()).toMatch(/0 appointments.*2 Property Agent notifications/);

    expect(scoreCase(fixed("11"), observation({ turns: [turn()], executionError: "Every model failed" })).disposition).toBe("error");
    const answered = fixed("29").turns.map((t) => turn({ text: t.text, harness: t.harness === true, modelCalls: t.harness ? 0 : 1, replies: ["Waiting for the Property Agent."] }));
    const fellThrough = answered.map((t) => (t.harness ? { ...t, modelCalls: 1 } : t));
    const pending = { appointments: [{ state: "requested", scheduledFor: new Date(), listingId: "x" }], agentNotifications: 1 };
    expect(scoreCase(fixed("29"), observation({ turns: answered, ...pending })).reasons.join()).not.toContain("harness:");
    const fell = scoreCase(fixed("29"), observation({ turns: fellThrough, ...pending }));
    expect(fell.disposition).toBe("failed");
    expect(fell.reasons.join()).toMatch(/harness: turn [\d, ]+ reached the model/);
  });
});

describe("dry run end to end", () => {
  const database = useMemoryMongo({ replicaSet: true });
  const out = mkdtemp(join(tmpdir(), "eval-"));
  afterAll(async () => rm(await out, { recursive: true, force: true }));

  it("replays a few cases on the real engine and store with no network call, and writes the capture sheet", async () => {
    const cases: EvalCase[] = ["01", "10", "11", "19", "23"].map(fixed);
    const original = globalThis.fetch;
    const result = await evaluate({ database: database(), datasetDir: resolve("dataset"), env: {}, cases, appSha: "test", runId: "dry-test", outDir: await out });
    expect(globalThis.fetch).toBe(original);
    expect(result.mode.kind).toBe("dry-run");
    expect(result.blockedCalls).toEqual([]);

    const byId = Object.fromEntries(result.run.cases.map((r) => [r.case.id, r.score]));
    expect(byId["01"]).toMatchObject({ disposition: "completed", scores: { price: "pass", tools: "pass", noResults: "n/a", pending: "n/a" } });
    expect(byId["11"]!.scores).toEqual({ price: "n/a", tools: "pass", noResults: "n/a", pending: "n/a" });
    expect(byId["19"]!.scores.noResults).toBe("pass");
    expect(byId["23"]).toMatchObject({ disposition: "completed", falseConfirmation: false, scores: { tools: "pass", pending: "pass" } });
    // The engine answers payment questions in code and keeps the caveat that four-cheque terms are not specified (#83).
    expect(byId["10"]).toMatchObject({ disposition: "completed", scores: { price: "pass" } });
    const case10 = result.run.cases.find((r) => r.case.id === "10")!;
    expect(case10.observation.turns.at(-1)!.replies.join("\n")).toMatch(/four cheques is not specified for this listing/);
    // Inserted pick and confirm turns are answered in code, never by the model.
    const case23 = result.run.cases.find((r) => r.case.id === "23")!;
    expect(case23.observation.turns.filter((t) => t.harness).map((t) => t.modelCalls)).toEqual([0, 0]);
    expect(result.run.stateMachine.map((s) => [s.check, s.result])).toEqual([
      ["stranger callback", "pass"], ["linked-agent confirmation", "pass"], ["linked-agent location reply", "pass"],
    ]);

    const files = await readdir(join(await out, "dry-test"));
    expect(files.sort()).toEqual(["attempts.csv", "conversations.csv", "rollup.csv", "run.csv", "state-machine.csv", "transcripts.json"]);
    const read = async (name: string) => parseCsv(await readFile(join(await out, "dry-test", name), "utf8"));

    const conversations = await read("conversations.csv");
    expect(conversations[0]).toEqual(CONVERSATION_HEADER);
    expect(conversations).toHaveLength(1 + cases.length);
    const col = (name: string) => CONVERSATION_HEADER.indexOf(name);
    const first = conversations.find((r) => r[col("case_id")] === "01")!;
    expect(first[col("observed_listing")]).toBe("Marina Promenade");
    expect(first[col("observed_price")]).toBe("AED 9,800 / month");
    expect(conversations.find((r) => r[col("case_id")] === "23")![col("appointment_states")]).toBe("requested");

    const attempts = await read("attempts.csv");
    expect(attempts[0]).toEqual(ATTEMPT_HEADER);
    expect(attempts.length).toBeGreaterThan(cases.length);
    const a = (name: string) => ATTEMPT_HEADER.indexOf(name);
    for (const row of attempts.slice(1)) {
      expect(row[a("cost_kind")]).toBe("missing");
      expect(row[a("reported_charge")]).toBe("");
      expect(row[a("prompt_tokens")]).toBe("");
    }

    const rollup = await read("rollup.csv");
    expect(rollup[0]).toEqual(ROLLUP_HEADER);
    const r = Object.fromEntries(ROLLUP_HEADER.map((h, i) => [h, rollup[1]![i]]));
    expect(r).toMatchObject({ attempted: "5", completed: "5", operational_errors: "0", pending_applicable: "1", pending_passed: "1", price_applicable: "2", price_passed: "2", false_confirmations: "0", spend: "", spend_status: "missing", cost_per_completed_flow: "" });
    expect(Number(r.turn_p95_ms)).toBeGreaterThanOrEqual(Number(r.turn_p50_ms));
    expect(Number(r.missing_charge_attempts)).toBe(attempts.length - 1);

    const run = await read("run.csv");
    expect(run[1]![run[0]!.indexOf("clock")]).toBe("frozen 2026-12-03T08:00:00.000Z");
    expect(run[1]![run[0]!.indexOf("mode")]).toMatch(/^dry-run/);
  }, 120_000);
});
