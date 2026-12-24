import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureBot } from './helpers.ts';
import { decideReschedule, requestReschedule, transitionAppointment } from '../../src/agents/appointments.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { ensureAgentsIndexes, type AgentsStore, type AppointmentDoc, type AppointmentState } from '../../src/agents/types.ts';

/** #88: a Property Agent's slot holds at most one confirmed viewing. Synthetic data only; nothing is sent. */
const now = () => new Date('2026-12-03T08:00:00Z');
const slot = new Date('2026-12-10T14:30:00Z');
const later = new Date('2026-12-10T15:00:00Z');

async function viewing(store: AgentsStore, botId: ObjectId, chatId: string, state: AppointmentState = 'requested', at = slot) {
  const doc: AppointmentDoc = {
    botId, listingId: new ObjectId(), listingSummary: `Studio for ${chatId}`, customer: { channel: 'telegram', chatId, name: null },
    scheduledFor: at, state, agentNotifiedAt: null, locationPromptMessageId: null, createdAt: now(), decidedAt: null, locationSharedAt: null,
  };
  return (await store.appointments.insertOne(doc)).insertedId;
}

describe('One confirmed viewing per agent slot (#88)', () => {
  const database = useMemoryMongo({ replicaSet: true });

  it('refuses to confirm a second viewing of the same agent at the same time and leaves it requested', async () => {
    const store = createAgentsStore(database().db);
    await ensureAgentsIndexes(store);
    const bot = await fixtureBot(store, null, 77);
    const first = await viewing(store, bot._id, 'c1');
    const second = await viewing(store, bot._id, 'c2');
    const free = await viewing(store, bot._id, 'c3', 'requested', later);
    const otherBot = await fixtureBot(store, null, 78);
    const elsewhere = await viewing(store, otherBot._id, 'c4');

    expect((await transitionAppointment(store, first, 'confirmed', {}, now)).ok).toBe(true);
    expect(await transitionAppointment(store, second, 'confirmed', {}, now)).toEqual({ ok: false, reason: 'slot-taken', current: 'requested' });
    expect((await store.appointments.findOne({ _id: second }))!.state).toBe('requested');
    // The loser can still be declined; another time and another agent are unaffected.
    expect((await transitionAppointment(store, second, 'declined', {}, now)).ok).toBe(true);
    expect((await transitionAppointment(store, free, 'confirmed', {}, now)).ok).toBe(true);
    expect((await transitionAppointment(store, elsewhere, 'confirmed', {}, now)).ok).toBe(true);
    expect((await store.appointments.findOne({ _id: first }))!.heldSlot).toEqual(slot);
  });

  it('counts a viewing confirmed before #88 (no heldSlot), and still starts when such rows are double-confirmed', async () => {
    const store = createAgentsStore(database().db);
    const bot = await fixtureBot(store, null, 77);
    await viewing(store, bot._id, 'legacy-1', 'location-shared');
    await viewing(store, bot._id, 'legacy-2', 'confirmed');
    await expect(ensureAgentsIndexes(store)).resolves.toBeUndefined();
    const fresh = await viewing(store, bot._id, 'c1');
    expect(await transitionAppointment(store, fresh, 'confirmed', {}, now)).toEqual({ ok: false, reason: 'slot-taken', current: 'requested' });
  });

  it('refuses to accept a reschedule into a held slot; declining it still works', async () => {
    const store = createAgentsStore(database().db);
    await ensureAgentsIndexes(store);
    const bot = await fixtureBot(store, null, 77);
    const holder = await viewing(store, bot._id, 'c1', 'requested', later);
    const moving = await viewing(store, bot._id, 'c2');
    expect((await transitionAppointment(store, holder, 'confirmed', {}, now)).ok).toBe(true);
    expect((await transitionAppointment(store, moving, 'confirmed', {}, now)).ok).toBe(true);
    const asked = await requestReschedule(store, moving, later);
    const token = asked.ok ? asked.appointment.rescheduleToken! : '';
    expect(await decideReschedule(store, moving, token, true, now)).toEqual({ ok: false, reason: 'slot-taken', current: 'reschedule-requested' });
    expect((await store.appointments.findOne({ _id: moving }))).toMatchObject({ state: 'reschedule-requested', scheduledFor: slot });
    const kept = await decideReschedule(store, moving, token, false, now);
    expect(kept.ok && kept.appointment.scheduledFor).toEqual(slot);
    // The slot it held stays held; a free time can be accepted and moves the hold with it.
    const third = await viewing(store, bot._id, 'c3');
    expect((await transitionAppointment(store, third, 'confirmed', {}, now)).ok).toBe(false);
    const free = new Date('2026-12-10T16:00:00Z');
    const again = await requestReschedule(store, moving, free);
    const moved = await decideReschedule(store, moving, again.ok ? again.appointment.rescheduleToken! : '', true, now);
    expect(moved.ok && moved.appointment.heldSlot).toEqual(free);
  });

  it('tells the Customer to pick another time when a reschedule asks for a held slot', async () => {
    const store = createAgentsStore(database().db);
    await ensureAgentsIndexes(store);
    const bot = await fixtureBot(store, null, 77);
    const holder = await viewing(store, bot._id, 'c1', 'requested', later);
    const mine = await viewing(store, bot._id, 'c2');
    await transitionAppointment(store, holder, 'confirmed', {}, now);
    await transitionAppointment(store, mine, 'confirmed', {}, now);
    const results: Array<Record<string, unknown>> = [];
    const engine = createEngine({ store, defaultTimezone: 'Asia/Dubai', now, llm: async (r) => {
      const tool = r.messages.find((m) => m.role === 'tool');
      if (tool) { results.push(JSON.parse(tool.content as string)); return { text: 'Please pick another time.', toolCalls: [] }; }
      return { text: null, toolCalls: [{ id: 'call-1', name: 'request_reschedule', arguments: JSON.stringify({ appointment_id: String(mine), date: '2026-12-10', time: '19:00' }) }] };
    } });
    await engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId: 'c2', text: 'Move my viewing to 19:00', requestId: 'req-1' });
    expect(results).toEqual([expect.objectContaining({ ok: false, slotTaken: true, error: expect.stringMatching(/another time/) })]);
    expect((await store.appointments.findOne({ _id: mine }))!.state).toBe('confirmed');
  });
});
