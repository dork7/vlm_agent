import type { ObjectId } from "mongodb";
import type { AgentTakeoverDoc, AgentsStore, TakeoverActor } from "./types.ts";
import { findOptOut, forgetOptOut } from "./opt-out-marker.ts";

/** Proposed acknowledgement target in docs/market/inbound-takeover.md; the owner decides the real value on #35. */
export const DEFAULT_ACK_DEADLINE_MS = 5 * 60_000;

export type ChatKey = { botId: ObjectId; channel: string; chatId: string };
export type TakeoverTrigger = "human-request" | "opt-out";

const OPT_OUT = [
  /^\s*(stop|unsubscribe|opt[- ]?out)[.!]*\s*$/i,
  /\bstop (messaging|texting|contacting|writing to)( me)?\b/i,
  /\bstop sending (me|messages|texts|listings|offers|these|this|anything)\b/i,
  /\b(do not|don'?t) (contact|bother) me\b/i,
  /\b(unsubscribe|opt me out|opt[- ]out|remove me from (your|this) list|leave me alone)\b/i,
];
/** "Don't text me" alone is an opt-out, but "don't text me, call me" asks to switch to a call. */
const NO_TEXTS = /\b(do not|don'?t) (message|text|write to) me\b/i;
const CALL_ME = /\b(call|phone|ring) me\b/i;
const PERSON = String.raw`(a |an |some |your |the )?(real |actual )?(person|human|someone|somebody|agent|broker|staff member|owner|landlord|manager)`;
const HUMAN_REQUEST = [
  new RegExp(String.raw`\b(can|could|would|will|may) ${PERSON}\b.*\b(call|phone|ring|contact|speak|talk)\b`, "i"),
  new RegExp(String.raw`\b(speak|talk|chat) (to|with) ${PERSON}\b`, "i"),
  new RegExp(String.raw`\b(have|get|want|need) ${PERSON}( to)? (call|phone|ring|contact)\b`, "i"),
  /\b(call me|phone me|ring me)( back)?\s*(please|pls|\?|$)/i,
  /\b(need|want) (a |an |some |to speak to a |to talk to a )?(real |actual )?(human|person)\b/i,
  /^\s*(a )?(human|real person|person)( please| pls)?[.!?]*\s*$/i,
];

/** H1 (a person should call) and H4 (stop messaging) triggers from docs/market/inbound-takeover.md. Opt-out wins. */
export function detectTakeoverTrigger(text: string): TakeoverTrigger | null {
  if (OPT_OUT.some((pattern) => pattern.test(text))) return "opt-out";
  if (NO_TEXTS.test(text)) return CALL_ME.test(text) ? "human-request" : "opt-out";
  if (HUMAN_REQUEST.some((pattern) => pattern.test(text))) return "human-request";
  return null;
}

export const actorKey = (actor: Pick<TakeoverActor, "kind" | "id">) => `${actor.kind}:${actor.id}`;

export type ClaimResult =
  | { ok: true; takeover: AgentTakeoverDoc; alreadyOwned: boolean }
  | { ok: false; reason: "owned-by-other" | "stale"; takeover: AgentTakeoverDoc | null };
export type ResumeResult =
  | { ok: true; takeover: AgentTakeoverDoc }
  | { ok: false; reason: "reason-required" | "not-paused" | "stale" | "not-owner" | "suppressed"; takeover: AgentTakeoverDoc | null };
export type ClearResult =
  | { ok: true; takeover: AgentTakeoverDoc }
  | { ok: false; reason: "admin-only" | "note-required" | "not-suppressed" | "stale"; takeover: AgentTakeoverDoc | null };

export type Takeover = ReturnType<typeof createTakeover>;

/**
 * Conversation-level human takeover (#67). One record per chat; while it is not "automated" or carries an opt-out
 * suppression, nothing automated may be sent to that chat. Every change bumps `revision`, so a stale button or form
 * from before the change is rejected rather than applied.
 */
export function createTakeover(options: { store: AgentsStore; now?: () => Date; ackDeadlineMs?: number }) {
  const { store, now = () => new Date() } = options;
  const ackDeadlineMs = options.ackDeadlineMs ?? DEFAULT_ACK_DEADLINE_MS;
  const keyOf = (key: ChatKey): ChatKey => ({ botId: key.botId, channel: key.channel, chatId: key.chatId });

  /** Creates the automated record if the chat has none, tolerating a concurrent creator. */
  async function ensure(key: ChatKey) {
    const fresh: AgentTakeoverDoc = {
      ...keyOf(key), state: "automated", owner: null, revision: 0, requestedAt: null, ackDueAt: null, escalatedAt: null,
      claimedAt: null, suppression: null, events: [], updatedAt: now(),
    };
    // #86: a purged chat that had opted out comes back paused and suppressed, without its old text or an ack clock.
    const marker = await findOptOut(store.db, key);
    if (marker) {
      Object.assign(fresh, { state: "requested", requestedAt: marker.at, suppression: { at: marker.at, text: "" }, events: [{ type: "opt-out", at: marker.at }] });
    }
    try {
      await store.takeovers.updateOne(keyOf(key), { $setOnInsert: fresh }, { upsert: true });
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
    }
  }

  const get = (key: ChatKey) => store.takeovers.findOne(keyOf(key));
  const event = (type: AgentTakeoverDoc["events"][number]["type"], at: Date, extra: { actor?: TakeoverActor; note?: string } = {}) => ({
    type, at, ...(extra.actor ? { actor: actorKey(extra.actor), actorName: extra.actor.name } : {}), ...(extra.note ? { note: extra.note.slice(0, 500) } : {}),
  });

  const takeover = {
    ackDeadlineMs,
    get,

    /** Whether automated sends to this chat are blocked. Every outbound path checks this immediately before sending. */
    async isGated(key: ChatKey): Promise<boolean> {
      const doc = await get(key);
      if (doc) return doc.state !== "automated" || doc.suppression !== null;
      // #86: the takeover record was purged, but an opt-out leaves a marker behind.
      return !!(await findOptOut(store.db, key));
    },

    /** H1: the Customer asked for a person. Pauses the chat and starts the acknowledgement clock; already-paused chats keep their owner. */
    async requestHandoff(key: ChatKey, text: string): Promise<{ created: boolean; takeover: AgentTakeoverDoc }> {
      await ensure(key);
      const at = now();
      const opened = await store.takeovers.findOneAndUpdate({ ...keyOf(key), state: "automated" }, {
        $set: { state: "requested", requestedAt: at, ackDueAt: new Date(at.getTime() + ackDeadlineMs), escalatedAt: null, updatedAt: at },
        $inc: { revision: 1 }, $push: { events: event("requested", at, { note: text }) },
      }, { returnDocument: "after" });
      if (opened) return { created: true, takeover: opened };
      const existing = await store.takeovers.findOneAndUpdate(keyOf(key), { $push: { events: event("requested", at, { note: text }) } }, { returnDocument: "after" });
      return { created: false, takeover: existing! };
    },

    /** H4: records channel suppression first; the chat stays paused and resume is blocked until an admin clears it. */
    async recordOptOut(key: ChatKey, text: string): Promise<{ created: boolean; takeover: AgentTakeoverDoc }> {
      await ensure(key);
      const at = now();
      const suppressed = await store.takeovers.findOneAndUpdate({ ...keyOf(key), suppression: null }, [
        {
          $set: {
            suppression: { $literal: { at, text: text.slice(0, 500) } },
            state: { $cond: [{ $eq: ["$state", "automated"] }, "requested", "$state"] },
            requestedAt: { $ifNull: ["$requestedAt", at] },
            ackDueAt: { $cond: [{ $eq: ["$state", "automated"] }, new Date(at.getTime() + ackDeadlineMs), "$ackDueAt"] },
            revision: { $add: ["$revision", 1] },
            // Customer text is wrapped in $literal so a "$" in it is never read as a field path.
            events: { $concatArrays: ["$events", [{ $literal: event("opt-out", at, { note: text }) }]] },
            updatedAt: at,
          },
        },
      ], { returnDocument: "after" });
      if (suppressed) return { created: true, takeover: suppressed };
      const existing = await store.takeovers.findOneAndUpdate(keyOf(key), { $push: { events: event("opt-out", at, { note: text }) } }, { returnDocument: "after" });
      return { created: false, takeover: existing! };
    },

    /**
     * H5: registers the owner and closes the gate in one write. A claim against another actor's ownership, or carrying a
     * revision that is no longer current (a stale click), is rejected. Replaying the owner's own claim changes nothing.
     */
    async claim(key: ChatKey, actor: TakeoverActor, revision?: number): Promise<ClaimResult> {
      await ensure(key);
      const at = now();
      const current = await get(key);
      if (current?.state === "claimed" && current.owner && actorKey(current.owner) === actorKey(actor)) return { ok: true, takeover: current, alreadyOwned: true };
      const claimed = await store.takeovers.findOneAndUpdate({
        ...keyOf(key), state: { $ne: "claimed" }, ...(revision === undefined ? {} : { revision }),
      }, {
        $set: { state: "claimed", owner: actor, claimedAt: at, ackDueAt: null, updatedAt: at },
        $inc: { revision: 1 }, $push: { events: event("claimed", at, { actor }) },
      }, { returnDocument: "after" });
      if (claimed) return { ok: true, takeover: claimed, alreadyOwned: false };
      const latest = await store.takeovers.findOneAndUpdate(keyOf(key), { $push: { events: event("claim-rejected", at, { actor }) } }, { returnDocument: "after" });
      return { ok: false, reason: latest?.state === "claimed" ? "owned-by-other" : "stale", takeover: latest };
    },

    /** Explicit resume, by the current owner or an admin, with a reason and the revision the actor saw. */
    async resume(key: ChatKey, actor: TakeoverActor, input: { reason: string; revision: number }): Promise<ResumeResult> {
      const reason = input.reason.trim();
      const at = now();
      const reject = async (why: Extract<ResumeResult, { ok: false }>["reason"]) => {
        const latest = await store.takeovers.findOneAndUpdate(keyOf(key), { $push: { events: event("resume-rejected", at, { actor, note: why }) } }, { returnDocument: "after" });
        return { ok: false as const, reason: why, takeover: latest };
      };
      if (!reason) return reject("reason-required");
      const resumed = await store.takeovers.findOneAndUpdate({
        ...keyOf(key), state: { $ne: "automated" }, suppression: null, revision: input.revision,
        ...(actor.admin ? {} : { "owner.kind": actor.kind, "owner.id": actor.id }),
      }, {
        $set: { state: "automated", owner: null, requestedAt: null, ackDueAt: null, escalatedAt: null, claimedAt: null, updatedAt: at },
        $inc: { revision: 1 }, $push: { events: event("resumed", at, { actor, note: reason }) },
      }, { returnDocument: "after" });
      if (resumed) return { ok: true, takeover: resumed };
      const doc = await get(key);
      if (!doc || doc.state === "automated") return reject("not-paused");
      if (doc.suppression) return reject("suppressed");
      if (!actor.admin && !(doc.owner && actorKey(doc.owner) === actorKey(actor))) return reject("not-owner");
      return reject("stale");
    },

    /**
     * What Chat Logs shows (#96): the takeover record, or, when a purge removed it, the opt-out marker it left behind.
     * `fromMarker` is true when only the marker keeps the chat suppressed.
     */
    async status(key: ChatKey): Promise<{ takeover: AgentTakeoverDoc | null; fromMarker: boolean }> {
      const doc = await get(key);
      if (doc) return { takeover: doc, fromMarker: false };
      const marker = await findOptOut(store.db, key);
      if (!marker) return { takeover: null, fromMarker: false };
      // The record ensure() would create from this marker; revision 0 matches the record a claim or clear then writes.
      return {
        takeover: {
          ...keyOf(key), state: "requested", owner: null, revision: 0, requestedAt: marker.at, ackDueAt: null, escalatedAt: null,
          claimedAt: null, suppression: { at: marker.at, text: "" }, events: [{ type: "opt-out", at: marker.at }], updatedAt: marker.at,
        },
        fromMarker: true,
      };
    },

    /** Only an admin, recording the renewed permission, can lift an opt-out. Automation still needs a separate explicit resume. */
    async clearSuppression(key: ChatKey, actor: TakeoverActor, input: { note: string; revision: number }): Promise<ClearResult> {
      const note = input.note.trim();
      if (!actor.admin) return { ok: false, reason: "admin-only", takeover: await get(key) };
      if (!note) return { ok: false, reason: "note-required", takeover: await get(key) };
      // #96: a chat kept suppressed only by its opt-out marker gets its record back first, so the clear has one to lift.
      if (!(await get(key)) && await findOptOut(store.db, key)) await ensure(key);
      const at = now();
      const cleared = await store.takeovers.findOneAndUpdate({ ...keyOf(key), suppression: { $ne: null }, revision: input.revision }, {
        $set: { suppression: null, updatedAt: at }, $inc: { revision: 1 }, $push: { events: event("suppression-cleared", at, { actor, note }) },
      }, { returnDocument: "after" });
      if (cleared) {
        await forgetOptOut(store.db, key);
        return { ok: true, takeover: cleared };
      }
      const doc = await get(key);
      return { ok: false, reason: doc?.suppression ? "stale" : "not-suppressed", takeover: doc };
    },

    /** Marks requests nobody acknowledged by the deadline as escalated. The chat stays paused; nothing resumes in the background. */
    async escalateOverdue(): Promise<AgentTakeoverDoc[]> {
      const at = now();
      const overdue = await store.takeovers.find({ state: "requested", ackDueAt: { $lte: at }, escalatedAt: null }).limit(100).toArray();
      const escalated: AgentTakeoverDoc[] = [];
      for (const doc of overdue) {
        const marked = await store.takeovers.findOneAndUpdate({ _id: doc._id!, state: "requested", escalatedAt: null }, {
          $set: { escalatedAt: at, updatedAt: at }, $push: { events: event("escalated", at) },
        }, { returnDocument: "after" });
        if (marked) escalated.push(marked);
      }
      return escalated;
    },
  };
  return takeover;
}
