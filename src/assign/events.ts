import { EventEmitter } from "node:events";
import type { ObjectId } from "mongodb";
import type { AssignContext } from "./context.ts";
import type { EventDoc, EventKind } from "./store.ts";
import { randomToken } from "./crypto.ts";

export const hub = new EventEmitter();
hub.setMaxListeners(0);

export const listChannel = (ownerId: ObjectId, listId: ObjectId) => `list:${ownerId}:${listId}`;
export const sessionChannel = (ownerId: ObjectId, family?: string) => `session:${ownerId}:${family ?? "all"}`;

/** Accept old browser cursors during rollout. New responses expose only random event IDs. */
export function eventCursor(value: unknown): { cursor: string } | { seq: number } | null {
  if (typeof value !== "string") return null;
  if (/^v2-[A-Za-z0-9_-]{24}$/.test(value)) return { cursor: value };
  const number = /^[1-9]\d*$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) ? { seq: number } : null;
}

export async function recordEvent(ctx: AssignContext, ownerId: ObjectId, kind: EventKind, details: Partial<EventDoc> = {}) {
  try {
    const counter = await ctx.store.counters.findOneAndUpdate({ name: "events" }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after" });
    const event: EventDoc = { ...details, ownerId, seq: counter!.seq, cursor: "v2-" + randomToken(18), kind, createdAt: ctx.now() };
    await ctx.store.events.insertOne(event);
    hub.emit(ownerId.toHexString(), event);
    if (event.listId) hub.emit(listChannel(ownerId, event.listId), event);
  } catch {
    ctx.log?.error({ kind }, "Could not publish a persisted Assignment change");
  }
}
