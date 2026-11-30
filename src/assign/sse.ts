import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AssignContext } from "./context.ts";
import { currentOwner } from "./auth.ts";
import { hub } from "./events.ts";
import { live, type EventDoc } from "./store.ts";
import { ObjectId } from "mongodb";

function send(reply: FastifyReply, kind: string, event?: EventDoc) {
  reply.raw.write(`${event ? `id: ${event.seq}\n` : ""}event: ${kind}\ndata: ${JSON.stringify(event ? { kind: event.kind, seq: event.seq, taskId: event.taskId?.toHexString(), listId: event.listId?.toHexString(), personId: event.personId?.toHexString(), summary: event.summary } : {})}\n\n`);
}
async function stream(ctx: AssignContext, request: FastifyRequest, reply: FastifyReply, ownerId: string, listId?: string) {
  reply.hijack();
  for (const [header, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) reply.raw.setHeader(header, value);
  }
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
  reply.raw.write(": connected\n\n");
  const relevant = (event: EventDoc) => !listId || event.listId?.toHexString() === listId;
  const seen = new Set<number>();
  const pending: EventDoc[] = [];
  let replaying = true;
  const deliver = (event: EventDoc) => {
    if (seen.has(event.seq) || reply.raw.destroyed) return;
    seen.add(event.seq);
    // The assignee's own visit changes nothing on their page; passing it on would make the page reload itself just after opening.
    if (!relevant(event) || (listId && event.kind === "assignment.opened")) return;
    if (listId && ["assignment.revoke", "list.delete", "person.delete"].includes(event.kind)) { send(reply, "revoked", event); reply.raw.end(); return; }
    send(reply, "change", event);
  };
  const onEvent = (event: EventDoc) => { if (replaying) pending.push(event); else deliver(event); };
  const heartbeat = setInterval(() => reply.raw.write(": heartbeat\n\n"), 20_000);
  reply.raw.once("close", () => { clearInterval(heartbeat); hub.off(ownerId, onEvent); });
  hub.on(ownerId, onEvent);
  const rawLast = request.headers["last-event-id"];
  const last = rawLast === undefined ? 0 : Number(rawLast);
  if (rawLast !== undefined && (!Number.isSafeInteger(last) || last < 1)) send(reply, "reset");
  else if (last) {
    const id = new ObjectId(ownerId);
    try {
      const [known, missed] = await Promise.all([
        ctx.store.events.findOne({ ownerId: id, seq: last }),
        ctx.store.events.find({ ownerId: id, seq: { $gt: last } }).sort({ seq: 1 }).limit(501).toArray(),
      ]);
      if (reply.raw.destroyed) return;
      if (!known || missed.length > 500) send(reply, "reset");
      else for (const event of missed) deliver(event);
    } catch {
      request.log.error("Assignment event replay failed");
      reply.raw.end();
      return;
    }
  }
  replaying = false;
  for (const event of pending) deliver(event);
}
export function registerSse(app: FastifyInstance, ctx: AssignContext) {
  app.get("/assign/events", async (request, reply) => {
    const owner = await currentOwner(ctx, request);
    if (!owner) return reply.type("text/event-stream").send("event: reauthenticate\ndata: {}\n\n");
    return stream(ctx, request, reply, owner._id.toHexString());
  });
  app.get("/l/:code/events", async (request, reply) => {
    const code = (request.params as { code: string }).code;
    const assignment = await ctx.store.assignments.findOne({ code, active: true });
    if (!assignment) return reply.code(404).send("Link no longer available.");
    const [list, person] = await Promise.all([ctx.store.lists.findOne({ _id: assignment.listId, ownerId: assignment.ownerId, ...live }), assignment.personId ? ctx.store.people.findOne({ _id: assignment.personId, ownerId: assignment.ownerId, ...live }) : null]);
    if (!list || (assignment.personId && !person)) return reply.code(404).send("Link no longer available.");
    return stream(ctx, request, reply, assignment.ownerId.toHexString(), assignment.listId.toHexString());
  });
}
