import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type ObjectId, type WithId } from "mongodb";
import type { AssignContext } from "./context.ts";
import { accessFamily, currentOwner } from "./auth.ts";
import { eventCursor, hub, listChannel, sessionChannel } from "./events.ts";
import { live, type AssignmentDoc, type EventDoc } from "./store.ts";

const REPLAY_LIMIT = 500;
const STREAM_LIMIT = 8;
const HEARTBEAT_MS = 20_000;

function send(reply: FastifyReply, kind: string, event?: EventDoc) {
  const payload = event ? { kind: event.kind, taskId: event.taskId?.toHexString(),
    listId: event.listId?.toHexString(), personId: event.personId?.toHexString(), summary: event.summary } : {};
  reply.raw.write((event?.cursor ? "id: " + event.cursor + "\n" : "") + "event: " + kind + "\ndata: " + JSON.stringify(payload) + "\n\n");
}

type Scope = { ownerId: ObjectId; family?: string; assignment?: WithId<AssignmentDoc> };

export function registerSse(app: FastifyInstance, ctx: AssignContext) {
  const connections = new Map<string, Set<() => void>>();
  app.addHook("preClose", async () => {
    for (const streams of connections.values()) for (const close of streams) close();
  });

  async function stream(request: FastifyRequest, reply: FastifyReply, { ownerId, family, assignment }: Scope) {
    const key = assignment ? "assignment:" + assignment._id : "owner:" + ownerId;
    const clients = connections.get(key) ?? new Set();
    if (clients.size >= STREAM_LIMIT) return reply.code(429).send("Too many event streams. Close another tab and retry.");
    connections.set(key, clients);
    const channel = assignment ? listChannel(ownerId, assignment.listId) : ownerId.toHexString();
    const sessionChannels = family ? [sessionChannel(ownerId, family), sessionChannel(ownerId)] : [];
    const end = (kind?: "revoked" | "reauthenticate") => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      if (kind) send(reply, kind);
      reply.raw.end();
    };
    const shutdown = () => end();
    clients.add(shutdown);

    reply.hijack();
    for (const [header, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(header, value);
    }
    reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    reply.raw.write(": connected\n\n");

    const deliver = (event: EventDoc) => {
      if (reply.raw.destroyed || reply.raw.writableEnded) return;
      if (assignment) {
        if (event.kind === "assignment.opened") return;
        if (event.kind === "list.delete" || (["assignment.revoke", "person.delete"].includes(event.kind) && event.assignmentId?.equals(assignment._id))) {
          end("revoked");
          return;
        }
        if (event.kind === "assignment.revoke" || event.kind === "person.delete") return;
      }
      if (!reply.raw.writableNeedDrain) send(reply, "change", event);
      else end();
    };
    let pending: EventDoc[] | null = [];
    const onEvent = (event: EventDoc) => {
      if (!pending) return deliver(event);
      if (pending.length >= REPLAY_LIMIT) return end();
      pending.push(event);
    };
    const onSessionClose = () => end("reauthenticate");
    const heartbeat = setInterval(async () => {
      try {
        const active = assignment
          ? await ctx.store.assignments.findOne({ _id: assignment._id, ownerId, active: true }, { projection: { _id: 1 } })
          : ctx.config.noLogin || await currentOwner(ctx, request);
        if (!active) return end(assignment ? "revoked" : "reauthenticate");
        if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.write(": heartbeat\n\n");
      } catch {
        request.log.error("Assignment stream heartbeat failed");
        end();
      }
    }, HEARTBEAT_MS);
    reply.raw.once("close", () => {
      clearInterval(heartbeat);
      hub.off(channel, onEvent);
      for (const session of sessionChannels) hub.off(session, onSessionClose);
      clients.delete(shutdown);
      if (!clients.size) connections.delete(key);
    });
    hub.on(channel, onEvent);
    for (const session of sessionChannels) hub.on(session, onSessionClose);

    const last = eventCursor(request.headers["last-event-id"]);
    const replayed = new Set<number>();
    try {
      if (request.headers["last-event-id"] !== undefined) {
        if (!last) send(reply, "reset");
        else {
          const filter = { ownerId, ...(assignment ? { listId: assignment.listId } : {}) };
          const known = await ctx.store.events.findOne({ ...filter, ...last }, { projection: { seq: 1 } });
          const missed = known
            ? await ctx.store.events.find({ ...filter, seq: { $gt: known.seq } }).sort({ seq: 1 }).limit(REPLAY_LIMIT + 1).toArray()
            : [];
          if (reply.raw.destroyed || reply.raw.writableEnded) return;
          if (!known || missed.length > REPLAY_LIMIT) send(reply, "reset");
          else for (const event of missed) {
            replayed.add(event.seq);
            deliver(event);
          }
        }
      }
      const queued = pending;
      pending = null;
      for (const event of queued) if (!replayed.has(event.seq)) deliver(event);
    } catch {
      request.log.error("Assignment event replay failed");
      end();
    }
  }

  app.get("/assign/events", async (request, reply) => {
    const owner = await currentOwner(ctx, request);
    if (!owner) return reply.type("text/event-stream").send("event: reauthenticate\ndata: {}\n\n");
    const family = accessFamily(ctx, request);
    return stream(request, reply, { ownerId: owner._id, ...(family ? { family } : {}) });
  });
  app.get("/l/:code/events", async (request, reply) => {
    const code = (request.params as { code: string }).code;
    const assignment = await ctx.store.assignments.findOne({ code, active: true });
    if (!assignment) return reply.code(404).send("Link no longer available.");
    const [list, person] = await Promise.all([
      ctx.store.lists.findOne({ _id: assignment.listId, ownerId: assignment.ownerId, ...live }),
      assignment.personId ? ctx.store.people.findOne({ _id: assignment.personId, ownerId: assignment.ownerId, ...live }) : null,
    ]);
    if (!list || (assignment.personId && !person)) return reply.code(404).send("Link no longer available.");
    return stream(request, reply, { ownerId: assignment.ownerId, assignment });
  });
}
