import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CASES, FakeClock, POLICIES, ROSTER_C, fmt, hhmm, renderTable, replay, replayAll,
  type PolicyId, type ReplayCase, type ReplayResult,
} from "../../src/market/routing-replay.ts";

const caseById = (id: string): ReplayCase => {
  const c = CASES.find((x) => x.id === id);
  if (!c) throw new Error(`no case ${id}`);
  return c;
};
const run = (policy: PolicyId, id: string): ReplayResult => replay(policy, caseById(id));
const ack = (r: ReplayResult) => (r.firstAck === null ? null : fmt(r.firstAck));

describe("fake clock", () => {
  it("runs events in time order, ties in scheduling order, and can cancel", () => {
    const clock = new FakeClock(0);
    const seen: string[] = [];
    clock.at(2, () => seen.push("b"));
    clock.at(1, () => { seen.push("a"); clock.at(2, () => seen.push("c")); });
    const cancel = clock.at(3, () => seen.push("cancelled"));
    clock.at(5, () => seen.push("late"));
    cancel();
    clock.runUntil(4);
    expect(seen).toEqual(["a", "b", "c"]);
    expect(clock.now).toBe(4);
  });
});

describe("scripted outcomes from listing-routing.md", () => {
  it("A: queue claims at 10:02 with a host check; owner routing reaches A1 at 10:01 without notifying the fallback", () => {
    const queue = run("office-queue", "A");
    expect([queue.assignee, ack(queue), queue.manualChecks]).toEqual(["A2", "10:02", 1]);
    for (const p of ["direct-owner", "timed-owner"] as const) {
      const r = run(p, "A");
      expect([r.assignee, ack(r), r.manualChecks]).toEqual(["A1", "10:01", 0]);
      expect(r.route.join(" ")).not.toContain("A2");
    }
  });

  it("B: queue claims at 13:02; both owner policies go straight to B2 at 13:01; B1's stale acceptance is ignored", () => {
    const queue = run("office-queue", "B");
    expect([queue.assignee, ack(queue)]).toEqual(["B2", "13:02"]);
    for (const p of POLICIES) {
      const r = run(p, "B");
      if (p !== "office-queue") expect([r.assignee, ack(r)]).toEqual(["B2", "13:01"]);
      expect(r.ignored).toBe(1);
      expect(r.manualChecks).toBe(0);
      expect(r.route.at(-1)).toBe("13:03 B1 late acceptance ignored (B1 excluded until next shift)");
    }
    expect(run("timed-owner", "B").route.slice(0, 2)).toEqual(["13:00 owner B1 unavailable", "13:00 offer B2 (3m)"]);
  });

  it("C: queue records the next action at 18:01; direct stays pending; timed escalates C1, C2, then C4 at 18:04", () => {
    const queue = run("office-queue", "C");
    expect([queue.assignee, ack(queue), queue.manualChecks]).toEqual(["C4", "18:01", 1]);

    const direct = run("direct-owner", "C");
    expect([direct.assignee, direct.firstAck, direct.pending, direct.manualChecks]).toEqual([null, null, true, 1]);

    const timed = run("timed-owner", "C");
    expect(timed.route).toEqual([
      "17:58 offer C1 (2m)",
      "18:00 C1 expired",
      "18:00 offer C2 (3m)",
      "18:03 C2 expired",
      "18:03 escalate to duty C4",
      "18:04 C4 accepted",
    ]);
    expect([timed.assignee, ack(timed), timed.unownedMinutes]).toEqual(["C4", "18:04", 6]);
  });

  it("C with a duplicate acceptance at 18:04 leaves the owner and status unchanged", () => {
    for (const p of ["office-queue", "timed-owner"] as const) {
      const base = run(p, "C");
      const dup = run(p, "C-dup");
      expect([dup.assignee, dup.firstAck, dup.duplicates]).toEqual([base.assignee, base.firstAck, 1]);
      expect(dup.route.at(-1)).toBe("18:04 C4 duplicate acceptance ignored");
    }
    // Direct owner never offered C4, so the copy cannot assign anyone.
    const direct = run("direct-owner", "C-dup");
    expect([direct.assignee, direct.pending, direct.ignored, direct.duplicates]).toEqual([null, true, 1, 0]);
  });

  it("unknown listing: queue absorbs it, direct owner cannot route it, timed goes to the fallback immediately", () => {
    const queue = run("office-queue", "unknown");
    expect([queue.assignee, ack(queue), queue.manualChecks]).toEqual(["A2", "10:02", 1]);
    const direct = run("direct-owner", "unknown");
    expect([direct.pending, direct.manualChecks, direct.unownedMinutes]).toEqual([true, 1, 10]);
    const timed = run("timed-owner", "unknown");
    expect(timed.route).toEqual(["10:00 unmapped listing MAR-999", "10:00 offer A2 (3m)", "10:01 A2 accepted"]);
    expect(timed.manualChecks).toBe(1);
  });

  it("B with B2 also unavailable: every policy waits for manual triage and B1 is never assigned", () => {
    for (const p of POLICIES) {
      const r = run(p, "B-no-B2");
      expect([r.assignee, r.firstAck, r.pending, r.manualChecks, r.ignored, r.wrongAssignments]).toEqual([null, null, true, 1, 1, 0]);
      expect(r.route.some((s) => s.includes("awaiting manual triage"))).toBe(true);
    }
  });
});

describe("timed escalation invariants", () => {
  it("never has more than one active offer and never assigns wrongly", () => {
    for (const r of replayAll()) {
      expect(r.maxActiveOffers).toBeLessThanOrEqual(1);
      expect(r.wrongAssignments).toBe(0);
    }
  });

  it("ignores an acceptance from an expired offer and keeps escalating", () => {
    const c: ReplayCase = { ...caseById("C"), extra: [{ agent: "C1", at: hhmm("18:02"), note: "expired offer" }] };
    const r = replay("timed-owner", c);
    expect(r.route).toContain("18:02 C1 acceptance ignored (expired offer)");
    expect([r.assignee, ack(r)]).toEqual(["C4", "18:04"]);
  });

  it("assigns the owner if they accept inside the 2-minute clock and cancels the expiry", () => {
    const roster = { ...ROSTER_C, agents: { ...ROSTER_C.agents, C1: { ...ROSTER_C.agents.C1!, respondsAfter: 2 } } };
    const r = replay("timed-owner", { ...caseById("C"), roster });
    // The acceptance and the expiry both fall due at 18:00. The acceptance was scheduled first and wins.
    expect(r.route).toEqual(["17:58 offer C1 (2m)", "18:00 C1 accepted"]);
  });

  it("is deterministic", () => {
    expect(replayAll()).toEqual(replayAll());
  });
});

describe("results table", () => {
  it("is appended to listing-routing.md exactly as the script prints it", () => {
    const doc = readFileSync(resolve(import.meta.dirname, "../../docs/market/listing-routing.md"), "utf8");
    expect(doc).toContain(renderTable());
    expect(renderTable().split("\n")).toHaveLength(2 + CASES.length * POLICIES.length);
  });
});
