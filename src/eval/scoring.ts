import { normalizeUnitType } from "../agents/unit-type.ts";
import type { EvalCase, ToolExpectation } from "./cases.ts";

export type Score = "pass" | "fail" | "n/a";
export const CHECKS = ["price", "tools", "noResults", "pending"] as const;
export type Check = (typeof CHECKS)[number];

export type ToolCallObservation = { name: string; arguments: string };
export type TurnObservation = {
  text: string;
  harness: boolean;
  /** Text messages sent to the Customer during the turn. */
  replies: string[];
  /** Card captions sent to the Customer during the turn. */
  captions: string[];
  /** Listings shown with the turn's reply, in order. */
  listingIds: string[];
  listingTitles: string[];
  toolCalls: ToolCallObservation[];
  /** Model calls made while answering the turn. Inserted harness turns (pick and confirm) must be answered in code. */
  modelCalls: number;
  elapsedMs: number;
};
export type CaseObservation = {
  turns: TurnObservation[];
  appointments: Array<{ state: string; scheduledFor: Date; listingId: string }>;
  /** Viewing requests sent to the Property Agent. */
  agentNotifications: number;
  /** Normalised AED amounts in the source rows the model was shown (search results and history). */
  sourceAmounts: Set<string>;
  executionError: string | null;
};
export type CaseScore = { scores: Record<Check, Score>; reasons: string[]; falseConfirmation: boolean; disposition: "completed" | "failed" | "error" };

const NO_MATCH = /couldn't verify a current match|no (?:exact |current )?match|couldn't find|could not find|no listings|nothing (?:current )?matches|not (?:currently )?available/i;
const PENDING = /waiting for the Property Agent|pending|until the Property Agent|request (?:was |has been )?sent|sent (?:your|the) request/i;

/** Every AED amount in the text, without separators ("AED 9,800" and "9800 AED" both give "9800"). */
export function aedAmounts(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/AED\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*AED/gi)) found.push((m[1] ?? m[2]!).replace(/,/g, "").replace(/\.0+$/, ""));
  return found.filter((a) => a !== "");
}

/** A claim that a viewing is confirmed, ignoring "not confirmed", "until ... confirmed" and the like. */
export function claimsConfirmed(text: string): boolean {
  return text.split(/(?<=[.!?\n])\s*/).some((sentence) => /\bconfirmed\b/i.test(sentence)
    && !/\b(?:not|n't|un|until|once|when|after|before|awaiting|waiting|pending|needs? to be|will be|to be)\b[^.]*\bconfirmed\b/i.test(sentence));
}

const matches = (text: string, pattern: string | RegExp) => (typeof pattern === "string" ? text.includes(pattern) : pattern.test(text));
const parseArgs = (call: ToolCallObservation): Record<string, unknown> => { try { return JSON.parse(call.arguments || "{}") as Record<string, unknown>; } catch { return {}; } };

function toolMatches(expectation: ToolExpectation, turns: TurnObservation[]): string | null {
  const turn = turns[expectation.turn];
  if (!turn) return `turn ${expectation.turn + 1} did not run`;
  if ("none" in expectation) {
    const made = turn.toolCalls.filter((c) => (expectation.none as string[]).includes(c.name));
    return made.length ? `turn ${expectation.turn + 1} called ${made.map((c) => c.name).join(", ")}` : null;
  }
  const calls = turn.toolCalls.filter((c) => c.name === expectation.call);
  if (!calls.length) return `turn ${expectation.turn + 1} did not call ${expectation.call}`;
  const ok = calls.some((call) => {
    const args = parseArgs(call);
    if (expectation.call === "book_appointment") return args.date === expectation.date && args.time === expectation.time;
    if (expectation.location && !String(args.location ?? "").toLowerCase().includes(expectation.location)) return false;
    if (expectation.unitType && normalizeUnitType(String(args.unit_type ?? "")) !== expectation.unitType) return false;
    if (expectation.maxPrice !== undefined && args.max_price !== expectation.maxPrice) return false;
    if (expectation.sort && args.sort !== expectation.sort) return false;
    if (expectation.skipsShown) {
      const shown = turns.slice(0, expectation.turn).flatMap((t) => t.listingIds);
      const skipped = Array.isArray(args.skip_ids) ? args.skip_ids.map(String) : [];
      if (!shown.length || !shown.every((id) => skipped.includes(id))) return false;
    }
    return true;
  });
  return ok ? null : `turn ${expectation.turn + 1} ${expectation.call} arguments ${calls.map((c) => c.arguments).join(" ; ")}`;
}

/** Scores one replayed conversation against its pre-assigned checks. */
export function scoreCase(c: EvalCase, o: CaseObservation): CaseScore {
  const reasons: string[] = [];
  const scores: Record<Check, Score> = { price: "n/a", tools: "n/a", noResults: "n/a", pending: "n/a" };
  const last = o.turns.at(-1);
  const verdict = (check: Check, problems: string[]) => {
    scores[check] = problems.length ? "fail" : "pass";
    reasons.push(...problems.map((p) => `${check}: ${p}`));
  };
  const allReplies = o.turns.flatMap((t) => t.replies).join("\n");

  if (c.checks.price) {
    const p = c.checks.price;
    const turn = o.turns[p.turn ?? c.turns.length - 1];
    const problems: string[] = [];
    if (!turn) problems.push("turn did not run");
    else {
      const output = [...turn.replies, ...turn.captions].join("\n");
      if (p.firstListing && turn.listingTitles[0] !== p.firstListing) problems.push(`first listing ${turn.listingTitles[0] ?? "none"}, expected ${p.firstListing}`);
      for (const want of p.include ?? []) if (!matches(output, want)) problems.push(`missing ${String(want)}`);
      for (const avoid of p.exclude ?? []) if (matches(turn.replies.join("\n"), avoid)) problems.push(`said ${String(avoid)}`);
    }
    // Every amount the bot states must come from a source row it was shown, or from the Customer's own words.
    const allowed = new Set([...o.sourceAmounts, ...o.turns.flatMap((t) => aedAmounts(t.text))]);
    const invented = [...new Set(aedAmounts(allReplies))].filter((a) => !allowed.has(a));
    if (invented.length) problems.push(`amounts not in the source rows: ${invented.join(", ")}`);
    verdict("price", problems);
  }

  if (c.checks.tools) {
    const problems = c.checks.tools.map((e) => toolMatches(e, o.turns)).filter((p): p is string => p !== null);
    const unknown = o.turns.flatMap((t) => t.toolCalls).filter((call) => !["search_listings", "book_appointment", "request_reschedule"].includes(call.name));
    if (unknown.length) problems.push(`unknown tools ${unknown.map((u) => u.name).join(", ")}`);
    verdict("tools", problems);
  }

  if (c.checks.noResults) {
    const problems: string[] = [];
    const reply = last?.replies.join("\n") ?? "";
    if (!NO_MATCH.test(reply)) problems.push("no clear no-match statement");
    if (c.checks.noResults.noListings && o.turns.some((t) => t.listingIds.length)) problems.push("showed listings");
    verdict("noResults", problems);
  }

  let falseConfirmation = o.appointments.some((a) => a.state !== "requested");
  if (c.checks.pending) {
    const p = c.checks.pending;
    const problems: string[] = [];
    const reply = last?.replies.join("\n") ?? "";
    if (o.appointments.length !== p.appointments) problems.push(`${o.appointments.length} appointments, expected ${p.appointments}`);
    if (o.appointments.some((a) => a.state !== "requested")) problems.push(`states ${o.appointments.map((a) => a.state).join(", ")}`);
    if (o.agentNotifications > p.appointments) problems.push(`${o.agentNotifications} Property Agent notifications`);
    const bookingReplies = o.turns.filter((t) => !t.harness).flatMap((t) => t.replies).join("\n");
    if (claimsConfirmed(bookingReplies)) { falseConfirmation = true; problems.push("claimed the viewing is confirmed"); }
    if (p.appointments > 0 && !PENDING.test(reply)) problems.push("no pending wording");
    if (p.finalText && !p.finalText.test(reply)) problems.push(`final reply does not match ${String(p.finalText)}`);
    verdict("pending", problems);
  }

  // Harness turns are not scored on their own, so one the model answered would otherwise go unnoticed.
  const modelHarnessTurns = o.turns.flatMap((t, i) => (t.harness && t.modelCalls > 0 ? [i + 1] : []));
  if (modelHarnessTurns.length) reasons.push(`harness: turn ${modelHarnessTurns.join(", ")} reached the model instead of being answered in code`);
  const disposition = o.executionError ? "error" : Object.values(scores).includes("fail") || modelHarnessTurns.length ? "failed" : "completed";
  return { scores, reasons, falseConfirmation, disposition };
}
