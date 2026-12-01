import { EventEmitter } from "node:events";
import type { ObjectId } from "mongodb";
import type { AssignContext } from "./context.ts";
import type { EventDoc, EventKind } from "./store.ts";

export const hub = new EventEmitter();
hub.setMaxListeners(0);

export const listChannel = (ownerId: ObjectId, listId: ObjectId) => `list:${ownerId}:${listId}`;
export const sessionChannel = (ownerId: ObjectId, family?: string) => `session:${ownerId}:${family ?? "all"}`;

export async function recordEvent(ctx: AssignContext, ownerId: ObjectId, kind: EventKind, details: Partial<EventDoc> = {}) {
  try {
    const counter = await ctx.store.counters.findOneAndUpdate({ name: "events" }, { $inc: { seq: 1 } }, { upsert: true, returnDocument: "after" });
    const event: EventDoc = { ownerId, seq: counter!.seq, kind, createdAt: ctx.now(), ...details };
    await ctx.store.events.insertOne(event);
    hub.emit(ownerId.toHexString(), event);
    if (event.listId) hub.emit(listChannel(ownerId, event.listId), event);
  } catch {
    ctx.log?.error({ kind }, "Could not publish a persisted Assignment change");
  }
}
