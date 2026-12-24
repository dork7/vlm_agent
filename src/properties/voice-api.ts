import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { ObjectId } from "mongodb";
import { agentSlotTaken } from "../agents/appointments.ts";
import { getListing, listingFollowUp, listingFreshness, searchListings } from "../agents/dataset.ts";
import type { AgentsStore } from "../agents/types.ts";
import { todayIn } from "../time.ts";
import { parseAppointmentTime } from "./appointment-time.ts";
import { isPropertyRoom, PROPERTY_VOICE_PATH, type PropertyVoiceApiConfig } from "./voice-config.ts";

const digest = (text: string) => createHash("sha256").update(text).digest();
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const SLOT_TAKEN = "The Property Agent already has a confirmed viewing at that time. Ask the caller for another time.";

export type PropertyVoiceOptions = {
  config: PropertyVoiceApiConfig;
  store: AgentsStore;
  defaultTimezone: string;
  listingMaxAgeDays?: number;
  now?: () => Date;
};

export const propertyVoiceRoutes: FastifyPluginAsync<PropertyVoiceOptions> = async (app, { config, store, defaultTimezone, listingMaxAgeDays, now = () => new Date() }) => {
  const expected = digest(`Bearer ${config.secret}`);
  app.setErrorHandler((error, request, reply) => {
    const status = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : 0;
    if (status >= 400 && status < 500) return reply.code(status).send({ error: "invalid_request" });
    request.log.error("Property voice API failed");
    return reply.code(503).send({ error: "unavailable" });
  });
  app.post<{ Body: unknown }>(PROPERTY_VOICE_PATH, {
    bodyLimit: 4096,
    onRequest: async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!timingSafeEqual(digest(request.headers.authorization ?? ""), expected)) {
        return reply.code(401).send({ error: "unauthorized" });
      }
    },
  }, async (request, reply) => {
    const input = request.body;
    if (!isObject(input) || typeof input.room !== "string" || !isPropertyRoom(input.room)) {
      return reply.code(400).send({ error: "invalid_request" });
    }
    const bot = await store.bots.findOne({ _id: new ObjectId(config.botId) });
    if (!bot?.datasetId) return reply.code(503).send({ error: "unavailable" });
    const timezone = defaultTimezone;
    if (input.action === "context") return { timezone, today: todayIn(now(), timezone).date };
    if (input.action === "find_properties") {
      if (typeof input.search !== "string" || input.search.length > 100) return reply.code(400).send({ error: "invalid_search" });
      const found = await searchListings(store, bot.datasetId, { location: input.search.trim(), limit: 12 }, listingFreshness(listingMaxAgeDays, now()));
      return {
        properties: found.map(({ id, location, unitType, priceText, payment }) => ({ id, location, unitType, priceText, payment })),
        ...(found.length ? {} : { followUp: listingFollowUp }),
      };
    }
    if (input.action !== "request_viewing" || typeof input.propertyId !== "string" || !/^[0-9a-f]{24}$/i.test(input.propertyId) ||
        typeof input.customer !== "string" || !input.customer.trim() || input.customer.trim().length > 100 ||
        typeof input.startsAt !== "string") {
      return reply.code(400).send({ error: "invalid_request" });
    }
    const start = parseAppointmentTime(input.startsAt);
    if (!start) return reply.code(400).send({ error: "invalid_time" });
    const key = { botId: bot._id, listingId: new ObjectId(input.propertyId), "customer.channel": "sip",
      "customer.chatId": input.room, scheduledFor: start };
    const result = (appointment: { _id: ObjectId; state: string; scheduledFor: Date }) =>
      ({ id: appointment._id.toHexString(), status: appointment.state, startsAt: appointment.scheduledFor.toISOString() });
    const existing = await store.appointments.findOne(key);
    if (existing) return result(existing);
    const at = now();
    if (start <= at) return reply.code(422).send({ error: "unavailable_property_or_time" });
    const listing = await getListing(store, bot.datasetId, input.propertyId, listingFreshness(listingMaxAgeDays, at));
    if (!listing) return reply.code(422).send({ error: "unavailable_property_or_time", followUp: listingFollowUp });
    // #92: check the Property Agent's held slots now, so the caller can pick another time before the request is created.
    if (await agentSlotTaken(store, bot._id, start)) return reply.code(422).send({ error: "slot_taken", message: SLOT_TAKEN });
    const appointment = await store.appointments.findOneAndUpdate(key, { $setOnInsert: {
      listingSummary: `${listing.unitType} in ${listing.location}`, "customer.name": input.customer.trim(),
      state: "requested", agentNotifiedAt: null, locationPromptMessageId: null, createdAt: at, decidedAt: null, locationSharedAt: null,
    } }, { upsert: true, returnDocument: "after" });
    return result(appointment!);
  });
};
