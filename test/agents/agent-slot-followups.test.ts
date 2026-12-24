import Fastify from 'fastify';
import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { confirmListings, createAgentsStore, fixtureBot, fixtureDataset, fixtureDir, provideFixturePhoto } from './helpers.ts';
import { decideReschedule, requestReschedule, transitionAppointment } from '../../src/agents/appointments.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { purgeCustomer } from '../../src/agents/purge.ts';
import { ensureAgentsIndexes, type AgentsStore, type AppointmentDoc, type AppointmentState } from '../../src/agents/types.ts';
import { propertyVoiceRoutes } from '../../src/properties/voice-api.ts';
import { PROPERTY_VOICE_PATH } from '../../src/properties/voice-config.ts';
import { propertyInstructions } from '../../src/voice/property-tools.ts';

/** #92: follow-ups to the #88 agent slot hold. Synthetic data only; nothing is sent. */
const TZ = 'Asia/Dubai';
const now = () => new Date('2026-12-03T08:00:00Z');
const at = (hhmm: string) => new Date(`2026-12-10T${hhmm}:00Z`);
const slot = at('14:30');

async function viewing(store: AgentsStore, botId: ObjectId, chatId: string, state: AppointmentState = 'requested', when = slot, listingId = new ObjectId()) {
  const doc: AppointmentDoc = {
    botId, listingId, listingSummary: `Studio for ${chatId}`, customer: { channel: 'telegram', chatId, name: null },
    scheduledFor: when, state, agentNotifiedAt: null, locationPromptMessageId: null, createdAt: now(), decidedAt: null, locationSharedAt: null,
  };
  return (await store.appointments.insertOne(doc)).insertedId;
}

/** An engine whose LLM books `listing` at the given Dubai wall-clock time and records the tool result. */
function booker(store: AgentsStore, botId: ObjectId) {
  const results: Array<Record<string, unknown>> = [];
  let args = {};
  const engine = createEngine({ store, defaultTimezone: TZ, now, llm: async (r) => {
    const tool = r.messages.find((m) => m.role === 'tool');
    if (tool) { results.push(JSON.parse(tool.content as string)); return { text: 'Done.', toolCalls: [] }; }
    return { text: null, toolCalls: [{ id: 'call-1', name: 'book_appointment', arguments: JSON.stringify(args) }] };
  } });
  return {
    results,
    async book(chatId: string, listingId: ObjectId, time: string) {
      args = { listing_id: String(listingId), date: '2026-12-10', time };
      await confirmListings(store, botId, 'telegram', chatId, listingId);
      await engine.handleMessage({ botId, channel: 'telegram', chatId, text: `Viewing at ${time}`, requestId: `req-${chatId}-${time}` });
      return results.at(-1)!;
    },
  };
}

describe('Agent slot hold follow-ups (#92)', () => {
  const database = useMemoryMongo({ replicaSet: true });

  describe('1. a viewing holds its whole 30-minute window', () => {
    it('refuses to confirm a viewing that starts inside a held window, and allows the adjacent one', async () => {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const bot = await fixtureBot(store, null, 77);
      const held = await viewing(store, bot._id, 'c1');
      const inside = await viewing(store, bot._id, 'c2', 'requested', at('14:45'));
      const before = await viewing(store, bot._id, 'c3', 'requested', at('14:01'));
      const adjacentAfter = await viewing(store, bot._id, 'c4', 'requested', at('15:00'));
      const adjacentBefore = await viewing(store, bot._id, 'c5', 'requested', at('14:00'));
      expect((await transitionAppointment(store, held, 'confirmed', {}, now)).ok).toBe(true);
      expect(await transitionAppointment(store, inside, 'confirmed', {}, now)).toEqual({ ok: false, reason: 'slot-taken', current: 'requested' });
      expect(await transitionAppointment(store, before, 'confirmed', {}, now)).toEqual({ ok: false, reason: 'slot-taken', current: 'requested' });
      expect((await transitionAppointment(store, adjacentAfter, 'confirmed', {}, now)).ok).toBe(true);
      expect((await transitionAppointment(store, adjacentBefore, 'confirmed', {}, now)).ok).toBe(true);
    });

    it('lets only one of two racing confirmations at overlapping times win', async () => {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const bot = await fixtureBot(store, null, 77);
      for (let round = 0; round < 5; round++) {
        await store.appointments.deleteMany({});
        const a = await viewing(store, bot._id, 'c1', 'requested', at('14:30'));
        const b = await viewing(store, bot._id, 'c2', 'requested', at('14:45'));
        const results = await Promise.all([
          transitionAppointment(store, a, 'confirmed', {}, now),
          transitionAppointment(store, b, 'confirmed', {}, now),
        ]);
        expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
        expect(results.find((r) => !r.ok)).toMatchObject({ ok: false, reason: 'slot-taken' });
      }
    });

    it('refuses a new booking and a reschedule that overlap a held window', async () => {
      const f = await fixtureDir();
      try {
        const store = createAgentsStore(database().db);
        await ensureAgentsIndexes(store);
        await provideFixturePhoto(f.dir);
        const dataset = await fixtureDataset(store, f.dir);
        const [first, second] = await store.rows.find({ datasetId: dataset._id }).sort({ index: 1 }).toArray();
        const bot = await fixtureBot(store, dataset._id, 77);
        const b = booker(store, bot._id);
        // 18:30 Dubai is 14:30Z.
        expect(await b.book('c1', first!._id, '18:30')).toMatchObject({ ok: true, status: 'requested' });
        const holder = (await store.appointments.findOne({ 'customer.chatId': 'c1' }))!;
        expect((await transitionAppointment(store, holder._id, 'confirmed', {}, now)).ok).toBe(true);
        expect(await b.book('c2', second!._id, '18:45')).toMatchObject({ ok: false, slotTaken: true, error: expect.stringMatching(/another time/) });
        expect(await store.appointments.countDocuments({ 'customer.chatId': 'c2' })).toBe(0);
        expect(await b.book('c2', second!._id, '19:00')).toMatchObject({ ok: true, status: 'requested' });
        // Moving a confirmed viewing into the held window is refused at request and at acceptance.
        const mover = (await store.appointments.findOne({ 'customer.chatId': 'c2' }))!;
        expect((await transitionAppointment(store, mover._id, 'confirmed', {}, now)).ok).toBe(true);
        const asked = await requestReschedule(store, mover._id, at('14:50'));
        const token = asked.ok ? asked.appointment.rescheduleToken! : '';
        expect(await decideReschedule(store, mover._id, token, true, now)).toEqual({ ok: false, reason: 'slot-taken', current: 'reschedule-requested' });
        // A viewing can move within its own window.
        const own = await requestReschedule(store, holder._id, at('14:20'));
        expect((await decideReschedule(store, holder._id, own.ok ? own.appointment.rescheduleToken! : '', true, now)).ok).toBe(true);
      } finally { await f.cleanup(); }
    });
  });

  describe('2. phone booking checks held slots', () => {
    it('refuses a SIP request in a held window and asks for another time; a free time still books', async () => {
      const f = await fixtureDir();
      const app = Fastify({ logger: false });
      try {
        const store = createAgentsStore(database().db);
        await ensureAgentsIndexes(store);
        await provideFixturePhoto(f.dir);
        const dataset = await fixtureDataset(store, f.dir);
        const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
        const bot = await fixtureBot(store, dataset._id, 77);
        const held = await viewing(store, bot._id, 'c1', 'requested', slot, listing._id);
        expect((await transitionAppointment(store, held, 'confirmed', {}, now)).ok).toBe(true);
        const secret = 'synthetic_shared_secret_for_slot_test';
        await app.register(propertyVoiceRoutes, { config: { botId: String(bot._id), secret }, store, defaultTimezone: TZ, now });
        const request = (startsAt: string) => app.inject({
          method: 'POST', url: PROPERTY_VOICE_PATH, headers: { authorization: `Bearer ${secret}` },
          payload: { room: 'property-viewing-synthetic-call', action: 'request_viewing', propertyId: String(listing._id), customer: 'Synthetic Caller', startsAt },
        });
        for (const startsAt of ['2026-12-10T18:30:00+04:00', '2026-12-10T18:45:00+04:00']) {
          const refused = await request(startsAt);
          expect(refused.statusCode).toBe(422);
          expect(refused.json()).toEqual({ error: 'slot_taken', message: expect.stringMatching(/another time/) });
        }
        expect(await store.appointments.countDocuments({ 'customer.channel': 'sip' })).toBe(0);
        const booked = await request('2026-12-10T19:00:00+04:00');
        expect(booked.statusCode).toBe(200);
        expect(booked.json()).toMatchObject({ status: 'requested', startsAt: '2026-12-10T15:00:00.000Z' });
        expect(propertyInstructions(null)).toMatch(/slot_taken[^.]*another time/);
      } finally { await app.close(); await f.cleanup(); }
    });
  });

  describe('3. purge releases the slot', () => {
    it('clears the hold of a purged confirmed viewing so another viewing can take the slot', async () => {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const bot = await fixtureBot(store, null, 77);
      const purged = await viewing(store, bot._id, 'erase-me');
      const legacy = await viewing(store, bot._id, 'erase-me-too', 'confirmed', at('16:00'));
      expect((await transitionAppointment(store, purged, 'confirmed', {}, now)).ok).toBe(true);
      expect((await store.appointments.findOne({ _id: purged }))!.heldSlot).toEqual(slot);
      await purgeCustomer(store, { channel: 'telegram', chatId: 'erase-me' }, { actor: { kind: 'system' }, now });
      await purgeCustomer(store, { channel: 'telegram', chatId: 'erase-me-too' }, { actor: { kind: 'system' }, now });
      const after = (await store.appointments.findOne({ _id: purged }))!;
      expect(after.state).toBe('confirmed');
      expect(after.heldSlot ?? null).toBeNull();
      expect(after.heldMinutes ?? null).toBeNull();
      const next = await viewing(store, bot._id, 'c2', 'requested', at('14:45'));
      expect((await transitionAppointment(store, next, 'confirmed', {}, now)).ok).toBe(true);
      // A purged viewing confirmed before #88 (no heldSlot) no longer holds its time either.
      const afterLegacy = await viewing(store, bot._id, 'c3', 'requested', at('16:00'));
      expect((await transitionAppointment(store, afterLegacy, 'confirmed', {}, now)).ok).toBe(true);
      expect((await store.appointments.findOne({ _id: legacy }))!.state).toBe('confirmed');
    });
  });

  describe('4. legacy double-confirmed rows', () => {
    it("answers a Customer's own repeat as a repeat even when another Customer's legacy row holds the same slot", async () => {
      const f = await fixtureDir();
      try {
        const store = createAgentsStore(database().db);
        await provideFixturePhoto(f.dir);
        const dataset = await fixtureDataset(store, f.dir);
        const [listing, other] = await store.rows.find({ datasetId: dataset._id }).sort({ index: 1 }).toArray();
        const bot = await fixtureBot(store, dataset._id, 77);
        // Two viewings confirmed at 18:30 Dubai before #88; the other Customer's row is inserted first.
        await viewing(store, bot._id, 'someone-else', 'confirmed', slot, other!._id);
        const mine = await viewing(store, bot._id, 'me', 'confirmed', slot, listing!._id);
        await ensureAgentsIndexes(store);
        const b = booker(store, bot._id);
        expect(await b.book('me', listing!._id, '18:30')).toEqual({ ok: true, status: 'confirmed', note: 'This request already exists.' });
        expect(await store.appointments.countDocuments({ 'customer.chatId': 'me' })).toBe(1);
        expect((await store.appointments.findOne({ 'customer.chatId': 'me' }))!._id.equals(mine)).toBe(true);
        // A third Customer is still refused.
        expect(await b.book('third', listing!._id, '18:30')).toMatchObject({ ok: false, slotTaken: true });
      } finally { await f.cleanup(); }
    });
  });

  describe('5. startup releases holds on viewings purged before #92', () => {
    it('unsets heldSlot and heldMinutes on purged rows so their instant can be confirmed again, and keeps live holds', async () => {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const bot = await fixtureBot(store, null, 77);
      // Purged while #90 was live: de-identified, still confirmed, heldSlot kept. A #92-era row can also carry heldMinutes.
      const stale = await viewing(store, bot._id, 'purged:a', 'confirmed', slot);
      await store.appointments.updateOne({ _id: stale }, { $set: { heldSlot: slot, purgedAt: now(), 'customer.channel': 'purged' } });
      const staleWindow = await viewing(store, bot._id, 'purged:b', 'confirmed', at('16:00'));
      await store.appointments.updateOne({ _id: staleWindow }, { $set: { heldSlot: at('16:00'), heldMinutes: [at('16:00'), at('16:01')], purgedAt: now(), 'customer.channel': 'purged' } });
      const live = await viewing(store, bot._id, 'c-live', 'requested', at('18:00'));
      expect((await transitionAppointment(store, live, 'confirmed', {}, now)).ok).toBe(true);
      // Without the cleanup the unique index refuses a confirm at that instant although no visible viewing holds it.
      const blocked = await viewing(store, bot._id, 'c1', 'requested', slot);
      expect(await transitionAppointment(store, blocked, 'confirmed', {}, now)).toMatchObject({ ok: false, reason: 'slot-taken' });

      await ensureAgentsIndexes(store);
      for (const id of [stale, staleWindow]) {
        const row = (await store.appointments.findOne({ _id: id }))!;
        expect(row).not.toHaveProperty('heldSlot');
        expect(row).not.toHaveProperty('heldMinutes');
        expect(row.state).toBe('confirmed');
      }
      expect((await store.appointments.findOne({ _id: live }))).toMatchObject({ heldSlot: at('18:00'), heldMinutes: expect.arrayContaining([at('18:00')]) });
      expect((await transitionAppointment(store, blocked, 'confirmed', {}, now)).ok).toBe(true);
      const windowed = await viewing(store, bot._id, 'c2', 'requested', at('16:00'));
      expect((await transitionAppointment(store, windowed, 'confirmed', {}, now)).ok).toBe(true);
      // Running it again changes nothing.
      await expect(ensureAgentsIndexes(store)).resolves.toBeUndefined();
    });
  });
});
