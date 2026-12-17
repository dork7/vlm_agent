import { describe, expect, it } from 'vitest';
import { Bot } from 'grammy';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureBot, fixtureDataset, fixtureDir } from './helpers.ts';
import { createBotManager, installHandlers, notifyPropertyAgent, sendListingCards } from '../../src/agents/telegram.ts';
import type { AppointmentDoc, AgentsStore } from '../../src/agents/types.ts';
import { ObjectId } from 'mongodb';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { searchListings } from '../../src/agents/dataset.ts';

const now = () => new Date('2026-11-28T10:00:00Z');
function fakeTelegram() {
  const bot = new Bot('123456:abcdefghij');
  bot.botInfo = { id: 123456, is_bot: true, first_name: 'Homes', username: 'homes_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } as never;
  const calls: Array<{ method: string; payload: any }> = [];
  let next = 100;
  bot.api.config.use(async (prev, method, payload) => {
    calls.push({ method, payload });
    const p = payload as Record<string, any>;
    if (method === 'sendMessage') return { ok: true, result: { message_id: next++, date: 0, chat: { id: p.chat_id, type: 'private', first_name: 'Test' }, text: p.text } } as never;
    return { ok: true, result: true } as never;
  });
  const message = async (from: number, text: string, id = 1) => bot.handleUpdate({ update_id: ++next, message: { message_id: id, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, from: { id: from, is_bot: false, first_name: 'Test' }, text } } as never);
  const location = async (from: number, replyTo?: number) => bot.handleUpdate({ update_id: ++next, message: { message_id: next + 100, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, from: { id: from, is_bot: false, first_name: 'Test' }, location: { latitude: 25.1, longitude: 55.2 }, ...(replyTo ? { reply_to_message: { message_id: replyTo, date: 0, chat: { id: from, type: 'private' } } } : {}) } } as never);
  const press = async (from: number, data: string) => bot.handleUpdate({ update_id: ++next, callback_query: { id: String(next), from: { id: from, is_bot: false, first_name: 'Test' }, chat_instance: 'a', data, message: { message_id: 5, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, text: 'Request' } } } as never);
  const callback = (from: number, id: ObjectId, answer: 'yes' | 'no') => press(from, `appt:${id}:${answer}`);
  const photo = (from: number, fileId = 'photo-1') => bot.handleUpdate({ update_id: ++next, message: { message_id: next + 100, date: 0, chat: { id: from, type: 'private', first_name: 'Test' }, from: { id: from, is_bot: false, first_name: 'Test' }, photo: [{ file_id: fileId, file_unique_id: fileId, width: 50, height: 50 }] } } as never);
  return { bot, calls, message, location, callback, press, photo };
}
async function appointment(store: AgentsStore, botId: ObjectId, chatId: string): Promise<ObjectId> {
  const doc: AppointmentDoc = { botId, listingId: new ObjectId(), listingSummary: `Studio for ${chatId}`, customer: { channel: 'telegram', chatId, name: null }, scheduledFor: new Date('2026-12-01T12:00:00Z'), state: 'requested', agentNotifiedAt: null, locationPromptMessageId: null, createdAt: now(), decidedAt: null, locationSharedAt: null };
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
  it('renders one card before the choice prompt and routes the Show another button', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null);
      const tg = fakeTelegram();
      const seen: string[] = [];
      const listing = (id: string) => ({ id, location: 'Marina', unitType: 'studio', price: 4000, priceText: 'AED 4,000', payment: 'monthly', images: [], data: {} });
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async ({ text }) => { seen.push(text); return { text: 'Want to see another option?', listings: [listing(String(seen.length))], actions: ['show_another', 'like_this'] }; } } });
      await tg.message(101, 'Marina studio');
      expect(tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 101).map((c) => c.payload.text)).toEqual(['📍 Marina\n🏠 studio\n💰 AED 4,000\n💳 monthly', 'Want to see another option?']);
      const prompt = tg.calls.at(-1)!.payload;
      expect(prompt.reply_markup.inline_keyboard[0][0].callback_data).toBe('choice:show_another');
      await tg.press(101, 'choice:show_another');
      expect(seen).toEqual(['Marina studio', 'Show another']);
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
      expect(tg.calls.filter((c) => c.method === 'sendLocation' && c.payload.chat_id !== 77)).toHaveLength(0);
      await tg.callback(88, first, 'yes');
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('requested');
      await tg.callback(77, first, 'yes');
      await tg.callback(77, first, 'yes');
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('confirmed');
      const prompt1 = (await store.appointments.findOne({ _id: first }))?.locationPromptMessageId;
      expect(prompt1).toBeTypeOf('number');
      await tg.callback(77, second, 'yes');
      expect(tg.calls.some((c) => c.method === 'sendMessage' && c.payload.reply_markup?.keyboard?.[0]?.[0]?.request_location)).toBe(true);
      await tg.location(77);
      expect(tg.calls.filter((c) => c.method === 'sendLocation' && c.payload.chat_id !== 77)).toHaveLength(0);
      await tg.location(77, prompt1!);
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('confirmed');
      const firstPinToken = (await store.appointments.findOne({ _id: first }))?.pendingLocation?.token;
      await tg.location(77, prompt1!);
      const replacementPinToken = (await store.appointments.findOne({ _id: first }))?.pendingLocation?.token;
      expect(replacementPinToken).not.toBe(firstPinToken);
      await tg.press(77, `loc:${first}:${firstPinToken}:yes`);
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('confirmed');
      await tg.press(88, `loc:${first}:${replacementPinToken}:yes`);
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('confirmed');
      await tg.press(77, `loc:${first}:${replacementPinToken}:yes`);
      expect((await store.appointments.findOne({ _id: first }))?.state).toBe('location-shared');
      expect((await store.appointments.findOne({ _id: second }))?.state).toBe('confirmed');
      expect(tg.calls.filter((c) => c.method === 'sendLocation' && c.payload.chat_id !== 77).map((c) => c.payload.chat_id)).toEqual([101]);
      await tg.location(77, prompt1!);
      expect((await store.appointments.findOne({ _id: second }))?.pendingLocation).toBeFalsy();
      await tg.location(77);
      const secondPinToken = (await store.appointments.findOne({ _id: second }))?.pendingLocation?.token;
      await tg.press(77, `loc:${second}:${secondPinToken}:yes`);
      expect(tg.calls.filter((c) => c.method === 'sendLocation' && c.payload.chat_id !== 77).map((c) => c.payload.chat_id)).toEqual([101, 202]);
      expect(tg.calls.filter((c) => c.method === 'sendMessage' && c.payload.reply_markup?.remove_keyboard)).toHaveLength(2);
      await tg.location(77);
      expect(tg.calls.filter((c) => c.method === 'sendLocation' && c.payload.chat_id !== 77)).toHaveLength(2);
      await tg.callback(77, second, 'no');
      expect((await store.appointments.findOne({ _id: second }))?.state).toBe('location-shared');
    } finally { await f.cleanup(); }
  });
  it('reschedule buttons preserve the old time on decline and record accepted changes', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db), doc = await fixtureBot(store, null, 77);
      const id = await appointment(store, doc._id, '101');
      await store.appointments.updateOne({ _id: id }, { $set: { state: 'confirmed', previousAt: new Date('2026-12-01T12:00:00Z'), requestedAt: new Date('2026-12-02T13:00:00Z'), rescheduleToken: '123456abcdef', stateBeforeReschedule: 'confirmed' } });
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await store.appointments.updateOne({ _id: id }, { $set: { state: 'reschedule-requested' } });
      const pending = (await store.appointments.findOne({ _id: id }))!;
      await notifyPropertyAgent(store, tg.bot.api, doc, pending, 'UTC', now);
      const notice = tg.calls.find((c) => c.method === 'sendMessage' && /Reschedule request/.test(c.payload.text));
      expect(notice?.payload.text).toMatch(/Previous:.*New:/s);
      expect(notice?.payload.reply_markup.inline_keyboard[0][0].callback_data).toBe(`resched:${id}:123456abcdef:yes`);
      await tg.press(88, `resched:${id}:123456abcdef:yes`);
      expect((await store.appointments.findOne({ _id: id }))?.state).toBe('reschedule-requested');
      await tg.press(77, `resched:${id}:123456abcdef:no`);
      const declined = (await store.appointments.findOne({ _id: id }))!;
      expect(declined.scheduledFor).toEqual(new Date('2026-12-01T12:00:00Z'));
      expect(declined.timeHistory?.[0]?.accepted).toBe(false);
      expect(tg.calls.some((c) => c.method === 'sendMessage' && c.payload.chat_id === 101 && /original viewing/.test(c.payload.text))).toBe(true);
      await tg.press(77, `resched:${id}:123456abcdef:no`);
      expect((await store.appointments.findOne({ _id: id }))?.timeHistory).toHaveLength(1);
      await store.appointments.updateOne({ _id: id }, { $set: { state: 'reschedule-requested', requestedAt: new Date('2026-12-03T14:00:00Z'), rescheduleToken: 'abcdef123456' } });
      await tg.press(77, `resched:${id}:123456abcdef:yes`);
      expect((await store.appointments.findOne({ _id: id }))?.state).toBe('reschedule-requested');
      await tg.press(77, `resched:${id}:abcdef123456:yes`);
      expect((await store.appointments.findOne({ _id: id }))?.scheduledFor).toEqual(new Date('2026-12-03T14:00:00Z'));
      expect((await store.appointments.findOne({ _id: id }))?.timeHistory).toHaveLength(2);
      expect(tg.calls.some((c) => c.method === 'sendMessage' && c.payload.chat_id === 101 && /has been moved/.test(c.payload.text))).toBe(true);
    } finally { await f.cleanup(); }
  });
  it('lets only the linked Property Agent save a complete Listing draft with a photo', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const doc = await fixtureBot(store, dataset._id, 77);
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, downloadPhoto: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      await tg.message(88, '/addproperty');
      expect(await store.listingDrafts.countDocuments({ botId: doc._id })).toBe(0);
      await tg.message(77, '/addproperty');
      await tg.message(77, 'JVC');
      await tg.message(77, '2 bed');
      await tg.message(77, 'not a price');
      expect((await store.listingDrafts.findOne({ botId: doc._id, agentId: 77 }))?.fieldIndex).toBe(2);
      await tg.message(77, 'AED 7,000');
      await tg.message(77, 'monthly|yearly');
      expect((await store.listingDrafts.findOne({ botId: doc._id, agentId: 77 }))?.stage).toBe('photos');
      await tg.photo(77);
      const draft = (await store.listingDrafts.findOne({ botId: doc._id, agentId: 77 }))!;
      expect(draft.images).toHaveLength(1);
      await access(join(f.dir, 'images', draft.images[0]!));
      await tg.message(77, '/done');
      expect(await store.rows.countDocuments({ datasetId: dataset._id, source: 'chat' })).toBe(0);
      await tg.press(77, 'draft:edit');
      await tg.message(77, 'rent');
      await tg.message(77, 'AED 7,500');
      await tg.press(77, 'draft:save');
      expect(await store.rows.countDocuments({ datasetId: dataset._id, source: 'chat' })).toBe(1);
      const results = await searchListings(store, dataset._id, { location: 'JVC', unitType: '2BHK' });
      expect(results[0]).toMatchObject({ priceText: 'AED 7,500', payment: 'monthly|yearly' });
      expect(results[0]?.images).toEqual([`images/${draft.images[0]}`]);
      await sendListingCards(tg.bot.api, 101, results, f.dir);
      expect(tg.calls.some((c) => c.method === 'sendPhoto' && c.payload.chat_id === 101)).toBe(true);
      await tg.message(77, '/addproperty');
      expect((await store.listingDrafts.findOne({ botId: doc._id, agentId: 77 }))?.stage).toBe('fields');
      await tg.message(77, 'Downtown');
      await tg.message(77, '/addproperty');
      expect((await store.listingDrafts.findOne({ botId: doc._id, agentId: 77 }))?.fieldIndex).toBe(1);
      await tg.message(77, '/cancel');
      expect(await store.listingDrafts.countDocuments({ botId: doc._id })).toBe(0);
    } finally { await f.cleanup(); }
  });
  it('allows optional Dataset fields to be skipped in a Listing draft', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      await store.datasets.updateOne({ _id: dataset._id }, { $push: { fields: 'description' } });
      const doc = await fixtureBot(store, dataset._id, 77);
      const tg = fakeTelegram();
      installHandlers(tg.bot, { store, botId: doc._id, datasetDir: f.dir, timezone: 'UTC', now, engine: { handleMessage: async () => ({ text: '', listings: [] }) } });
      for (const text of ['/addproperty', 'JVC', 'studio', 'AED 5,000', 'monthly', '/skip']) await tg.message(77, text);
      const draft = await store.listingDrafts.findOne({ botId: doc._id, agentId: 77 });
      expect(draft?.stage).toBe('photos');
      expect(draft?.data.description).toBe('');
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
});
