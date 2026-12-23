import { describe, expect, it, vi } from 'vitest';
import { Bot } from 'grammy';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureBot, fixtureDir } from './helpers.ts';
import { createBotManager, installHandlers, notifyPropertyAgent, sendListingCards } from '../../src/agents/telegram.ts';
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
  return { bot, calls, message, location, callback, press, failNext: (method: string) => failures.set(method, (failures.get(method) ?? 0) + 1), failAfter: (method: string, successfulCalls: number) => { skips.set(method, successfulCalls); failures.set(method, (failures.get(method) ?? 0) + 1); } };
}
/** Taps "Yes, share" under the pin the Property Agent just sent; the Customer gets a pin only after this (ticket 16). */
async function sharePin(tg: ReturnType<typeof fakeTelegram>, store: AgentsStore, from: number, id: ObjectId) {
  const token = (await store.appointments.findOne({ _id: id }))?.pendingLocation?.token ?? '000000000000';
  await tg.press(from, `loc:${id}:${token}:yes`);
}
async function appointment(store: AgentsStore, botId: ObjectId, chatId: string): Promise<ObjectId> {
  const delivery = () => ({ status: 'pending' as const, attempts: 0, lastAttemptAt: null, deliveredAt: null, error: null });
  const doc: AppointmentDoc = { botId, listingId: new ObjectId(), listingSummary: `Studio for ${chatId}`, customer: { channel: 'telegram', chatId, name: null }, scheduledFor: new Date('2026-12-01T12:00:00Z'), state: 'requested', agentNotifiedAt: null, locationPromptMessageId: null, createdAt: now(), decidedAt: null, locationSharedAt: null, delivery: { agent: delivery(), decision: delivery(), location: delivery() } };
  return (await store.appointments.insertOne(doc)).insertedId;
}
describe('Telegram adapter', () => {
  const database = useMemoryMongo();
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
});
