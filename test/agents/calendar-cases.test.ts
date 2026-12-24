import { ObjectId } from 'mongodb';
import { afterAll, describe, expect, it } from 'vitest';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { confirmListings, createAgentsStore, fixtureBot, fixtureDataset, fixtureDir, provideFixturePhoto } from './helpers.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { decideReschedule, requestReschedule, transitionAppointment } from '../../src/agents/appointments.ts';
import { renderAppointmentIcs } from '../../src/agents/ics.ts';
import { APPOINTMENT_STATES, DELIVERY_KINDS, RESCHEDULE_DELIVERY_KINDS, ensureAgentsIndexes, type AgentsStore } from '../../src/agents/types.ts';
import { wallClockToInstant } from '../../src/time.ts';

/**
 * Replays the synthetic calendar cases K1–K5 from docs/market/viewing-calendar.md (#73) against the real
 * booking (engine), decision (transitionAppointment) and reschedule code. Nothing is sent: no Telegram,
 * email or calendar provider is touched. Each case records "pass" or "gap"; the final test pins the table.
 */
const TZ = 'Asia/Dubai';
const now = () => new Date('2026-12-03T08:00:00Z');
const slot = wallClockToInstant('2026-12-10', '18:30', TZ); // 14:30Z
const later = wallClockToInstant('2026-12-10', '19:00', TZ);
const stamp = now();
const call = (args: object) => ({ id: 'call-1', name: 'book_appointment', arguments: JSON.stringify(args) });
const results: Record<string, { outcome: 'pass' | 'gap'; note: string }> = {};
const record = (id: string, outcome: 'pass' | 'gap', note: string) => { results[id] = { outcome, note }; };
const ics = (text: string) => Object.fromEntries(text.replace(/\r\n /g, '').split('\r\n').filter(Boolean)
  .map((line) => { const i = line.indexOf(':'); return [line.slice(0, i), line.slice(i + 1)]; }));

describe('Viewing calendar cases K1–K5 (synthetic)', () => {
  const database = useMemoryMongo({ replicaSet: true });

  /** One bot whose Property Agent (A1, synthetic Telegram ID 77) owns every viewing, and the engine that books them. */
  async function world(store: AgentsStore, dir: string) {
    await provideFixturePhoto(dir);
    const dataset = await fixtureDataset(store, dir);
    const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
    const bot = await fixtureBot(store, dataset._id, 77);
    let booking = listing._id;
    const toolResults: Array<Record<string, unknown>> = [];
    const engine = createEngine({ store, defaultTimezone: TZ, now, llm: async (r) => {
      const tool = r.messages.find((m) => m.role === 'tool');
      if (!tool) return { text: null, toolCalls: [call({ listing_id: String(booking), date: '2026-12-10', time: '18:30' })] };
      toolResults.push(JSON.parse(tool.content as string));
      return { text: 'Waiting for the Property Agent.', toolCalls: [] };
    } });
    const book = async (chatId: string, listingId = listing._id) => {
      booking = listingId;
      await confirmListings(store, bot._id, 'telegram', chatId, listingId);
      await engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId, text: 'Viewing on 10 Dec at 18:30', requestId: `req-${chatId}` });
      return (await store.appointments.findOne({ botId: bot._id, 'customer.chatId': chatId }))!;
    };
    return { bot, listing, book, toolResults, rows: () => store.rows.find({ datasetId: dataset._id }).toArray() };
  }

  it('K1 double booking: one Customer wins agent A1 at 18:30, the other stays pending for another time (pass)', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const { book, rows, toolResults } = await world(store, f.dir);
      const first = await book('customer-1');
      const second = await book('customer-2');
      expect(first.scheduledFor).toEqual(slot);
      expect(second.scheduledFor).toEqual(slot);
      expect(second._id.equals(first._id)).toBe(false);
      // Both requests look free and arrive together; exactly one wins the agent's slot.
      const [a, b] = await Promise.all([
        transitionAppointment(store, first._id, 'confirmed', {}, now),
        transitionAppointment(store, second._id, 'confirmed', {}, now),
      ]);
      expect([a.ok, b.ok].sort()).toEqual([false, true]);
      const lost = a.ok ? b : a;
      expect(lost).toEqual({ ok: false, reason: 'slot-taken', current: 'requested' });
      const winner = a.ok ? first : second;
      const loser = a.ok ? second : first;
      expect((await store.appointments.findOne({ _id: loser._id }))!.state).toBe('requested');
      // A different Listing, same agent, same slot: the request is refused and another time offered.
      const other = (await rows()).find((row) => !row._id.equals(winner.listingId))!;
      expect(await book('customer-3', other._id)).toBeNull();
      expect(toolResults.at(-1)).toMatchObject({ ok: false, slotTaken: true });
      expect(String(toolResults.at(-1)!.error)).toMatch(/another time/i);
      expect(await store.appointments.countDocuments({ scheduledFor: slot, state: 'confirmed' })).toBe(1);
      // The pending loser can still be declined, which leaves the winner untouched.
      expect((await transitionAppointment(store, loser._id, 'declined', {}, now)).ok).toBe(true);
      // The same Customer re-requesting the same Listing and slot still returns the original Appointment.
      expect((await book('customer-1'))._id.equals(first._id)).toBe(true);
      record('K1', 'pass', 'Only one viewing per agent and slot is confirmed; a racing confirmation is refused and stays pending, and a new request for a held slot is refused with another time offered.');
    } finally { await f.cleanup(); }
  });

  it('K2 cancel before reminder: no cancellation state and no viewing reminder exist (gap); ICS can express it', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const { book } = await world(store, f.dir);
      const booked = await book('customer-1');
      const confirmed = await transitionAppointment(store, booked._id, 'confirmed', {}, now);
      expect(confirmed.ok).toBe(true);
      expect(APPOINTMENT_STATES).not.toContain('cancelled');
      expect(await transitionAppointment(store, booked._id, 'declined', {}, now)).toEqual({ ok: false, reason: 'invalid', current: 'confirmed' });
      expect([...DELIVERY_KINDS, ...RESCHEDULE_DELIVERY_KINDS].some((kind) => /remind/i.test(kind))).toBe(false);
      const saved = (await store.appointments.findOne({ _id: booked._id }))!;
      expect(Object.keys(saved.delivery ?? {}).some((kind) => /remind/i.test(kind))).toBe(false);
      // The renderer can already describe the cancellation once a cancel path exists.
      const live = ics(renderAppointmentIcs(saved, { stamp }));
      const cancelled = ics(renderAppointmentIcs(saved, { stamp, cancelled: true }));
      expect(cancelled).toMatchObject({ UID: live.UID, STATUS: 'CANCELLED', METHOD: 'CANCEL', SEQUENCE: '1' });
      record('K2', 'gap', 'A confirmed viewing cannot be cancelled (no state or transition) and there is no viewing reminder to cancel. ICS cancellation renders.');
    } finally { await f.cleanup(); }
  });

  it('K3 reschedule: moves to 19:00 with the same identity and ignores the stale update (pass, reminder part n/a)', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const { book } = await world(store, f.dir);
      const booked = await book('customer-1');
      await transitionAppointment(store, booked._id, 'confirmed', {}, now);
      const before = ics(renderAppointmentIcs((await store.appointments.findOne({ _id: booked._id }))!, { stamp }));

      // An earlier request (19:30) is declined; its button is the "old update".
      const old = await requestReschedule(store, booked._id, wallClockToInstant('2026-12-10', '19:30', TZ));
      expect(old.ok).toBe(true);
      const oldToken = old.ok ? old.appointment.rescheduleToken! : '';
      expect((await decideReschedule(store, booked._id, oldToken, false, now)).ok).toBe(true);

      const current = await requestReschedule(store, booked._id, later);
      const token = current.ok ? current.appointment.rescheduleToken! : '';
      expect(token).not.toBe(oldToken);
      const moved = await decideReschedule(store, booked._id, token, true, now);
      expect(moved.ok).toBe(true);
      // The stale button delivered after the move changes nothing.
      expect(await decideReschedule(store, booked._id, oldToken, true, now)).toEqual({ ok: false, reason: 'invalid', current: 'confirmed' });

      const after = (await store.appointments.findOne({ _id: booked._id }))!;
      expect(after).toMatchObject({ state: 'confirmed', scheduledFor: later, requestedAt: null, rescheduleToken: null });
      expect(after.timeHistory?.map((h) => h.accepted)).toEqual([false, true]);
      expect(await store.appointments.countDocuments({ botId: booked.botId, 'customer.chatId': 'customer-1' })).toBe(1);
      const event = ics(renderAppointmentIcs(after, { stamp }));
      expect(event).toMatchObject({ UID: before.UID, SEQUENCE: '1', 'DTSTART;TZID=Asia/Dubai': '20261210T190000' });
      expect(before.SEQUENCE).toBe('0');
      // The move released 18:30, so another Customer can book it (see K1).
      const next = await book('customer-2');
      expect(next.scheduledFor).toEqual(slot);
      record('K3', 'pass', 'Same Appointment moves to 19:00, stale decision ignored, ICS keeps UID and bumps SEQUENCE. No reminder to suppress and no calendar write to retry.');
    } finally { await f.cleanup(); }
  });

  it('K4 reminder: no viewing reminder job exists, so nothing sends and nothing is recorded as suppressed (gap)', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const { book } = await world(store, f.dir);
      const booked = await book('customer-1');
      await transitionAppointment(store, booked._id, 'confirmed', {}, now);
      const saved = (await store.appointments.findOne({ _id: booked._id }))!;
      // Delivery is tracked only for the request, decision and location notices.
      expect(Object.keys(saved.delivery ?? {}).sort()).toEqual([...DELIVERY_KINDS].sort());
      expect(Object.keys(saved).some((key) => /remind|consent|template/i.test(key))).toBe(false);
      record('K4', 'gap', 'Zero sends because no viewing reminder exists; there is no suppression record keyed by viewing, revision and reminder type, and no consent or template check.');
    } finally { await f.cleanup(); }
  });

  it('K5 calendar link: ICS pins 18:30 Dubai to 14:30Z and withholds location; no link to expire or restrict (gap)', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const { book } = await world(store, f.dir);
      const booked = await book('customer-1');
      await transitionAppointment(store, booked._id, 'confirmed', {}, now);
      await store.appointments.updateOne({ _id: booked._id }, { $set: { pendingLocation: { latitude: 25.08, longitude: 55.14, token: 'synthetic' } } });
      const event = ics(renderAppointmentIcs((await store.appointments.findOne({ _id: booked._id }))!, { stamp }));
      expect(event['DTSTART;TZID=Asia/Dubai']).toBe('20261210T183000');
      expect(event.TZOFFSETTO).toBe('+0400');
      expect(slot.toISOString()).toBe('2026-12-10T14:30:00.000Z');
      expect(Object.keys(event).some((key) => /^(LOCATION|GEO|ATTENDEE|URL)/.test(key))).toBe(false);
      expect(JSON.stringify(event)).not.toMatch(/25\.08|55\.14/);
      expect(() => renderAppointmentIcs({ ...booked, _id: new ObjectId(), state: 'requested' }, { stamp })).toThrow();
      record('K5', 'gap', 'ICS time and privacy hold; there is no link, expiry or recipient check because ICS is not served to anyone yet.');
    } finally { await f.cleanup(); }
  });

  afterAll(() => {
    // The table appended to viewing-calendar.md. A change here means the doc must change too.
    if (Object.keys(results).length < 5) return; // A filtered run checks only its own case.
    expect(Object.fromEntries(Object.entries(results).map(([id, r]) => [id, r.outcome]))).toEqual({ K1: 'pass', K2: 'gap', K3: 'pass', K4: 'gap', K5: 'gap' });
  });
});
