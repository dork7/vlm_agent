import { describe, expect, it, vi } from 'vitest';
import { Bot } from 'grammy';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureBot, fixtureDir } from './helpers.ts';
import { createBotManager, installHandlers, notifyPropertyAgent, sendListingCards } from '../../src/agents/telegram.ts';
import { decideReschedule, requestReschedule } from '../../src/agents/appointments.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { importDataset } from '../../src/agents/dataset.ts';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fixtureDataset } from './helpers.ts';
import { reconcileDelivery } from '../../src/agents/delivery.ts';
import type { AppointmentDoc, AgentsStore } from '../../src/agents/types.ts';
import { ObjectId } from 'mongodb';

const now = () => new Date('2026-11-28T10:00:00Z');
function fakeTelegram() {
  const bot = new Bot('123456:abcdefghij');
  bot.botInfo = { id: 123456, is_bot: true, first_name: 'Homes', username: 'homes_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as never;
  const calls: Array<{ method: string; payload: any }> = [];
  const failures = new Map<string, number>();
  const skips = new Map<string, number>();
  let next = 100;
  bot.api.config.use(async (prev, method, payload) => {
    calls.push({ method, payload });
    const skip = skips.get(method) ?? 0;
    if (skip > 0) skips.set(method, skip - 1);
    const remaining = failures.get(method) ?? 0;
    if (skip === 0 && remaining > 0) {
      failures.set(method, remaining - 1);
      return { ok: false, error_code: 400, description: `Synthetic ${method} rejection` } as never;
    }
    const p = payload as Record<string, any>;
    if (method === 'sendMessage') return { ok: true, result: { message_id: next++, date: 0, chat: { id: p.chat_id, type: 'private', first_name: 'Test' }, text: p.text } } as never;
    return { ok: true, result: true } as never;
  });
  const message = async (from: number, text: string, id = 1) => bot.handleUpdate({ update_id: ++next, message: { message_id: id, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, from: { id: from, is_bot: false, first_name: 'Test' }, text } } as never);
  const location = async (from: number, replyTo?: number) => bot.handleUpdate({ update_id: ++next, message: { message_id: next + 100, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, from: { id: from, is_bot: false, first_name: 'Test' }, location: { latitude: 25.1, longitude: 55.2 }, ...(replyTo ? { reply_to_message: { message_id: replyTo, date: 0, chat: { id: from, type: 'private' } } } : {}) } } as never);
  const callback = async (from: number, id: ObjectId, answer: 'yes' | 'no') => bot.handleUpdate({ update_id: ++next, callback_query: { id: String(next), from: { id: from, is_bot: false, first_name: 'Test' }, chat_instance: 'a', data: `appt:${id}:${answer}`, message: { message_id: 5, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, text: 'Request' } } } as never);
  const press = async (from: number, data: string) => bot.handleUpdate({ update_id: ++next, callback_query: { id: String(next), from: { id: from, is_bot: false, first_name: 'Test' }, chat_instance: 'a', data, message: { message_id: 6, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, text: 'Check this pin' } } } as never);
  const photo = async (from: number, fileId: string) => bot.handleUpdate({ update_id: ++next, message: { message_id: next + 100, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, from: { id: from, is_bot: false, first_name: 'Test' }, photo: [{ file_id: fileId, file_unique_id: fileId, width: 10, height: 10 }] } } as never);
  return { bot, calls, message, location, callback, press, photo, failNext: (method: string) => failures.set(method, (failures.get(method) ?? 0) + 1), failAfter: (method: string, successfulCalls: number) => { skips.set(method, successfulCalls); failures.set(method, (failures.get(method) ?? 0) + 1); } };
}
/** Taps "Yes, share" under the pin the Property Agent just sent; the Customer gets a pin only after this (ticket 16). */
async function sharePin(tg: ReturnType<typeof fakeTelegram>, store: AgentsStore, from: number, id: ObjectId) {
  const token = (await store.appointments.findOne({ _id: id }))?.pendingLocation?.token ?? '000000000000';
  await tg.press(from, `loc:${id}:${token}:yes`);
}
// Each synthetic viewing gets its own hour: one agent cannot have two confirmed viewings in one slot (#88).
let slots = 0;
async function appointment(store: AgentsStore, botId: ObjectId, chatId: string): Promise<ObjectId> {
  const scheduledFor = new Date(Date.UTC(2026, 11, 1, 12 + (slots++ % 10)));
  const delivery = () => ({ status: 'pending' as const, attempts: 0, lastAttemptAt: null, deliveredAt: null, error: null });
  const doc: AppointmentDoc = { botId, listingId: new ObjectId(), listingSummary: `Studio for ${chatId}`, customer: { channel: 'telegram', chatId, name: null }, scheduledFor, state: 'requested', agentNotifiedAt: null, locationPromptMessageId: null, createdAt: now(), decidedAt: null, locationSharedAt: null, delivery: { agent: delivery(), decision: delivery(), location: delivery() } };
  return (await store.appointments.insertOne(doc)).insertedId;
}
describe('Telegram adapter', () => {
  // Replica set: chat Listings are saved through the Dataset's inventory transaction.
  const database = useMemoryMongo({ replicaSet: true });
  it('uses single-use expiring link codes', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null);
      await store.bots.updateOne({ _id: doc._id }, { $set: { 'propertyAgent.linkCode': 'ABC123', 'propertyAgent.linkCodeExpiresAt': new Date('2026-11-28T10:15:00Z') } });
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: 'hi', listings: [] }) } });
      await tg.message(77, '/link ABC123');
      expect((await store.bots.findOne({ _id: doc._id }))?.propertyAgent.telegramId).toBe(77);
      await tg.message(88, '/link ABC123');
      expect((await store.bots.findOne({ _id: doc._id }))?.propertyAgent.telegramId).toBe(77);
      await store.bots.updateOne({ _id: doc._id }, { $set: { 'propertyAgent.linkCode': 'EXPIRED', 'propertyAgent.linkCodeExpiresAt': new Date('2026-11-28T09:00:00Z') } });
      await tg.message(99, '/link EXPIRED');
      expect((await store.bots.findOne({ _id: doc._id }))?.propertyAgent.telegramId).toBe(77);
    } finally { await f.cleanup(); }
  });
  it('guards callbacks, handles double taps, and relays only the matched confirmed pin', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const first = await appointment(store, doc._id, '101');
      const second = await appointment(store, doc._id, '202');
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await tg.location(77);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(0);
      await tg.callback(88, first, 'yes');
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('requested');
      await tg.callback(77, first, 'yes');
      await tg.callback(77, first, 'yes');
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('confirmed');
      const prompt1 = (await store.appointments.findOne({ _id: first }))?.locationPromptMessageId;
      expect(prompt1).toBeTypeOf('number');
      await tg.callback(77, second, 'yes');
      await tg.location(77);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(0);
      tg.failNext('sendLocation');
      await tg.location(77, prompt1!);
      await sharePin(tg, store, 77, first);
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('confirmed');
      expect((await store.appointments.findOne({ _id: first }))?.delivery?.location).toMatchObject({ status: 'failed', attempts: 1 });
      const agentAcknowledgements = () => tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 77 && c.payload.text.startsWith('Location sent to the customer'));
      expect(agentAcknowledgements()).toHaveLength(0);
      await tg.location(77, prompt1!);
      await sharePin(tg, store, 77, first);
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('location-shared');
      expect((await store.appointments.findOne({ _id: first }))?.delivery?.location).toMatchObject({ status: 'sent', attempts: 2 });
      expect((await store.appointments.findOne({ _id: second }))?.state).toBe('confirmed');
      expect(tg.calls.filter((c) => c.method === 'sendLocation').map((c) => c.payload.chat_id)).toEqual([101, 101]);
      expect(agentAcknowledgements()).toHaveLength(1);
      expect(tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 101).map((c) => c.payload.text)).toEqual([
        expect.stringContaining('is confirmed'), expect.stringContaining('That location is for'),
      ]);
      await tg.callback(77, second, 'no');
      expect((await store.appointments.findOne({ _id: second }))?.state).toBe('confirmed');
    } finally { await f.cleanup(); }
  });
  it('keeps a failed decision notice independent of a successful location notice', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const id = await appointment(store, doc._id, '909');
      const tg = fakeTelegram();
      const manager = createBotManager({ store, datasetDir: f.dir, defaultTimezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) }, createBot: () => tg.bot, launch: async () => {} });
      await manager.start(doc._id);
      tg.failNext('sendMessage');
      await tg.callback(77, id, 'yes');
      await tg.location(77);
      await sharePin(tg, store, 77, id);
      const saved = await store.appointments.findOne({ _id: id });
      expect(saved?.state).toBe('location-shared');
      expect(saved?.delivery).toMatchObject({ decision: { status: 'failed' }, locationNotice: { status: 'sent' } });
      expect(await manager.retryNotification(doc._id, id, 'decision')).toBe('sent');
      expect(tg.calls.at(-1)?.payload.text).toContain('is confirmed');
    } finally { await f.cleanup(); }
  });
  it('holds an ambiguous pin for review and accepts a new pin after verified non-delivery', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const id = await appointment(store, doc._id, '909');
      const tg = fakeTelegram();
      tg.bot.api.config.use(async (prev, method, payload, signal) => {
        if (method === 'sendLocation' && !tg.calls.some((c) => c.method === 'sendLocation')) {
          tg.calls.push({ method, payload });
          throw new Error('Connection closed before a response');
        }
        return prev(method, payload, signal);
      });
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await tg.callback(77, id, 'yes');
      await tg.location(77);
      await sharePin(tg, store, 77, id);
      expect((await store.appointments.findOne({ _id: id }))?.delivery?.location?.status).toBe('needs-review');
      await tg.location(77);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(1);
      expect(await reconcileDelivery(store, doc._id, id, 'location', 'failed', 1, null, now)).toBe(true);
      await tg.location(77);
      await sharePin(tg, store, 77, id);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(2);
      expect((await store.appointments.findOne({ _id: id }))?.state).toBe('location-shared');
    } finally { await f.cleanup(); }
  });
  it('finishes a verified location after an acknowledgement could not be written', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const id = await appointment(store, doc._id, '909');
      const tg = fakeTelegram();
      let clock = now();
      const currentTime = () => clock;
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now: currentTime, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await tg.callback(77, id, 'yes');
      await tg.location(77);
      const write = vi.spyOn(store.appointments, 'updateOne').mockRejectedValueOnce(new Error('Database unavailable after Telegram acknowledged the pin'));
      try { await sharePin(tg, store, 77, id); } finally { write.mockRestore(); }
      expect((await store.appointments.findOne({ _id: id }))?.delivery?.location?.status).toBe('sending');

      expect(await reconcileDelivery(store, doc._id, id, 'location', 'sent', 1, null, currentTime)).toBe(false);
      clock = new Date(clock.getTime() + 16 * 60_000);
      await tg.location(77);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(1);
      expect(await reconcileDelivery(store, doc._id, id, 'location', 'sent', 1, null, currentTime)).toBe(true);
      await tg.location(77);
      await sharePin(tg, store, 77, id);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(1);
      expect((await store.appointments.findOne({ _id: id }))?.state).toBe('location-shared');
      expect(tg.calls.some((c) => c.method === 'sendMessage' && c.payload.chat_id === 909 && c.payload.text.startsWith('That location is for'))).toBe(true);
    } finally { await f.cleanup(); }
  });
  it('does not let this bot confirm another bot\'s appointment', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const botA = await fixtureBot(store, null, 77);
      const botB = await fixtureBot(store, null, 77);
      const foreign = await appointment(store, botB._id, '202');
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: botA._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await tg.callback(77, foreign, 'yes');
      expect((await store.appointments.findOne({ _id: foreign }))?.state).toBe('requested');
      expect(tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 202)).toHaveLength(0);
    } finally { await f.cleanup(); }
  });
  it('falls back to text when listing image is missing', async () => {
    const f = await fixtureDir();
    try {
      const tg = fakeTelegram();
      await sendListingCards(tg.bot.api, 101, [{ id: 'x', location: 'Marina', unitType: 'studio', price: 4000, priceText: 'AED 4,000', payment: 'monthly', images: ['images/gone.jpg'], data: {} }], f.dir);
      expect(tg.calls.filter((c) => c.method === 'sendPhoto')).toHaveLength(0);
      expect(tg.calls.find((c) => c.method === 'sendMessage')?.payload.text).toContain('AED 4,000');
    } finally { await f.cleanup(); }
  });
  it('reports a bad token as error without throwing', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null);
      const manager = createBotManager({ store, datasetDir: f.dir, defaultTimezone: 'UTC', engine: { handleMessage: async () => ({ text: '', listings: [] }) }, createBot: () => fakeTelegram().bot, launch: async () => { throw new Error('401 Unauthorized'); } });
      expect(await manager.start(doc._id)).toMatchObject({ state: 'error', error: 'Telegram rejected this token.' });
      expect((await store.bots.findOne({ _id: doc._id }))?.enabled).toBe(false);
    } finally { await f.cleanup(); }
  });
  it('persists failed notices, retries safely and keeps the appointment decision intact', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const appointmentId = await appointment(store, doc._id, '909');
      const tg = fakeTelegram();
      tg.failNext('sendMessage');
      const manager = createBotManager({ store, datasetDir: f.dir, defaultTimezone: 'UTC', engine: { handleMessage: async () => ({ text: '', listings: [] }) }, createBot: () => tg.bot, launch: async () => {} });

      await manager.start(doc._id);
      expect((await store.appointments.findOne({ _id: appointmentId }))?.delivery?.agent).toMatchObject({ status: 'failed', attempts: 1 });
      expect(await manager.retryNotification(doc._id, appointmentId, 'agent')).toBe('sent');
      expect((await store.appointments.findOne({ _id: appointmentId }))?.agentNotifiedAt).toBeInstanceOf(Date);

      tg.failNext('sendMessage');
      await tg.callback(77, appointmentId, 'yes');
      expect((await store.appointments.findOne({ _id: appointmentId }))?.state).toBe('confirmed');
      expect((await store.appointments.findOne({ _id: appointmentId }))?.delivery?.decision).toMatchObject({ status: 'failed', attempts: 1 });
      const beforeRetry = tg.calls.filter((call) => call.method === 'sendMessage' && call.payload.chat_id === 909).length;
      await tg.callback(77, appointmentId, 'yes');
      await tg.callback(77, appointmentId, 'no');
      expect(tg.calls.filter((call) => call.method === 'sendMessage' && call.payload.chat_id === 909)).toHaveLength(beforeRetry);
      const retryResults = await Promise.all([manager.retryNotification(doc._id, appointmentId, 'decision'), manager.retryNotification(doc._id, appointmentId, 'decision')]);
      expect(retryResults.sort()).toEqual(['sent', 'unavailable']);
      expect(tg.calls.filter((call) => call.method === 'sendMessage' && call.payload.chat_id === 909)).toHaveLength(beforeRetry + 1);
      expect((await store.appointments.findOne({ _id: appointmentId }))?.delivery?.decision).toMatchObject({ status: 'sent', attempts: 2 });
      expect((await store.appointments.findOne({ _id: appointmentId }))?.state).toBe('confirmed');
      expect(await store.appointments.countDocuments({ botId: doc._id })).toBe(1);
      expect(await manager.retryNotification(doc._id, appointmentId, 'decision')).toBe('unavailable');
    } finally { await f.cleanup(); }
  });
  it('does not claim an agent notice from a stale requested Appointment after a decision', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const id = await appointment(store, doc._id, '909');
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      const stale = (await store.appointments.findOne({ _id: id }))!;
      await tg.callback(77, id, 'no');

      expect(await notifyPropertyAgent(store, tg.bot.api, doc, stale, 'UTC', now)).toBe('unavailable');
      expect(tg.calls.some((c) => c.method === 'sendMessage' && c.payload.chat_id === 77)).toBe(false);
      expect(await store.appointments.findOne({ _id: id })).toMatchObject({
        state: 'declined', delivery: { agent: { status: 'pending', attempts: 0 }, decision: { status: 'sent' } },
      });
    } finally { await f.cleanup(); }
  });
  it('tracks and retries a failed Property Agent location prompt', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const appointmentId = await appointment(store, doc._id, '910');
      const tg = fakeTelegram();
      const manager = createBotManager({ store, datasetDir: f.dir, defaultTimezone: 'UTC', engine: { handleMessage: async () => ({ text: '', listings: [] }) }, createBot: () => tg.bot, launch: async () => {} });
      await manager.start(doc._id);
      tg.failAfter('sendMessage', 1);

      await tg.callback(77, appointmentId, 'yes');

      let saved = await store.appointments.findOne({ _id: appointmentId });
      expect(saved?.state).toBe('confirmed');
      expect(saved?.delivery?.locationPrompt).toMatchObject({ status: 'failed', attempts: 1 });
      expect(saved?.locationPromptMessageId).toBeNull();
      expect(await manager.retryNotification(doc._id, appointmentId, 'locationPrompt')).toBe('sent');
      saved = await store.appointments.findOne({ _id: appointmentId });
      expect(saved?.delivery?.locationPrompt).toMatchObject({ status: 'sent', attempts: 2 });
      expect(saved?.locationPromptMessageId).toBeTypeOf('number');
    } finally { await f.cleanup(); }
  });
  it('shows both times to the Property Agent and keeps the confirmed time until a current reschedule button is pressed', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const id = await appointment(store, doc._id, '303');
      const tg = fakeTelegram();
      const manager = createBotManager({ store, datasetDir: f.dir, defaultTimezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) }, createBot: () => tg.bot, launch: async () => {} });
      await manager.start(doc._id);
      await tg.callback(77, id, 'yes');
      const original = (await store.appointments.findOne({ _id: id }))!;
      expect(original.state).toBe('confirmed');

      const first = await requestReschedule(store, id, new Date('2026-12-02T15:00:00Z'));
      expect(first.ok).toBe(true);
      const staleToken = (await store.appointments.findOne({ _id: id }))!.rescheduleToken!;
      // The bot was running, but the notice also goes out from deliverPending after a restart.
      await manager.deliverPending(doc._id);
      const notice = tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 77 && c.payload.text.startsWith('Reschedule request')).at(-1)!;
      expect(notice.payload.text).toContain('Previous: ');
      expect(notice.payload.text).toContain('New: ');
      expect(notice.payload.reply_markup.inline_keyboard[0].map((b: any) => b.callback_data)).toEqual([`resched:${id}:${staleToken}:yes`, `resched:${id}:${staleToken}:no`]);
      expect((await store.appointments.findOne({ _id: id }))?.delivery?.reschedule).toMatchObject({ status: 'sent', attempts: 1 });

      // Declining keeps the old time and returns to the earlier state.
      await tg.press(88, `resched:${id}:${staleToken}:no`);
      expect((await store.appointments.findOne({ _id: id }))?.state).toBe('reschedule-requested');
      await tg.press(77, `resched:${id}:${staleToken}:no`);
      let saved = (await store.appointments.findOne({ _id: id }))!;
      expect(saved).toMatchObject({ _id: id, listingId: original.listingId, state: 'confirmed', scheduledFor: original.scheduledFor, requestedAt: null, rescheduleToken: null });
      expect(saved.timeHistory).toEqual([expect.objectContaining({ previousAt: original.scheduledFor, requestedAt: new Date('2026-12-02T15:00:00Z'), accepted: false })]);
      expect(tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 303).at(-1)?.payload.text).toContain('still stands');

      // A second request gets a new token; the earlier button cannot decide it, and the time is unchanged until Confirm.
      expect((await requestReschedule(store, id, new Date('2026-12-03T09:00:00Z'))).ok).toBe(true);
      await manager.notifyAppointment((await store.appointments.findOne({ _id: id }))! as AppointmentDoc & { _id: ObjectId }, doc);
      const token = (await store.appointments.findOne({ _id: id }))!.rescheduleToken!;
      expect(token).not.toBe(staleToken);
      await tg.press(77, `resched:${id}:${staleToken}:yes`);
      saved = (await store.appointments.findOne({ _id: id }))!;
      expect(saved).toMatchObject({ state: 'reschedule-requested', scheduledFor: original.scheduledFor });
      await tg.press(77, `resched:${id}:${token}:yes`);
      await tg.press(77, `resched:${id}:${token}:yes`);
      saved = (await store.appointments.findOne({ _id: id }))!;
      expect(saved).toMatchObject({ _id: id, listingId: original.listingId, state: 'confirmed', scheduledFor: new Date('2026-12-03T09:00:00Z') });
      expect(saved.timeHistory).toHaveLength(2);
      expect(saved.delivery?.rescheduleDecision).toMatchObject({ status: 'sent', attempts: 1 });
      const customer = tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 303).map((c) => c.payload.text);
      expect(customer.filter((t: string) => t.includes('has been moved'))).toHaveLength(1);
      // The original appointment confirmation never named the requested time.
      expect(customer.filter((t: string) => t.includes('is confirmed'))).toHaveLength(1);
    } finally { await f.cleanup(); }
  });
  it('does not relay a pin while a reschedule is pending and ignores reschedule requests that are not confirmed', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const id = await appointment(store, doc._id, '404');
      expect(await requestReschedule(store, id, new Date('2026-12-05T10:00:00Z'))).toMatchObject({ ok: false, reason: 'invalid', current: 'requested' });
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await tg.callback(77, id, 'yes');
      expect((await requestReschedule(store, id, new Date('2026-12-05T10:00:00Z'))).ok).toBe(true);
      await tg.location(77);
      expect((await store.appointments.findOne({ _id: id }))?.pendingLocation ?? null).toBeNull();
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(0);
    } finally { await f.cleanup(); }
  });
  it('offers a Share location button, prompts for one viewing at a time and lets the agent resend a pin', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const first = await appointment(store, doc._id, '501');
      const second = await appointment(store, doc._id, '502');
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      const prompts = () => tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 77 && c.payload.reply_markup?.keyboard);
      await tg.callback(77, first, 'yes');
      await tg.callback(77, second, 'yes');
      expect(prompts()).toHaveLength(1);
      expect(prompts()[0]!.payload.reply_markup.keyboard[0][0]).toMatchObject({ text: '📍 Share location', request_location: true });
      expect(prompts()[0]!.payload.text).toContain('Studio for 501');
      expect((await store.appointments.findOne({ _id: second }))?.locationPromptMessageId).toBeNull();

      // A Share location tap has no reply: it goes to the viewing that was prompted, and is echoed first.
      await tg.location(77);
      const echo = tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 77).at(-1)!;
      expect(echo.payload.text).toContain('Studio for 501');
      expect(echo.payload.text).toContain('https://maps.google.com/?q=25.1,55.2');
      const token = (await store.appointments.findOne({ _id: first }))!.pendingLocation!.token;
      await tg.press(88, `loc:${first}:${token}:yes`);
      await tg.press(77, `loc:${first}:${token}:again`);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(0);
      expect(prompts()).toHaveLength(2);
      await tg.press(77, `loc:${first}:${token}:yes`);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(0);

      await tg.location(77);
      await sharePin(tg, store, 77, first);
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('location-shared');
      expect(tg.calls.filter((c) => c.method === 'sendLocation').map((c) => c.payload.chat_id)).toEqual([501]);
      expect(tg.calls.some((c) => c.method === 'sendMessage' && c.payload.chat_id === 77 && c.payload.reply_markup?.remove_keyboard)).toBe(true);
      // The next waiting viewing is prompted only now.
      expect(prompts().at(-1)!.payload.text).toContain('Studio for 502');
      const secondPrompt = (await store.appointments.findOne({ _id: second }))!.locationPromptMessageId!;
      await tg.location(77, secondPrompt);
      await sharePin(tg, store, 77, second);
      expect(tg.calls.filter((c) => c.method === 'sendLocation').map((c) => c.payload.chat_id)).toEqual([501, 502]);
      // A pin for an already shared viewing is not relayed.
      await tg.location(77, secondPrompt);
      expect(tg.calls.filter((c) => c.method === 'sendLocation')).toHaveLength(2);
    } finally { await f.cleanup(); }
  });
  it('sends no second location prompt while the prompted viewing waits on a reschedule (#76)', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const first = await appointment(store, doc._id, '601');
      const second = await appointment(store, doc._id, '602');
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      const prompts = () => tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 77 && c.payload.reply_markup?.keyboard);
      await tg.callback(77, first, 'yes');
      expect(prompts()).toHaveLength(1);
      expect((await requestReschedule(store, first, new Date('2026-12-04T10:00:00Z'))).ok).toBe(true);

      await tg.callback(77, second, 'yes');
      expect(prompts()).toHaveLength(1);
      expect((await store.appointments.findOne({ _id: second }))?.locationPromptMessageId).toBeNull();
      expect(tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 77).at(-1)?.payload.text).toContain('after you share the one for Studio for 601');
    } finally { await f.cleanup(); }
  });
  it('routes pins by the current location prompt while its viewing waits on a reschedule (#76)', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const first = await appointment(store, doc._id, '611');
      const second = await appointment(store, doc._id, '612');
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      const lastToAgent = () => tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 77).at(-1)?.payload.text as string;
      await tg.callback(77, first, 'yes');
      const prompt = (await store.appointments.findOne({ _id: first }))!.locationPromptMessageId!;
      expect((await requestReschedule(store, first, new Date('2026-12-04T10:00:00Z'))).ok).toBe(true);
      await tg.callback(77, second, 'yes');

      // (a) A pin replying to the still-current prompt is held back with the reason, not called a stale prompt.
      await tg.location(77, prompt);
      expect(lastToAgent()).toContain('Studio for 611');
      expect(lastToAgent()).toContain('waiting on your answer to a reschedule request');
      // (b) A Share location tap is not given to the next confirmed viewing, which was never prompted.
      await tg.location(77);
      expect(lastToAgent()).toContain('waiting on your answer to a reschedule request');
      for (const id of [first, second]) expect((await store.appointments.findOne({ _id: id }))?.pendingLocation ?? null).toBeNull();

      // Once the reschedule is answered, the prompt's own viewing gets the pin.
      const token = (await store.appointments.findOne({ _id: first }))!.rescheduleToken!;
      expect((await decideReschedule(store, first, token, false)).ok).toBe(true);
      await tg.location(77);
      expect((await store.appointments.findOne({ _id: first }))?.pendingLocation).toBeTruthy();
      expect((await store.appointments.findOne({ _id: second }))?.pendingLocation ?? null).toBeNull();
      expect(lastToAgent()).toContain('Check this pin for Studio for 611');
    } finally { await f.cleanup(); }
  });
  it('records the Send again location prompt as a delivery and survives a Telegram rejection (#76)', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const id = await appointment(store, doc._id, '701');
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await tg.callback(77, id, 'yes');
      const firstPrompt = (await store.appointments.findOne({ _id: id }))!.locationPromptMessageId;
      expect((await store.appointments.findOne({ _id: id }))?.delivery?.locationPrompt).toMatchObject({ status: 'sent', attempts: 1 });

      await tg.location(77);
      let token = (await store.appointments.findOne({ _id: id }))!.pendingLocation!.token;
      tg.failNext('sendMessage');
      await tg.press(77, `loc:${id}:${token}:again`);
      let saved = (await store.appointments.findOne({ _id: id }))!;
      expect(saved.delivery?.locationPrompt).toMatchObject({ status: 'failed', attempts: 2, error: 'Telegram rejected the message.' });
      expect(saved.pendingLocation ?? null).toBeNull();
      expect(saved.locationPromptMessageId).toBe(firstPrompt);

      await tg.location(77, firstPrompt!);
      token = (await store.appointments.findOne({ _id: id }))!.pendingLocation!.token;
      await tg.press(77, `loc:${id}:${token}:again`);
      saved = (await store.appointments.findOne({ _id: id }))!;
      expect(saved.delivery?.locationPrompt).toMatchObject({ status: 'sent', attempts: 3 });
      expect(saved.locationPromptMessageId).toBeTypeOf('number');
      expect(saved.locationPromptMessageId).not.toBe(firstPrompt);
      expect(saved.state).toBe('confirmed');
    } finally { await f.cleanup(); }
  });
  it('lets only the linked Property Agent add a Listing in chat and saves it only after Save', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const doc = await fixtureBot(store, dataset._id, 77);
      const tg = fakeTelegram();
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
      const handled: string[] = [];
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, downloadPhoto: async (fileId) => fileId === 'not-a-photo' ? new Uint8Array([1, 2, 3, 4]) : jpeg,
        engine: { handleMessage: async ({ text }) => { handled.push(text); return { text: 'engine', listings: [] }; } } });
      const rows = () => store.rows.countDocuments({ datasetId: dataset._id });
      const before = await rows();
      const last = (chat: number) => tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === chat).at(-1)?.payload.text as string;

      await tg.message(88, '/addproperty');
      expect(last(88)).toContain('only available');
      await tg.photo(88, 'p1');
      expect(await store.listingDrafts.countDocuments({})).toBe(0);

      await tg.message(77, '/addproperty');
      expect(last(77)).toContain('Enter area');
      await tg.message(77, 'JVC');
      await tg.message(77, 'penthouse');
      expect(last(77)).toContain('unit type');
      await tg.message(77, 'studio');
      await tg.message(77, 'free');
      expect(last(77)).toContain('positive rent');
      await tg.message(77, 'AED 7,000 / month');
      expect(last(77)).toContain('Enter terms');
      await tg.message(77, '/skip');
      expect(last(77)).toContain('required');
      await tg.message(77, 'monthly');
      expect(last(77)).toContain('photos');
      // The draft survives a restart: a new handler instance resumes it.
      const resumed = fakeTelegram();
      installHandlers(resumed.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, downloadPhoto: async () => jpeg, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await resumed.message(77, '/addproperty');
      expect(resumed.calls.filter((c) => c.method === 'sendMessage').map((c) => c.payload.text).join('\n')).toContain('Resuming');
      await tg.message(77, '/done');
      expect(last(77)).toContain('at least one photo');
      await tg.photo(77, 'not-a-photo');
      expect(last(77)).toContain("doesn't look like a photo");
      await tg.photo(77, 'p1');
      expect(last(77)).toContain('Photo 1 saved');
      const draft = (await store.listingDrafts.findOne({ botId: doc._id }))!;
      expect(draft.images).toHaveLength(1);
      expect(await readFile(join(f.dir, draft.images[0]!))).toEqual(Buffer.from(jpeg));
      await tg.message(77, '/done');
      expect(last(77)).toContain('how customers will see');
      expect(tg.calls.some((c) => c.method === 'sendPhoto' && c.payload.chat_id === 77 && c.payload.caption.includes('AED 7,000 / month'))).toBe(true);
      expect(await rows()).toBe(before);

      await tg.press(77, 'draft:edit');
      await tg.message(77, 'rent');
      await tg.message(77, 'AED 7,500 / month');
      expect(last(77)).toContain('how customers will see');
      await tg.press(88, 'draft:save');
      expect(await rows()).toBe(before);
      await tg.press(77, 'draft:save');
      expect(await rows()).toBe(before + 1);
      expect(await store.listingDrafts.countDocuments({})).toBe(0);
      const saved = (await store.rows.findOne({ datasetId: dataset._id, source: 'chat' }))!;
      expect(saved).toMatchObject({ location: 'JVC', unitType: 'studio', price: 7500, workspaceManaged: true, images: draft.images, data: { rent: 'AED 7,500 / month', terms: 'monthly', photos: draft.images[0] } });
      expect(handled).toEqual([]);

      // Customers find it at once, and a re-import keeps it.
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (r) => r.messages.at(-1)?.role === 'tool' ? { text: 'Here it is.', toolCalls: [] } : { text: null, toolCalls: [{ id: 'c', name: 'search_listings', arguments: JSON.stringify({ location: 'JVC' }) }] } });
      const found = await engine.handleMessage({ botId: doc._id, channel: 'telegram', chatId: '600', text: 'JVC studio' });
      expect(found.listings.map((l) => l.id)).toEqual([String(saved._id)]);
      expect(found.listings[0]!.priceText).toBe('AED 7,500 / month');
      await importDataset({ store, datasetDir: f.dir, sourceFile: dataset.sourceFile, datasetId: dataset._id });
      expect(await store.rows.findOne({ _id: saved._id })).toMatchObject({ source: 'chat', location: 'JVC' });

      // Cancelling a half-finished draft writes nothing and removes its photos.
      await tg.message(77, 'add a new listing');
      for (const answer of ['Marina', '1BHK', '9000', 'yearly']) await tg.message(77, answer);
      await tg.photo(77, 'p2');
      const pending = (await store.listingDrafts.findOne({ botId: doc._id }))!;
      await tg.message(77, '/cancel');
      expect(await store.listingDrafts.countDocuments({})).toBe(0);
      expect(await rows()).toBe(before + 1);
      expect(await readdir(join(f.dir, 'images'))).not.toContain(pending.images[0]!.slice('images/'.length));
      // Ordinary messages from the Property Agent still reach the engine.
      await tg.message(77, 'hello');
      expect(handled).toEqual(['hello']);
    } finally { await f.cleanup(); }
  });
});
