import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { createAgentsStore, ensureAgentsIndexes, type AppointmentDoc } from "../../src/agents/types.ts";
import { wallClockToInstant } from "../../src/time.ts";
import { useMemoryMongo } from "../fakes/memory-mongo.ts";

describe("Appointment storage compatibility", () => {
  const database = useMemoryMongo();

  it("keeps release readers and indexes usable with mixed rows and isolates the owner indexes", async () => {
    const { db } = database();
    const agents = createAgentsStore(db);
    const appointments = db.collection(agents.appointments.collectionName);
    const createdAt = new Date("2026-12-30T12:00:00Z");
    const start = wallClockToInstant("2027-01-01", "00:00", "Asia/Dubai");
    const end = wallClockToInstant("2027-02-01", "00:00", "Asia/Dubai");
    const startsAt = new Date("2026-12-31T22:30:00Z");
    const ownerId = new ObjectId();
    const owner = {
      _id: new ObjectId(), ownerId, propertyId: new ObjectId(), propertyName: "Owner property snapshot",
      customer: "Owner customer", startsAt, status: "cancelled", sourceRoom: "fixture-room", createdAt,
    };
    const otherOwner = { ...owner, _id: new ObjectId(), ownerId: new ObjectId(), status: "requested" };
    const sip: AppointmentDoc = {
      _id: new ObjectId(), botId: new ObjectId(), listingId: new ObjectId(), listingSummary: "Bot listing snapshot",
      customer: { channel: "sip", chatId: owner.sourceRoom, name: "SIP customer" }, scheduledFor: startsAt,
      state: "requested", createdAt, agentNotifiedAt: null, locationPromptMessageId: null,
      decidedAt: null, locationSharedAt: null,
    };
    const telegram: AppointmentDoc = {
      ...sip, _id: new ObjectId(), customer: { channel: "telegram", chatId: "fixture-chat", name: "Telegram customer" },
      scheduledFor: new Date("2027-01-01T09:00:00Z"), state: "location-shared",
      agentNotifiedAt: createdAt, locationPromptMessageId: 1, decidedAt: createdAt, locationSharedAt: createdAt,
      requestIds: ["fixture-request"],
    };
    await appointments.insertMany([owner, otherOwner, sip, telegram]);

    const legacyReplayIndex = "appointment_inbound_request_unique";
    await appointments.createIndex(
      { botId: 1, "customer.channel": 1, "customer.chatId": 1, requestIds: 1 },
      { name: legacyReplayIndex, unique: true, partialFilterExpression: { requestIds: { $type: "string" } } },
    );
    await ensureAgentsIndexes(agents);
    await ensureAgentsIndexes(agents);

    const activeBookingKey = { botId: 1, "customer.channel": 1, "customer.chatId": 1, listingId: 1, scheduledFor: 1 };
    const inboundBookingKey = { ...activeBookingKey, requestIds: 1 };
    expect(await agents.appointments.indexes()).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: { botId: 1, state: 1, createdAt: -1 } }),
      expect.objectContaining({ key: { scheduledFor: 1 } }),
      expect.objectContaining({
        key: { botId: 1, listingId: 1, "customer.channel": 1, "customer.chatId": 1, scheduledFor: 1 },
        unique: true, partialFilterExpression: { "customer.channel": "sip" },
      }),
      expect.objectContaining({ name: "active_appointment_unique", key: activeBookingKey, unique: true }),
      expect.objectContaining({ name: "appointment_inbound_booking_unique", key: inboundBookingKey, unique: true }),
    ]));
    expect(await agents.appointments.indexExists(legacyReplayIndex)).toBe(false);

    expect(await agents.appointments.find({ scheduledFor: { $gte: start, $lt: end } })
      .sort({ scheduledFor: 1, _id: 1 }).toArray()).toEqual([sip, telegram]);
    expect(await agents.appointments.find({ botId: sip.botId, state: "location-shared" })
      .sort({ createdAt: -1, _id: -1 }).toArray()).toEqual([telegram]);
    expect(await agents.appointments.findOne({ _id: owner._id, "customer.channel": "sip" })).toBeNull();
    await expect(agents.appointments.insertOne({ ...sip, _id: new ObjectId() })).rejects.toMatchObject({ code: 11000 });
    await expect(agents.appointments.insertOne({ ...telegram, _id: new ObjectId(), requestIds: ["another-request"] }))
      .rejects.toMatchObject({ code: 11000, keyPattern: activeBookingKey });
    await expect(agents.appointments.insertOne({ ...telegram, _id: new ObjectId(), state: "declined" }))
      .rejects.toMatchObject({ code: 11000, keyPattern: inboundBookingKey });
    const anotherListing = { ...telegram, _id: new ObjectId(), listingId: new ObjectId() };
    await agents.appointments.insertOne(anotherListing);
    expect(await agents.appointments.findOne({ _id: anotherListing._id })).toEqual(anotherListing);

    const ownerMonthKey = { ownerId: 1, startsAt: 1 } as const;
    const ownerRequestKey = { ownerId: 1, sourceRoom: 1, propertyId: 1, startsAt: 1 } as const;
    // Bot rows all lack the four fields in the snapshot's unique owner index.
    await expect(appointments.createIndex(ownerRequestKey, { unique: true })).rejects.toMatchObject({ code: 11000 });
    const legacySharedAppointments = db.collection("legacySharedAppointments");
    await legacySharedAppointments.insertMany([owner, otherOwner]);
    await legacySharedAppointments.createIndex(ownerRequestKey, { unique: true });
    await legacySharedAppointments.insertOne(sip);
    await expect(legacySharedAppointments.insertOne(telegram))
      .rejects.toMatchObject({ code: 11000, keyPattern: ownerRequestKey });

    const ownerAppointments = db.collection<typeof owner>("ownerAppointments");
    await ownerAppointments.insertMany([owner, otherOwner]);
    await ownerAppointments.createIndex(ownerMonthKey);
    await ownerAppointments.createIndex(ownerRequestKey, { unique: true });
    expect(await ownerAppointments.find({ ownerId, startsAt: { $gte: start, $lt: end } })
      .hint(ownerMonthKey).sort({ startsAt: 1, _id: 1 }).toArray()).toEqual([owner]);
    expect(await ownerAppointments.findOne({ ownerId, sourceRoom: owner.sourceRoom, propertyId: owner.propertyId, startsAt },
      { hint: ownerRequestKey })).toEqual(owner);
    await expect(ownerAppointments.insertOne({ ...owner, _id: new ObjectId() })).rejects.toMatchObject({ code: 11000 });

    const anotherRoom = { ...sip, _id: new ObjectId(), customer: { ...sip.customer, chatId: "other-room" } };
    await agents.appointments.insertOne(anotherRoom);
    expect(await agents.appointments.findOne({ _id: anotherRoom._id })).toEqual(anotherRoom);
    expect(await appointments.findOne({ _id: owner._id })).toEqual(owner);
    expect(await appointments.findOne({ _id: otherOwner._id })).toEqual(otherOwner);
  });
});
