/**
 * Deterministic replay of the three listing-routing policies in docs/market/listing-routing.md (#74, parent #34).
 *
 * Pure simulation on synthetic rosters with a fake clock. Nothing here is wired into production routing, which still
 * links one Property Agent to each bot. Times are minutes since midnight, Dubai time.
 */

export type PolicyId = "office-queue" | "direct-owner" | "timed-owner";
export const POLICIES: readonly PolicyId[] = ["office-queue", "direct-owner", "timed-owner"];
export const POLICY_LABEL: Record<PolicyId, string> = {
  "office-queue": "Office queue",
  "direct-owner": "Direct owner",
  "timed-owner": "Owner with timed escalation",
};

/** Owner offer clock, fallback clock and the replay window, in minutes. */
export const OWNER_CLOCK = 2;
export const FALLBACK_CLOCK = 3;
export const HORIZON = 10;

export type Agent = {
  id: string;
  name: string;
  /** Off shift or excluded for the whole replay. */
  unavailable?: boolean;
  /** On shift from this minute (C2 covers after 18:00). */
  availableFrom?: number;
  /** Minutes from a direct offer to acceptance. Null means the agent stays silent. */
  respondsAfter: number | null;
};

export type Roster = {
  id: string;
  desk: string;
  agents: Record<string, Agent>;
  /** Mapped listings: owner and the agents authorized to host a viewing. */
  listings: Record<string, { owner: string; hosts: string[] }>;
  /** Named authorized fallback. */
  fallback: string | null;
  /** Named duty manager or owner of the supervised escalation queue. */
  duty: string | null;
  /** Office queue: who claims from the desk queue and how long after arrival. */
  queue: { lead: string | null; claimAfter: number };
};

export type ScriptedAcceptance = { agent: string; at: number; note: string };

export type ReplayCase = {
  id: string;
  label: string;
  roster: Roster;
  listingId: string;
  at: number;
  /** Acceptances that arrive regardless of routing: stale, late or duplicate deliveries. */
  extra: ScriptedAcceptance[];
};

export type ReplayResult = {
  policy: PolicyId;
  caseId: string;
  route: string[];
  firstAck: number | null;
  assignee: string | null;
  wrongAssignments: number;
  duplicates: number;
  /** Late, superseded, stale or unoffered acceptances that changed nothing. */
  ignored: number;
  manualChecks: number;
  /** Minutes from arrival to first acknowledgement, or the full window if still pending. */
  unownedMinutes: number;
  pending: boolean;
  maxActiveOffers: number;
};

export const hhmm = (s: string): number => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m) throw new Error(`bad time ${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
};
export const fmt = (t: number): string =>
  `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;

/** Fake clock: events run in time order, ties in scheduling order. */
export class FakeClock {
  now: number;
  private queue: Array<{ at: number; seq: number; run: () => void }> = [];
  private seq = 0;
  constructor(start: number) { this.now = start; }
  at(at: number, run: () => void): () => void {
    const entry = { at, seq: this.seq++, run };
    this.queue.push(entry);
    return () => { this.queue = this.queue.filter((e) => e !== entry); };
  }
  runUntil(end: number): void {
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.queue[0];
      if (!next || next.at > end) break;
      this.queue.shift();
      this.now = next.at;
      next.run();
    }
    this.now = end;
  }
}

const isAvailable = (agent: Agent | undefined, t: number): agent is Agent =>
  !!agent && !agent.unavailable && (agent.availableFrom === undefined || t >= agent.availableFrom);

export function replay(policy: PolicyId, c: ReplayCase): ReplayResult {
  const { roster } = c;
  const clock = new FakeClock(c.at);
  const listing = roster.listings[c.listingId];
  const route: string[] = [];
  const log = (s: string) => route.push(`${fmt(clock.now)} ${s}`);
  let offer = null as { agent: string; cancelExpiry?: () => void } | null;
  let queueOpen = false;
  let assignee = null as string | null;
  let firstAck = null as number | null;
  let wrongAssignments = 0;
  let duplicates = 0;
  let ignored = 0;
  let maxActiveOffers = 0;
  let triage = false;

  const assign = (agent: string, verb: string) => {
    offer?.cancelExpiry?.();
    offer = null;
    queueOpen = false;
    assignee = agent;
    firstAck = clock.now;
    const authorized = new Set([...(listing?.hosts ?? []), roster.fallback, roster.duty, roster.queue.lead]);
    if (!isAvailable(roster.agents[agent], clock.now) || !authorized.has(agent)) wrongAssignments++;
    log(`${agent} ${verb}`);
  };

  const accept = (agent: string, note?: string) => {
    if (assignee !== null) {
      if (agent === assignee) { duplicates++; log(`${agent} duplicate acceptance ignored`); }
      else { ignored++; log(`${agent} late acceptance ignored${note ? ` (${note})` : ""}`); }
      return;
    }
    if (offer?.agent === agent && isAvailable(roster.agents[agent], clock.now)) return assign(agent, "accepted");
    if (queueOpen && agent === roster.queue.lead && isAvailable(roster.agents[agent], clock.now)) return assign(agent, "claimed");
    ignored++;
    log(`${agent} acceptance ignored${note ? ` (${note})` : ""}`);
  };

  const makeOffer = (agent: string, minutes: number | null, onExpire?: () => void, label = `offer ${agent}`) => {
    // Counts an earlier offer that is still live, so a policy that stacks offers would show 2.
    maxActiveOffers = Math.max(maxActiveOffers, (offer ? 1 : 0) + 1);
    offer = { agent };
    log(minutes === null ? label : `${label} (${minutes}m)`);
    const responds = roster.agents[agent]?.respondsAfter;
    if (responds !== null && responds !== undefined) clock.at(clock.now + responds, () => accept(agent));
    if (minutes !== null && onExpire) {
      offer.cancelExpiry = clock.at(clock.now + minutes, () => {
        if (offer?.agent !== agent) return;
        log(`${agent} expired`);
        offer = null;
        onExpire();
      });
    }
  };

  const awaitTriage = (why: string) => { triage = true; log(`awaiting manual triage (${why})`); };

  const start = () => {
    if (policy === "office-queue") {
      queueOpen = true;
      log(`${roster.desk} queue`);
      const lead = roster.queue.lead;
      if (lead && isAvailable(roster.agents[lead], c.at + roster.queue.claimAfter)) {
        clock.at(c.at + roster.queue.claimAfter, () => accept(lead));
      } else awaitTriage("no queue lead on duty");
      return;
    }

    if (policy === "direct-owner") {
      if (!listing) return awaitTriage(`unknown listing ${c.listingId}`);
      if (isAvailable(roster.agents[listing.owner], clock.now)) return makeOffer(listing.owner, null);
      log(`${listing.owner} known absent`);
      if (roster.fallback && isAvailable(roster.agents[roster.fallback], clock.now)) return makeOffer(roster.fallback, null);
      return awaitTriage("owner and fallback unavailable");
    }

    // Owner with timed escalation: one active offer, owner clock, fallback clock, then duty queue.
    const tried = new Set<string>();
    const toDuty = () => {
      const duty = roster.duty;
      if (duty && !tried.has(duty) && isAvailable(roster.agents[duty], clock.now)) {
        tried.add(duty);
        return makeOffer(duty, null, undefined, `escalate to duty ${duty}`);
      }
      return awaitTriage(tried.size ? "no authorized person accepted" : "no authorized person available");
    };
    const toFallback = () => {
      const fb = roster.fallback;
      if (fb && !tried.has(fb) && isAvailable(roster.agents[fb], clock.now)) {
        tried.add(fb);
        return makeOffer(fb, FALLBACK_CLOCK, toDuty);
      }
      if (fb) log(`fallback ${fb} unavailable`);
      return toDuty();
    };
    if (!listing) { log(`unmapped listing ${c.listingId}`); return toFallback(); }
    if (!isAvailable(roster.agents[listing.owner], clock.now)) { log(`owner ${listing.owner} unavailable`); return toFallback(); }
    tried.add(listing.owner);
    makeOffer(listing.owner, OWNER_CLOCK, toFallback);
  };

  clock.at(c.at, start);
  for (const e of c.extra) clock.at(e.at, () => accept(e.agent, e.note));
  clock.runUntil(c.at + HORIZON);

  const pending = firstAck === null;
  if (pending && !triage) log("still pending, needs manual intervention");
  // A pending inquiry needs a person to triage it. An assignee who cannot host this listing has to look up who can.
  let manualChecks = pending ? 1 : 0;
  if (assignee !== null && !(listing?.hosts.includes(assignee) ?? false)) manualChecks++;

  return {
    policy,
    caseId: c.id,
    route,
    firstAck,
    assignee,
    wrongAssignments,
    duplicates,
    ignored,
    manualChecks,
    unownedMinutes: pending ? HORIZON : firstAck! - c.at,
    pending,
    maxActiveOffers,
  };
}

// ---- Synthetic rosters from listing-routing.md ----

export const ROSTER_A: Roster = {
  id: "A",
  desk: "Marina desk",
  agents: {
    A1: { id: "A1", name: "Mira", respondsAfter: 1 },
    A2: { id: "A2", name: "Sami", respondsAfter: 1 },
    A3: { id: "A3", name: "Noor", unavailable: true, respondsAfter: null },
  },
  listings: { "MAR-042": { owner: "A1", hosts: ["A1"] } },
  fallback: "A2",
  duty: "A2",
  queue: { lead: "A2", claimAfter: 2 },
};

export const ROSTER_B: Roster = {
  id: "B",
  desk: "Hills desk",
  agents: {
    B1: { id: "B1", name: "Noor", unavailable: true, respondsAfter: null },
    B2: { id: "B2", name: "Dana", respondsAfter: 1 },
  },
  listings: { "HIL-019": { owner: "B1", hosts: ["B2"] } },
  fallback: "B2",
  duty: "B2",
  queue: { lead: "B2", claimAfter: 2 },
};

export const ROSTER_C: Roster = {
  id: "C",
  desk: "JVC desk",
  agents: {
    C1: { id: "C1", name: "Tariq", respondsAfter: null },
    C2: { id: "C2", name: "Hana", availableFrom: hhmm("18:00"), respondsAfter: null },
    C3: { id: "C3", name: "Rami", unavailable: true, respondsAfter: null },
    C4: { id: "C4", name: "Amal", respondsAfter: 1 },
  },
  listings: { "JVC-088": { owner: "C1", hosts: ["C1", "C2"] } },
  fallback: "C2",
  duty: "C4",
  queue: { lead: "C4", claimAfter: 3 },
};

const B1_STALE: ScriptedAcceptance = { agent: "B1", at: hhmm("13:03"), note: "B1 excluded until next shift" };

export const CASES: readonly ReplayCase[] = [
  { id: "A", label: "A · MAR-042, 10:00", roster: ROSTER_A, listingId: "MAR-042", at: hhmm("10:00"), extra: [] },
  { id: "B", label: "B · HIL-019, 13:00", roster: ROSTER_B, listingId: "HIL-019", at: hhmm("13:00"), extra: [B1_STALE] },
  { id: "C", label: "C · JVC-088, 17:58", roster: ROSTER_C, listingId: "JVC-088", at: hhmm("17:58"), extra: [] },
  {
    id: "C-dup",
    label: "C + duplicate acceptance at 18:04",
    roster: ROSTER_C,
    listingId: "JVC-088",
    at: hhmm("17:58"),
    extra: [{ agent: "C4", at: hhmm("18:04"), note: "second copy of C4's acceptance" }],
  },
  { id: "unknown", label: "A · unknown MAR-999, 10:00", roster: ROSTER_A, listingId: "MAR-999", at: hhmm("10:00"), extra: [] },
  {
    id: "B-no-B2",
    label: "B with B2 also unavailable",
    roster: { ...ROSTER_B, agents: { ...ROSTER_B.agents, B2: { ...ROSTER_B.agents.B2!, unavailable: true } } },
    listingId: "HIL-019",
    at: hhmm("13:00"),
    extra: [B1_STALE],
  },
];

export const replayAll = (): ReplayResult[] => CASES.flatMap((c) => POLICIES.map((p) => replay(p, c)));

export function renderTable(results: ReplayResult[] = replayAll()): string {
  const labels = new Map(CASES.map((c) => [c.id, c.label]));
  const rows = results.map((r) => [
    labels.get(r.caseId) ?? r.caseId,
    POLICY_LABEL[r.policy],
    r.route.join(" → "),
    r.firstAck === null ? "none" : fmt(r.firstAck),
    String(r.wrongAssignments),
    String(r.duplicates),
    String(r.ignored),
    String(r.manualChecks),
    r.pending ? `${r.unownedMinutes}+ min (pending)` : `${r.unownedMinutes} min`,
  ]);
  const head = ["Case", "Policy", "Route sequence", "First ack", "Wrong", "Duplicates", "Ignored late or stale", "Manual checks", "Unowned time"];
  return [head, head.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
}
