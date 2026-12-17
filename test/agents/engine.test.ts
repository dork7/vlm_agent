import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureBot, fixtureDataset, fixtureDir } from './helpers.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { transitionAppointment } from '../../src/agents/appointments.ts';
import type { AgentLlm, AgentLlmRequest } from '../../src/agents/llm.ts';

const now = () => new Date('2026-11-28T10:00:00Z');
const call = (name: string, args: object) => ({ id: 'call-1', name, arguments: JSON.stringify(args) });

describe('Agent engine', () => {
  const database = useMemoryMongo();
  it('loops through search tool; only tool rows become cards and no-results returns alternatives', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const seen: AgentLlmRequest[] = [];
      const llm: AgentLlm = async (request) => {
        seen.push(request);
        if (!request.messages.some((m) => m.role === 'tool')) return { text: null, toolCalls: [call('search_listings', { location: 'Nowhere', unit_type: '2BR' })] };
        return { text: 'No exact match; consider these alternatives.', toolCalls: [] };
      };
      const engine = createEngine({ store, llm, defaultTimezone: 'UTC', now });
      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'a', text: '2 bed in Nowhere' });
      expect(reply.text).toMatch(/No exact match/);
      expect(reply.listings).toHaveLength(1);
      expect(reply.listings[0]?.location).toBe('Marina');
      const tool = seen[1]?.messages.find((m) => m.role === 'tool');
      expect(tool && JSON.parse(tool.content)).toMatchObject({ count: 0, closest_alternatives: [{ price: 'AED 5,500', payment: 'monthly|yearly' }] });
      expect(reply.listings.every((l) => l.data.area !== 'Nowhere')).toBe(true);
    } finally { await f.cleanup(); }
  });
  it('isolates persistent history by bot and channel/chat and resets just one chat', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const a = await fixtureBot(store, dataset._id);
      const b = await fixtureBot(store, dataset._id);
      const seen: AgentLlmRequest[] = [];
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (r) => { seen.push(r); return { text: 'ok', toolCalls: [] }; } });
      const send = (botId: typeof a._id, chatId: string) => engine.handleMessage({ botId, channel: 'console', chatId, text: 'hello' });
      await send(a._id, 'one'); await send(a._id, 'one'); await send(a._id, 'two'); await send(b._id, 'one');
      expect(seen.map((r) => r.messages.length)).toEqual([2, 4, 2, 2]);
      await engine.resetChat(a._id, 'console', 'one');
      await send(a._id, 'one');
      expect(seen.at(-1)?.messages).toHaveLength(2);
      expect(await store.messages.countDocuments({ botId: a._id, chatId: 'two' })).toBe(2);
    } finally { await f.cleanup(); }
  });
  it('rejects bad and past bookings, blocks bookings without an agent, and cannot confirm via LLM', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
      const bot = await fixtureBot(store, dataset._id, 77);
      const results: any[] = [];
      const attempted = [
        { date: '2026-02-30', time: '12:00' },
        { date: '2026-11-27', time: '12:00' },
        { date: '2026-12-01', time: '12:00' },
      ];
      let index = 0;
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (r) => {
        const tool = r.messages.findLast((m) => m.role === 'tool');
        if (tool) { results.push(JSON.parse(tool.content)); return { text: 'Please wait', toolCalls: [] }; }
        return { text: null, toolCalls: [call('book_appointment', { listing_id: String(listing._id), ...attempted[index++] })] };
      } });
      await store.chatStates.insertOne({ botId: bot._id, channel: 'telegram', chatId: '123', queue: [], shown: [listing._id], current: listing._id, pendingChoice: null, confirmedChoice: listing._id });
      for (let i = 0; i < 3; i++) await engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId: '123', text: 'book' });
      expect(results[0]).toMatchObject({ ok: false });
      expect(results[1]).toMatchObject({ ok: false });
      expect(results[2]).toMatchObject({ ok: true, status: 'requested' });
      const appointment = (await store.appointments.findOne({ botId: bot._id }))!;
      expect(appointment.state).toBe('requested');
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(1);
      const noAgent = await fixtureBot(store, dataset._id);
      const other = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (r) => r.messages.some((m) => m.role === 'tool') ? { text: 'unavailable', toolCalls: [] } : { text: null, toolCalls: [call('book_appointment', { listing_id: String(listing._id), date: '2026-12-01', time: '12:00' })] } });
      await other.handleMessage({ botId: noAgent._id, channel: 'telegram', chatId: '9', text: 'book' });
      expect(await store.appointments.countDocuments({ botId: noAgent._id })).toBe(0);
      expect((await transitionAppointment(store, appointment._id, 'location-shared')).ok).toBe(false);
      expect((await transitionAppointment(store, appointment._id, 'confirmed')).ok).toBe(true);
      expect((await transitionAppointment(store, appointment._id, 'confirmed')).ok).toBe(false);
      expect((await transitionAppointment(store, appointment._id, 'declined')).ok).toBe(false);
      expect((await transitionAppointment(store, appointment._id, 'location-shared')).ok).toBe(true);
    } finally { await f.cleanup(); }
  });
  it('shows one option at a time, confirms the choice, and guards booking', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id, 77);
      await store.rows.insertOne({ datasetId: dataset._id, index: 3, data: { area: 'Marina', type: '2BHK', rent: 'AED 6,500', photos: 'images/one.png', terms: 'yearly' }, location: 'Marina', unitType: '2BHK', price: 6500, images: ['images/one.png'] });
      const rows = await store.rows.find({ datasetId: dataset._id }).sort({ price: 1 }).toArray();
      let mode: 'search' | 'book' = 'search';
      let bookId = String(rows[0]!._id);
      const results: any[] = [];
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (r) => {
        const last = r.messages.at(-1)!;
        if (last.role === 'tool') { results.push(JSON.parse(last.content)); return { text: 'AED 999 invented', toolCalls: [] }; }
        return { text: null, toolCalls: [mode === 'search' ? call('search_listings', { location: 'Marina' }) : call('book_appointment', { listing_id: bookId, date: '2026-12-01', time: '12:00' })] };
      } });
      const input = (text: string) => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId: '101', text });
      const first = await input('Marina');
      expect(first.listings).toHaveLength(1);
      bookId = first.listings[0]!.id; // the Listing the Customer will confirm below
      expect(first.actions).toEqual(['show_another', 'like_this']);
      expect(first.text).not.toContain('999');
      mode = 'book';
      await input('book');
      expect(results.at(-1)).toMatchObject({ ok: false });
      const second = await input('Show another');
      expect(second.listings).toHaveLength(1);
      expect(second.listings[0]!.id).not.toBe(first.listings[0]!.id);
      expect((await input('Show another')).text).toMatch(/all the options/);
      const choice = await input('the first one');
      expect(choice.actions).toEqual(['yes_choice', 'no_choice']);
      expect(choice.text).toContain(first.listings[0]!.priceText);
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(0);
      expect((await input('Yes, that one')).text).toMatch(/viewing/);
      const state = await store.chatStates.findOne({ botId: bot._id, chatId: '101' });
      expect(String(state?.confirmedChoice)).toBe(first.listings[0]!.id);
      await input('book');
      expect(results.at(-1)).toMatchObject({ ok: true, status: 'requested' });
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(1);
    } finally { await f.cleanup(); }
  });
  it('does not pass through invented listing prices from an LLM reply', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async () => ({ text: 'Marina studio is AED 999 per month.', toolCalls: [] }) });
      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'x', text: 'Find a studio at AED 999' });
      expect(reply.text).not.toContain('AED 999');
      expect(reply.listings).toEqual([]);
    } finally { await f.cleanup(); }
  });
  it('allows only the owning Customer to request a valid reschedule', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id, 77);
      const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
      const id = (await store.appointments.insertOne({ botId: bot._id, listingId: listing._id, listingSummary: '2BHK in Marina', customer: { channel: 'telegram', chatId: '101', name: null }, scheduledFor: new Date('2026-12-01T12:00:00Z'), state: 'confirmed', agentNotifiedAt: now(), locationPromptMessageId: null, createdAt: now(), decidedAt: now(), locationSharedAt: null })).insertedId;
      let date = '2026-12-02';
      const results: any[] = [];
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (r) => {
        const last = r.messages.at(-1)!;
        if (last.role === 'tool') { const result = JSON.parse(last.content); results.push(result); return { text: String(result.note ?? result.error), toolCalls: [] }; }
        return { text: null, toolCalls: [call('request_reschedule', { appointment_id: String(id), date, time: '13:00' })] };
      } });
      const send = (chatId: string) => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId, text: 'move it' });
      await send('202');
      expect(results.at(-1).ok).toBe(false);
      date = '2026-01-01'; await send('101');
      expect(results.at(-1).ok).toBe(false);
      date = '2026-12-02'; await send('101');
      expect(results.at(-1)).toMatchObject({ ok: true, status: 'reschedule-requested' });
      const pending = (await store.appointments.findOne({ _id: id }))!;
      expect(pending.scheduledFor).toEqual(new Date('2026-12-01T12:00:00Z'));
      expect(pending.requestedAt).toEqual(new Date('2026-12-02T13:00:00Z'));
      await send('101');
      expect(results.at(-1).ok).toBe(false);
      await store.appointments.updateOne({ _id: id }, { $set: { state: 'requested' } });
      await send('101');
      expect(results.at(-1).ok).toBe(false);
      await store.appointments.updateOne({ _id: id }, { $set: { state: 'declined' } });
      await send('101');
      expect(results.at(-1).ok).toBe(false);
      await store.appointments.updateOne({ _id: id }, { $set: { state: 'location-shared' } });
      await send('101');
      expect(results.at(-1)).toMatchObject({ ok: true, status: 'reschedule-requested' });
      expect((await store.appointments.findOne({ _id: id }))?.stateBeforeReschedule).toBe('location-shared');
    } finally { await f.cleanup(); }
  });
  it('keeps grammY out of the engine source', async () => {
    expect(await readFile(new URL('../../src/agents/engine.ts', import.meta.url), 'utf8')).not.toMatch(/\b(?:from|import)\s*\(?["']grammy/);
  });
});
