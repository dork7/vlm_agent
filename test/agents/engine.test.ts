import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureBot, fixtureDataset as importFixture, fixtureDir, mapping, confirmListings, provideFixturePhoto } from './helpers.ts';
import type { AgentsStore } from '../../src/agents/types.ts';

// These conversations need both fixture Listings visible, so the Marina photo is supplied (#68 holds rows with missing photos).
async function fixtureDataset(store: AgentsStore, dir: string, filename?: string) {
  await provideFixturePhoto(dir);
  return importFixture(store, dir, filename);
}
import { ensureAgentsIndexes, OPEN_APPOINTMENT_INDEX } from '../../src/agents/types.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { importDataset } from '../../src/agents/dataset.ts';
import { decideReschedule, requestReschedule, transitionAppointment } from '../../src/agents/appointments.ts';
import { cardCaption } from '../../src/agents/telegram.ts';
import type { AgentLlm, AgentLlmRequest } from '../../src/agents/llm.ts';

const now = () => new Date('2026-11-28T10:00:00Z');
const call = (name: string, args: object) => ({ id: 'call-1', name, arguments: JSON.stringify(args) });

describe('Agent engine', () => {
  const database = useMemoryMongo({ replicaSet: true });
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
      expect(reply.text).toBe("I couldn't verify a current match. A Property Agent can check availability for you. The cards show other current options.");
      expect(reply.listings).toHaveLength(1);
      expect(reply.listings[0]?.location).toBe('Marina');
      const tool = seen[1]?.messages.find((m) => m.role === 'tool');
      expect(tool && JSON.parse(tool.content)).toMatchObject({ count: 0, closest_alternatives: [{ price: 'AED 5,500', payment: 'monthly|yearly' }] });
      expect(reply.listings.every((l) => l.data.area !== 'Nowhere')).toBe(true);
    } finally { await f.cleanup(); }
  });
  it('excludes stale and withdrawn rows from customer cards and new viewings after refresh', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const sourceFile = 'freshness.csv';
      const updated = '2026-11-26T14:00:00+04:00'; // Exactly two days before the fixture clock.
      const header = 'ref,area,type,rent,photos,terms,status,updated_at';
      const marina = `M,Marina,studio,5000,,monthly,active,${updated}`;
      const park = `P,Park,studio,4000,,monthly,active,${updated}`;
      const creek = `C,Creek,studio,3000,,monthly,active,${updated}`;
      await f.write(sourceFile, [header, marina, park, creek].join('\n'));
      const dataset = await importDataset({ store, datasetDir: f.dir, sourceFile, mapping, referenceField: 'ref', now });
      const bot = await fixtureBot(store, dataset._id, 77);
      const [current, stale, withdrawn] = await store.rows.find({ datasetId: dataset._id }).sort({ index: 1 }).toArray();
      await store.rows.updateMany({ _id: { $in: [stale!._id, withdrawn!._id] } }, { $set: { workspaceManaged: true, 'data.rent': '4250' } });
      await f.write(sourceFile, [header, marina,
        park.replace(updated, '2026-11-26T09:59:59.999Z'), creek.replace('active', 'withdrawn'),
        'F,Future,studio,1000,,monthly,active,2026-11-29T08:00:00Z',
        'I,Invalid,studio,1000,,monthly,active,2026-13-01T08:00:00Z',
        'U,Undated,studio,1000,,monthly,active,',
      ].join('\n'));
      await importDataset({ store, datasetDir: f.dir, sourceFile, datasetId: dataset._id, now });
      expect(await store.rows.findOne({ _id: withdrawn!._id })).toMatchObject({ data: { rent: '4250', status: 'withdrawn' } });

      let action = call('search_listings', {});
      const engine = createEngine({ store, defaultTimezone: 'UTC', listingMaxAgeDays: 2, now,
        llm: async (request) => request.messages.some((message) => message.role === 'tool')
          ? { text: 'A viewing is available.', toolCalls: [] }
          : { text: null, toolCalls: [action] },
      });
      const send = (chatId: string) => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId, text: 'Find a studio.' });
      expect((await send('search')).listings.map(({ id }) => id)).toEqual([String(current!._id)]);
      action = call('search_listings', { location: 'Park' });
      const noMatch = await send('no-match');
      expect(noMatch.text).toBe("I couldn't verify a current match. A Property Agent can check availability for you. The cards show other current options.");
      expect(noMatch.listings.map(({ id }) => id)).toEqual([String(current!._id)]);

      for (const row of [stale!, withdrawn!]) {
        action = call('book_appointment', { listing_id: String(row._id), date: '2026-12-01', time: '12:00' });
        expect(await send(String(row._id))).toEqual({
          text: "I couldn't verify a current match. A Property Agent can check availability for you.", listings: [],
        });
      }
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(0);
      action = call('book_appointment', { listing_id: String(current!._id), date: '2026-12-01', time: '12:00' });
      await confirmListings(store, bot._id, 'telegram', 'booking', current!._id);
      await send('booking');
      expect(await store.appointments.findOne({ botId: bot._id })).toMatchObject({ listingId: current!._id, state: 'requested' });
    } finally { await f.cleanup(); }
  });

  it('rechecks cards when a listing expires while the model is composing its reply', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      await store.rows.updateOne({ datasetId: dataset._id, location: 'Marina' }, { $set: {
        'data.status': 'active', 'data.updated_at': '2026-11-27T10:00:00Z',
      } });
      let clock = now();
      const engine = createEngine({ store, defaultTimezone: 'UTC', listingMaxAgeDays: 1, now: () => clock,
        llm: async (request) => {
          const result = request.messages.find((message) => message.role === 'tool');
          if (!result) return { text: null, toolCalls: [call('search_listings', { location: 'Marina' })] };
          expect(JSON.parse(result.content)).toMatchObject({ count: 1 });
          clock = new Date(clock.getTime() + 1);
          return { text: 'Marina is available.', toolCalls: [] };
        },
      });
      expect(await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'expires', text: 'Show Marina.' })).toEqual({
        text: "I couldn't verify a current match. A Property Agent can check availability for you.", listings: [],
      });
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
      await confirmListings(store, bot._id, 'telegram', '123', listing._id);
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
      expect(await transitionAppointment(store, appointment._id, 'location-shared')).toEqual({ ok: false, reason: 'invalid', current: 'confirmed' });
      expect(await store.appointments.findOne({ _id: appointment._id })).toMatchObject({ state: 'confirmed', locationSharedAt: null });
    } finally { await f.cleanup(); }
  });
  it('does not pass through invented listing prices from an LLM reply', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async () => ({ text: 'Marina studio is AED 999 per month.', toolCalls: [] }) });
      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'x', text: 'My budget is AED 999; find a studio.' });
      expect(reply.text).not.toContain('AED 999');
      expect(reply.listings).toEqual([]);
    } finally { await f.cleanup(); }
  });
  it('rejects a quoted price from a different returned listing than the one named', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => request.messages.some((message) => message.role === 'tool')
        ? { text: 'Downtown studio is AED 5,500 monthly.', toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', {})] } });

      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'quote-mismatch', text: 'Show me listings.' });

      expect(reply.text).toContain('I can only quote the price and payment terms shown');
      expect(reply.listings).toHaveLength(1); // One option at a time (ticket 15).
      expect(reply.listings.find((listing) => listing.location === 'Downtown')?.priceText).toBe('AED 4,000');
      expect(reply.listings.find((listing) => listing.location === 'Downtown')?.payment).toBe('monthly');
    } finally { await f.cleanup(); }
  });
  it.each([
    ['customer budget', 'The Downtown studio is AED 4,321 per month.'],
    ['different listing', 'The Marina 2BHK is AED 5,500 yearly.'],
    ['assistant draft', 'The Downtown studio is AED 4,321 per month.'],
  ])('keeps the selected listing and its card when the model quotes the %s', async (scenario, quote) => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const payment = '4 cheques (AED 1,000 per cheque)';
      await store.rows.updateOne({ datasetId: dataset._id, location: 'Downtown' }, {
        $set: { 'data.rent': '4,000 / month', 'data.terms': payment },
      });
      const llm: AgentLlm = async ({ messages }) => messages.at(-1)?.role === 'tool'
        ? { text: quote, toolCalls: [] }
        : { text: scenario === 'assistant draft' ? quote : null, toolCalls: [call('search_listings', {})] };
      const engine = createEngine({ store, llm, defaultTimezone: 'UTC', now });
      const question = scenario === 'customer budget'
        ? 'My budget is AED 4,321. What is the rent for the Downtown studio?'
        : 'What is the rent for the Downtown studio?';
      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: scenario, text: question });

      expect(reply.text).toContain('I can only quote the price and payment terms shown');
      const card = reply.listings.find(({ location }) => location === 'Downtown');
      expect(card).toMatchObject({ priceText: 'AED 4,000 / month', payment });
      expect(cardCaption(card!)).toContain(`💰 AED 4,000 / month\n💳 ${payment}`);
    } finally { await f.cleanup(); }
  });
  it('does not treat a matching price as valid for a fictional location', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => request.messages.some((message) => message.role === 'tool')
        ? { text: 'Nowhere studio is AED 4,000 monthly.', toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', {})] } });

      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'fictional-location', text: 'Show me listings.' });

      expect(reply.text).toContain('I can only quote the price and payment terms shown');
    } finally { await f.cleanup(); }
  });
  it('does not ground a single returned listing when the reply names another known location', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      await store.bots.updateOne({ _id: bot._id }, { $set: { 'persona.maxResults': 1 } });
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => request.messages.some((message) => message.role === 'tool')
        ? { text: 'Marina studio is AED 4,000 monthly.', toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', {})] } });

      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'single-mismatch', text: 'Show me listings.' });

      expect(reply.listings).toHaveLength(1);
      expect(reply.listings[0]?.location).toBe('Downtown');
      expect(reply.text).toContain('I can only quote the price and payment terms shown');
    } finally { await f.cleanup(); }
  });
  it('accepts a bare rent amount when it matches the selected listing', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => request.messages.some((message) => message.role === 'tool')
        ? { text: 'Downtown studio is 4,000 monthly.', toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', { location: 'Downtown', unit_type: 'studio' })] } });

      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'bare-rent', text: 'Show me a studio.' });

      expect(reply.text).toBe('Downtown studio is 4,000 monthly.');
    } finally { await f.cleanup(); }
  });
  it.each([
    ['What are the payment terms?', 'Downtown studio has monthly payments.', ''],
    ['Can I pay in cheques for the Downtown studio?', 'Let me show you the options.', '  '],
    ['What payment methods are accepted for the Downtown studio?', 'The landlord accepts cash.', 'Bank transfer only'],
  ])('answers %s with the selected listing’s terms', async (question, modelReply, payment) => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      await store.rows.updateOne({ datasetId: dataset._id, location: 'Downtown' }, { $set: { 'data.terms': payment } });
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => request.messages.some((message) => message.role === 'tool')
        ? { text: modelReply, toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', { location: 'Downtown', unit_type: 'studio' })] } });

      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'missing-terms', text: question });

      const text = payment.trim() || 'payment terms are not specified';
      expect(reply.text).toContain(text);
      expect(reply.text).not.toBe(modelReply);
      expect(cardCaption(reply.listings[0]!)).toContain(payment.trim() || 'Payment terms: not specified');
    } finally { await f.cleanup(); }
  });
  it.each([
    ['Can I pay in four cheques for the Downtown studio?', 'Yes, you can pay in four cheques.', /\nPayment in four cheques is not specified for this listing\. Please confirm this with the Property Agent\./],
    ['Can I pay by credit card for the Downtown studio?', 'Yes, cards are fine.', /\nPayment by credit card is not specified for this listing\./],
    ['Can I pay in cash for the Downtown studio?', 'Yes, cash works.', /\nPayment in cash is not specified for this listing\./],
    ['Can I pay by bank transfer for the Downtown studio?', 'Yes, transfers work.', /\nPayment by bank transfer is not specified for this listing\./],
    ['Can I pay quarterly for the Downtown studio?', 'Yes, quarterly works.', /\nQuarterly payment is not specified for this listing\./],
    ['Can I pay in crypto for the Downtown studio?', 'Yes, crypto works.', /\nPayment in crypto is not specified for this listing\./],
    ['Can I pay by card or cash for the Downtown studio?', 'Yes, both work.', /\nPayment by card or payment in cash is not specified for this listing\./],
    ['Can I pay monthly for the Downtown studio?', 'Yes, monthly works.', null],
    // #93: a date is not a payment term, a brand keeps its case, and "via" is a payment question.
    ['Can I pay by the 5th of the month for the Downtown studio?', 'Yes, the 5th works.', null],
    ['Can I pay with Apple Pay for the Downtown studio?', 'Yes, Apple Pay works.', /\nPayment with Apple Pay is not specified for this listing\./],
    ['Can I pay via crypto for the Downtown studio?', 'Yes, crypto works.', /\nPayment via crypto is not specified for this listing\./],
  ])('keeps the unspecified-terms caveat for %s (eval case 10)', async (question, modelReply, caveat) => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const payment = 'Monthly: AED 5,600 | Yearly: AED 63,840 (one payment, 5% off)';
      await store.rows.updateOne({ datasetId: dataset._id, location: 'Downtown' }, { $set: { 'data.terms': payment } });
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => request.messages.some((message) => message.role === 'tool')
        ? { text: modelReply, toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', { location: 'Downtown', unit_type: 'studio' })] } });

      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'unlisted-terms', text: question });

      expect(reply.text).toContain(`Payment terms: ${payment}`);
      expect(reply.text).not.toMatch(/\byes\b/i);
      if (caveat) expect(reply.text).toMatch(caveat);
      else expect(reply.text).not.toMatch(/not specified/i);
    } finally { await f.cleanup(); }
  });
  it.each([
    ['Can I pay a visit to the Downtown studio on December 1 at noon?', false],
    ['Request a viewing of the Downtown studio on December 1 at noon. What are the payment terms?', false],
    ['Request a viewing of the Downtown studio on December 1 at noon. What are the payment terms?', true],
  ])('preserves the viewing result for %s (invalid quote: %s)', async (question, invalidQuote) => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id, 77);
      const listing = await store.rows.findOne({ datasetId: dataset._id, location: 'Downtown' });
      const acknowledgement = 'Your viewing request is waiting for the Property Agent to confirm.';
      const llm: AgentLlm = async ({ messages }) => {
        const last = messages.at(-1);
        if (last?.role === 'tool' && JSON.parse(last.content).ok) {
          return { text: invalidQuote ? `${acknowledgement} Rent is AED 9,999.` : acknowledgement, toolCalls: [] };
        }
        const tool = last?.role === 'tool'
          ? call('book_appointment', { listing_id: String(listing!._id), date: '2026-12-01', time: '12:00' })
          : call('search_listings', { location: 'Downtown' });
        return { text: null, toolCalls: [tool] };
      };
      const engine = createEngine({ store, llm, defaultTimezone: 'UTC', now });
      await confirmListings(store, bot._id, 'console', 'viewing-reply', listing!._id);
      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'viewing-reply', text: question });

      expect(await store.appointments.countDocuments({ botId: bot._id, state: 'requested' })).toBe(1);
      if (invalidQuote) {
        expect(reply.text).toMatch(/^Your viewing request for .+ is waiting for the Property Agent to confirm\.\n\n/);
        expect(reply.text).not.toContain('9,999');
      } else {
        expect(reply.text).toBe(acknowledgement);
      }
    } finally { await f.cleanup(); }
  });
  it('preserves grounded comparisons across multiple cards when asked about payment options', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const text = 'The Downtown studio is AED 4,000 monthly. The Marina 2BHK is AED 5,500 yearly.';
      const llm: AgentLlm = async ({ messages }) => messages.at(-1)?.role === 'tool'
        ? { text, toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', {})] };
      const engine = createEngine({ store, llm, defaultTimezone: 'UTC', now });
      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'compare-payment', text: 'What are the payment options for these listings?' });
      expect(reply.listings).toHaveLength(1); // One card at a time (ticket 15); the grounded comparison text is kept.
      expect(reply.text).toBe(text);
    } finally { await f.cleanup(); }
  });
  it('allows the exact AED price and supplied payment terms for the uniquely named listing', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => request.messages.some((message) => message.role === 'tool')
        ? { text: 'Downtown studio is AED 4,000 monthly.', toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', {})] } });

      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'quote-match', text: 'Show me listings.' });

      expect(reply.text).toBe('Downtown studio is AED 4,000 monthly.');
      expect(reply.listings.find((listing) => listing.location === 'Downtown')).toMatchObject({ priceText: 'AED 4,000', payment: 'monthly' });
    } finally { await f.cleanup(); }
  });
  it('reports duplicate legacy appointment keys before adding the unique index', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
      const duplicate = {
        botId: bot._id, listingId: listing._id!, listingSummary: 'Marina 2BHK',
        customer: { channel: 'telegram', chatId: 'legacy-duplicate', name: null },
        scheduledFor: new Date('2026-12-01T12:00:00Z'), state: 'requested' as const,
        agentNotifiedAt: null, locationPromptMessageId: null, createdAt: now(), decidedAt: null, locationSharedAt: null,
      };
      await store.appointments.insertMany([duplicate, { ...duplicate }]);

      await expect(ensureAgentsIndexes(store)).rejects.toThrow(/duplicate legacy viewing requests/);
      await store.appointments.updateMany({ botId: bot._id }, { $set: { state: 'declined' } });
      await expect(ensureAgentsIndexes(store)).resolves.toBeUndefined();
    } finally { await f.cleanup(); }
  });
  it.each([
    ['two prices', 'Downtown studio is AED 4,000 monthly and Marina 1 BHK is AED 5,500 yearly.', true],
    ['swapped prices', 'Downtown studio is AED 5,500 monthly and Marina 1 BHK is AED 4,000 yearly.', false],
    ['clarification', 'Do you prefer monthly or yearly payments?', true],
    ['brief clarification', 'Monthly or yearly payments?', true],
    ['clarification with a request', 'Can you tell me whether you prefer monthly or yearly payments?', true],
    ['contract duration', 'Downtown studio is AED 4,000 monthly with a minimum 1 year contract.', true],
    ['viewing lead time', 'I can arrange a viewing in 1 week.', true],
    ['notice duration', 'The lease requires 1 month notice.', true],
    ['unsupported bare monthly price', 'Marina 1 BHK is 6200 per month.', false],
    ['duration with unsupported bare price', 'You can view in 1 week and rent it for 6200 per month.', false],
    ['unsupported bare monthly shorthand', 'You can rent it for 6200 month.', false],
    ['numeric price', 'Marina 1 BHK is AED 5,500 yearly.', true],
    ['invented AED price', 'Marina 1 BHK is AED 5,501 yearly.', false],
    ['deposit', 'Downtown studio has a deposit of AED 2,000.', true],
    ['bare deposit', 'Downtown studio has a deposit of 2,000.', true],
    ['deposit without a lead-in', 'Downtown studio deposit is 2,000.', true],
    ['incorrect bare deposit', 'Downtown studio has a deposit of 2,001.', false],
    ['rent as deposit', 'Downtown studio has a deposit of AED 4,000.', false],
    ['cheques', 'Downtown studio is payable in four cheques.', true],
    ['incorrect cheques', 'Downtown studio is payable in one cheque.', false],
    ['incorrect spelled-out cheques', 'Downtown studio is payable in thirteen cheques.', false],
    ['installments', 'Downtown studio has three installments.', true],
    ['incorrect installments', 'Downtown studio has two installments.', false],
    ['deposit percentage', 'Downtown studio has a 5% deposit.', true],
    ['incorrect percentage', 'Downtown studio has a 10% deposit.', false],
    ['incorrect spelled-out percentage', 'Downtown studio has a ten percent deposit.', false],
    ['cheque amount', 'Downtown studio is AED 1,000 per cheque.', true],
    ['amount per cheque', 'Downtown studio is 1,000 per cheque.', true],
    ['each cheque amount', 'Each cheque is AED 1,000.', true],
    ['cheque amount after label', 'Downtown studio has 4 cheques of AED 1,000.', true],
    ['incorrect bare cheque amount', 'Downtown studio has cheques of 1,001.', false],
    ['rent as cheque amount', 'Downtown studio is AED 4,000 per cheque.', false],
    ['two unit types in one area', 'Marina studio is AED 4,000 monthly and the 1 BHK is AED 5,500 yearly.', true],
  ])('grounds %s against the mapped facts', async (scenario, text, allowed) => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      await store.rows.updateOne({ datasetId: dataset._id, location: 'Downtown' }, { $set: {
        'data.terms': 'monthly; 4 cheques (AED 1,000 per cheque) or 3 installments; 5% deposit (AED 2,000)',
        ...(scenario === 'two unit types in one area' ? { location: 'Marina', 'data.area': 'Marina' } : {}),
      } });
      await store.rows.updateOne({ datasetId: dataset._id, location: 'Marina' }, { $set: { unitType: '1BHK', 'data.type': '1BHK', 'data.rent': '5500' } });
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => scenario.includes('clarification') || request.messages.some((message) => message.role === 'tool')
        ? { text, toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', {})] } });
      const question = scenario === 'each cheque amount' ? 'How much is each cheque for the Downtown studio?' : 'Show me listings.';
      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: scenario, text: question });
      expect(reply.text).toBe(allowed ? text : "Sorry, I can only quote the price and payment terms shown for a specific listing. Tell me which listing you mean and I'll check it.");
    } finally { await f.cleanup(); }
  });
  it.each([
    ['AED 9,800 per month', true],
    ['AED 111,720 per year', true],
    ['AED 9,800 per year', false],
    ['AED 111,720 per month', false],
    ['Yearly: AED 9,800', false],
    ['The monthly rent is AED 111,720', false],
    ['The monthly rent is AED 9,800', true],
    ['Yearly: AED 9,800 per month', false],
    ['Monthly: AED 9,800 | Yearly: AED 111,720', true],
    ['Monthly: AED 9,800, Yearly: AED 111,720', true],
    ['Monthly AED 111,720', false],
    ['Monthly AED 9,800', true],
    ['monthly rent AED 111,720', false],
    ['monthly rent AED 9,800', true],
    ['AED 111,720 every month', false],
    ['AED 9,800 every month', true],
    ['AED 111,720 each month', false],
    ['AED 9,800 each month', true],
    ['AED 111,720 paid monthly', false],
    ['AED 9,800 paid monthly', true],
    ['AED 111,720 per-month', false],
    ['AED 9,800 per-month', true],
    ['the yearly option is AED 9,800', false],
    ['the yearly option is AED 111,720', true],
    ['AED 9,800 p.a.', false],
    ['AED 111,720 p.a.', true],
    ['AED 9,800 for the year', false],
    ['AED 111,720 for the year', true],
    // These yearly suffixes must match the AED 111,720 yearly option.
    ['AED 9,800 per annum', false],
    ['AED 111,720 per annum', true],
    ['AED 9,800 pa', false],
    ['AED 111,720 pa', true],
    ['AED 9,800 for a year', false],
    ['AED 111,720 for a year', true],
    ['AED 9,800 for the whole year', false],
    ['AED 111,720 for the whole year', true],
    // Payment wording and punctuation still bind these suffixes to the AED 9,800 monthly option.
    ['AED 111,720 paid every month', false],
    ['AED 9,800 paid every month', true],
    ['AED 111,720, paid monthly', false],
    ['AED 9,800, paid monthly', true],
    ['AED 111,720 (monthly)', false],
    ['AED 9,800 (monthly)', true],
    ['AED 111,720 - monthly', false],
    ['AED 9,800 - monthly', true],
    ['AED 111,720 per calendar month', false],
    ['AED 9,800 per calendar month', true],
    ['AED 111,720 in monthly rent', false],
    ['AED 9,800 in monthly rent', true],
    ...['pcm', 'pm', 'p.m.', 'p/m', 'a calendar month', 'per months', 'per mensem'].flatMap((suffix) => [
      [`AED 111,720 ${suffix}`, false],
      [`AED 9,800 ${suffix}`, true],
    ] as const),
    ...[
      ' p/a', ' / annum', ' annum', ' py', ' per anum', ' for one year', ' for the full year', ' for the entire year',
      ' for 12 months', ' for twelve months', '/12 months', ' (12 months)',
    ].flatMap((suffix) => [
      [`AED 9,800${suffix}`, false],
      [`AED 111,720${suffix}`, true],
    ] as const),
    ['AED 9,800 p.m. or AED 111,720 p/a', true],
    ['AED 9,800 pcm or AED 111,720 pm', false],
    ['AED 111,720 pcm', false],
    ['AED 9,800 pcm', true],
    ['AED 111,720 pm', false],
    ['AED 9,800 pm', true],
    ['AED 111,720 p.m.', false],
    ['AED 9,800 p.m.', true],
    ['AED 111,720 p/m', false],
    ['AED 9,800 p/m', true],
    ['AED 9,800 per mensem', true],
    ['AED 111,720 per mensem', false],
    ['AED 9,800 p/a', false],
    ['AED 111,720 p/a', true],
    ['AED 9,800 / annum', false],
    ['AED 111,720 / annum', true],
    ['AED 9,800 py', false],
    ['AED 111,720 py', true],
    ['AED 111,720 for one year', true],
    ['AED 9,800 for one year', false],
    ['AED 111,720 for the full year', true],
    ['AED 111,720 for the entire year', true],
    ['AED 111,720 for 12 months', true],
    ['AED 111,720 for twelve months', true],
    ['AED 111,720/12 months', true],
    ['AED 111,720 (12 months)', true],
    ['AED 111,720 a calendar month', false],
    ['AED 9,800 a calendar month', true],
    ['AED 9,800 per months', true],
    ['AED 111,720 per months', false],
    ["It's 9,900 dirhams a month", false],
    ['9,900 dirhams monthly', false],
    ['9,800 dirhams monthly', true],
    ['Rent is 9,900', false],
    ['The price is 9,900', false],
    ['The price is 111,720', true],
    ['The lease is 1 year for 9,900', false],
    ['The lease is 1 year at 9,900', false],
    ['The lease is 1 year and costs 9900', false],
    ['Marina 2BHK: 9,900', false],
    ['Rent: 9,900', false],
    ['Price - 9,900', false],
    ['Rent = 9,900', false],
    ['Rent was 9,900', false],
    ['Rent will be 9,900', false],
    ['Rent is only 9,900', false],
    ['Rent is roughly 9,900', false],
    ["It's 9,900", false],
    ['Only 9,900', false],
    ['Around 9,900', false],
    ['You pay 9,900', false],
    ['Asking 9,900', false],
    ['Priced 9,900', false],
    ['Listed 9,900', false],
    ['Rent: 9.9k', false],
    ['9,900 UAE dirhams', false],
    ['AED 111,720/mth', false],
    ['AED 9,800/mth', true],
    ['AED 111,720 per mth', false],
    ['AED 9,800 per mon', true],
    ['AED 111,720 per mon', false],
    ['AED 9,800 /m', true],
    ['AED 111,720 pmth', false],
    ['AED 111,720 p.c.m.', false],
    ['AED 9,800 p.c.m.', true],
    ['AED 9,800 p.y.', false],
    ['AED 111,720 p.y.', true],
    ['AED 111,720 for a full year', true],
    ['AED 9,800 for a full year', false],
    ['AED 111,720 per anno', true],
    ['AED 9,800 per anno', false],
    ['Rent is 9,900 - lease is 1 year', false],
    ['Rent is 9,900 lease', false],
    ['The rent is 9,900-term', false],
    ['Rent in 9,900', false],
    ['Rent after 9,900', false],
    ['Payable within 9,900', false],
    ['Rent is 9,800', true],
    ['Rent is 9,800 monthly', true],
    ['The lease is 12 months', true],
    ['The lease is 1-year', true],
    ['The lease is 2 years', true],
    ['The deposit is 2,000', false],
    ['Cheques of 1,001', false],
    ['Agency fee is AED 4,000', false],
    ['DEWA deposit AED 2,000', false],
    ['service fee 500', false],
    // An explicit but unbound or unsupported cadence cannot fall back to amount-only matching.
    ['AED 9,800 under an arrangement that bills yearly', false],
    ['AED 111,720 under an arrangement that bills monthly', false],
    ['AED 9,800 every two months', false],
    ['AED 9,800 daily', false],
    ['AED 111,720 month', false],
    // A lease duration can accompany a supported quote, but cannot hide an unsupported price.
    ['The lease is 1 year', true],
    ['AED 9,800. The lease is 1 year', true],
    ['AED 9,801. The lease is 1 year', false],
    ['The lease is 6200 year', false],
    ['The lease is 1 year and the rent is 6200 per annum', false],
    ['AED 9,800 with a 1-year lease', true],
    ['AED 9,800. You can view it in 1 month', true],
    ['AED 9,800. I can arrange viewings every month', true],
  ] as const)('grounds the payment period in %s', async (quote, allowed) => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      await store.rows.updateOne({ datasetId: dataset._id, location: 'Marina' }, { $set: {
        'data.rent': 'AED 9,800 / month',
        'data.terms': 'Monthly: AED 9,800 | Yearly: AED 111,720 (one payment, 5% off)',
      } });
      const text = `Marina 2BHK. ${quote}${quote.endsWith('.') ? '' : '.'}`;
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => request.messages.at(-1)?.role === 'tool'
        ? { text, toolCalls: [] }
        : { text: null, toolCalls: [call('search_listings', { location: 'Marina' })] } });
      const reply = await engine.handleMessage({ botId: bot._id, channel: 'console', chatId: quote, text: 'What is the Marina 2BHK price?' });
      expect(reply.text).toBe(allowed ? text : "Sorry, I can only quote the price and payment terms shown for a specific listing. Tell me which listing you mean and I'll check it.");
    } finally { await f.cleanup(); }
  });
  it('grounds follow-up quotes without new cards and excludes withdrawn Listings', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => {
        const question = request.messages.at(-1);
        if (question?.role === 'tool') return { text: 'Here are some options.', toolCalls: [] };
        if (question?.content === 'Show me options.') return { text: null, toolCalls: [call('search_listings', {})] };
        return { text: 'The Downtown studio is AED 4,000 monthly.', toolCalls: [] };
      } });
      const send = (text: string) => engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'follow-up', text });
      expect((await send('Show me options.')).listings).toHaveLength(1); // One option at a time (ticket 15).
      expect(await send('What was the studio price?')).toEqual({ text: 'The Downtown studio is AED 4,000 monthly.', listings: [] });
      await store.rows.updateOne({ datasetId: dataset._id, location: 'Downtown' }, { $set: { archived: true } });
      expect((await send('Can you repeat the price?')).text).toContain('I can only quote');
    } finally { await f.cleanup(); }
  });
  it('resolves a follow-up about the last card without borrowing a price from older cards', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async ({ messages }) => {
        const last = messages.at(-1);
        if (last?.role === 'tool') return { text: 'Here is a listing.', toolCalls: [] };
        const location = /^Show (Marina|Downtown)\.$/.exec(last?.content ?? '')?.[1];
        if (location) return { text: null, toolCalls: [call('search_listings', { location })] };
        return { text: last?.content === 'What does it cost?' ? 'AED 4,000 monthly.' : 'Marina 2BHK is AED 5,500 yearly.', toolCalls: [] };
      } });
      const send = (text: string) => engine.handleMessage({ botId: bot._id, channel: 'console', chatId: 'last-card', text });
      expect((await send('Show Marina.')).listings[0]?.location).toBe('Marina');
      expect((await send('Show Downtown.')).listings[0]?.location).toBe('Downtown');
      expect((await send('What does it cost?')).text).toBe('AED 4,000 monthly.');
      expect((await send('How much is that listing?')).text).toContain('I can only quote');
    } finally { await f.cleanup(); }
  });
  it('allows a new request after decline while retaining replay identity across decisions', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const dataset = await fixtureDataset(store, f.dir);
      const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
      const bot = await fixtureBot(store, dataset._id, 77);
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => {
        const last = request.messages.at(-1);
        return last?.role === 'tool'
          ? { text: JSON.parse(last.content).status, toolCalls: [] }
          : { text: null, toolCalls: [call('book_appointment', { listing_id: String(listing._id), date: '2026-12-01', time: '12:00' })] };
      } });
      await confirmListings(store, bot._id, 'telegram', 'rebook', listing._id);
      const send = (requestId: string) => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId: 'rebook', text: 'Book this viewing.', requestId });
      expect((await send('31')).text).toBe('requested');
      expect((await send('32')).text).toBe('requested');
      const first = (await store.appointments.findOne({ botId: bot._id }))!;
      await transitionAppointment(store, first._id, 'declined');
      expect((await send('31')).text).toBe('declined');
      expect((await send('32')).text).toBe('declined');
      expect((await send('33')).text).toBe('requested');
      expect((await send('33')).text).toBe('requested');
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(2);
    } finally { await f.cleanup(); }
  });
  it('starts without the open-viewing index when a reschedule left a duplicate, and adds it once resolved (#76)', async () => {
    const store = createAgentsStore(database().db);
    // useMemoryMongo keeps indexes between tests, so start from a database without the index under test.
    if (await store.appointments.indexExists(OPEN_APPOINTMENT_INDEX)) await store.appointments.dropIndex(OPEN_APPOINTMENT_INDEX);
    const base = {
      botId: new ObjectId(), listingId: new ObjectId(), listingSummary: 'Marina 2BHK',
      customer: { channel: 'telegram', chatId: 'legacy-open', name: null },
      scheduledFor: new Date('2026-12-01T12:00:00Z'), agentNotifiedAt: null, locationPromptMessageId: null, createdAt: now(), decidedAt: null, locationSharedAt: null,
    };
    await store.appointments.insertMany([{ ...base, state: 'requested' as const }, { ...base, state: 'reschedule-requested' as const, stateBeforeReschedule: 'confirmed' as const }]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(ensureAgentsIndexes(store)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(OPEN_APPOINTMENT_INDEX));
      expect(await store.appointments.indexExists(OPEN_APPOINTMENT_INDEX)).toBe(false);
      await store.appointments.updateOne({ state: 'requested', 'customer.chatId': 'legacy-open' }, { $set: { state: 'declined' } });
      await ensureAgentsIndexes(store);
      expect(await store.appointments.indexExists(OPEN_APPOINTMENT_INDEX)).toBe(true);
    } finally { warn.mockRestore(); }
  });
  it('does not book the same viewing again while its reschedule is pending, so a later Decline restores it (#76)', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const dataset = await fixtureDataset(store, f.dir);
      const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
      const bot = await fixtureBot(store, dataset._id, 77);
      const scheduledFor = new Date('2026-12-01T12:00:00Z');
      const customer = { channel: 'telegram', chatId: 'pending-move', name: null };
      const base = { botId: bot._id, listingId: listing._id!, listingSummary: '2BHK in Marina', customer, scheduledFor, agentNotifiedAt: now(), locationPromptMessageId: null, createdAt: now(), decidedAt: now(), locationSharedAt: null };
      const id = (await store.appointments.insertOne({ ...base, state: 'confirmed' })).insertedId;
      const moving = await requestReschedule(store, id, new Date('2026-12-02T13:00:00Z'));
      expect(moving.ok).toBe(true);
      const token = (await store.appointments.findOne({ _id: id }))!.rescheduleToken!;

      const results: any[] = [];
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => {
        const last = request.messages.at(-1);
        if (last?.role === 'tool') { results.push(JSON.parse(last.content)); return { text: 'ok', toolCalls: [] }; }
        return { text: null, toolCalls: [call('book_appointment', { listing_id: String(listing._id), date: '2026-12-01', time: '12:00' })] };
      } });
      await confirmListings(store, bot._id, 'telegram', 'pending-move', listing._id!);
      await engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId: 'pending-move', text: 'Book it at the original time.', requestId: 'again-1' });
      expect(results.at(-1)).toMatchObject({ ok: true, status: 'reschedule-requested' });
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(1);
      // The index, not only the lookup, holds the line against a concurrent insert.
      await expect(store.appointments.insertOne({ ...base, state: 'requested' })).rejects.toMatchObject({ code: 11000 });

      const declined = await decideReschedule(store, id, token, false);
      expect(declined).toMatchObject({ ok: true, appointment: { state: 'confirmed', scheduledFor } });
    } finally { await f.cleanup(); }
  });
  it('creates distinct Appointments from one inbound message and replays each exact request independently', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      // Simulate upgrading a database that already enforced message-only uniqueness.
      await store.appointments.createIndex(
        { botId: 1, 'customer.channel': 1, 'customer.chatId': 1, requestIds: 1 },
        { unique: true, name: 'appointment_inbound_request_unique', partialFilterExpression: { requestIds: { $type: 'string' } } },
      );
      await ensureAgentsIndexes(store);
      const dataset = await fixtureDataset(store, f.dir);
      const marina = (await store.rows.findOne({ datasetId: dataset._id, location: 'Marina' }))!;
      const downtown = (await store.rows.findOne({ datasetId: dataset._id, location: 'Downtown' }))!;
      const bot = await fixtureBot(store, dataset._id, 77);
      const bookings = [[marina._id, '12:00'], [downtown._id, '13:00'], [marina._id, '13:00']] as const;
      const notifications: string[] = [];
      let clock = now();
      const engine = createEngine({
        store, defaultTimezone: 'UTC', now: () => clock,
        hooks: { appointmentRequested: async (appointment) => { notifications.push(String(appointment._id)); } },
        llm: async (request) => {
          const results = request.messages.filter((message) => message.role === 'tool');
          if (results.length) return { text: results.map(({ content }) => JSON.parse(content).status).join(', '), toolCalls: [] };
          return { text: null, toolCalls: bookings.map(([id, time], index) => ({
            ...call('book_appointment', { listing_id: String(id), date: '2026-12-01', time }), id: `book-${index}`,
          })) };
        },
      });
      await confirmListings(store, bot._id, 'telegram', 'multi-book', marina._id, downtown._id);
      const send = () => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId: 'multi-book', text: 'Book all three viewings.', requestId: '45' });
      expect((await send()).text).toBe('requested, requested, requested');
      const appointments = await store.appointments.find({ botId: bot._id }).sort({ _id: 1 }).toArray();
      expect(appointments.map(({ listingId, scheduledFor }) => [String(listingId), scheduledFor.toISOString()])).toEqual(
        bookings.map(([id, time]) => [String(id), `2026-12-01T${time}:00.000Z`]),
      );
      await transitionAppointment(store, appointments[1]!._id, 'declined');
      expect((await send()).text).toBe('requested, declined, requested');
      await store.rows.updateOne({ _id: downtown._id }, { $set: { archived: true } });
      clock = new Date('2026-12-02T10:00:00Z');
      expect((await send()).text).toBe('requested, declined, requested');
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(3);
      expect(notifications).toHaveLength(3);
    } finally { await f.cleanup(); }
  });
  it('replays the same message, Listing and time but books and notifies again when the time changes', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const dataset = await fixtureDataset(store, f.dir);
      const listing = (await store.rows.findOne({ datasetId: dataset._id, location: 'Marina' }))!;
      const bot = await fixtureBot(store, dataset._id, 77);
      const notifications: string[] = [];
      let time = '12:00';
      const engine = createEngine({
        store, defaultTimezone: 'UTC', now,
        hooks: { appointmentRequested: async (appointment) => { notifications.push(String(appointment._id)); } },
        llm: async (request) => {
          const last = request.messages.at(-1);
          return last?.role === 'tool'
            ? { text: JSON.parse(last.content).status, toolCalls: [] }
            : { text: null, toolCalls: [call('book_appointment', { listing_id: String(listing._id), date: '2026-12-01', time })] };
        },
      });
      await confirmListings(store, bot._id, 'telegram', 'changed-time', listing._id);
      const send = () => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId: 'changed-time', text: 'Book this viewing.', requestId: '47' });
      const appointments = () => store.appointments.find({ botId: bot._id }).sort({ scheduledFor: 1 }).toArray();

      expect((await send()).text).toBe('requested');
      const original = await appointments();
      expect(original).toHaveLength(1);
      expect((await send()).text).toBe('requested');
      expect(await appointments()).toEqual(original);
      expect(notifications).toEqual(original.map(({ _id }) => String(_id)));

      time = '13:00';
      expect((await send()).text).toBe('requested');
      const revised = await appointments();
      expect(revised.map(({ listingId, scheduledFor }) => [listingId, scheduledFor.toISOString()])).toEqual([
        [listing._id, '2026-12-01T12:00:00.000Z'],
        [listing._id, '2026-12-01T13:00:00.000Z'],
      ]);
      expect(revised[0]).toEqual(original[0]);
      expect((await send()).text).toBe('requested');
      expect(await appointments()).toEqual(revised);
      expect(notifications).toEqual(revised.map(({ _id }) => String(_id)));
    } finally { await f.cleanup(); }
  });
  it('deduplicates concurrent booking replays but permits a distinct customer', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      await ensureAgentsIndexes(store);
      const dataset = await fixtureDataset(store, f.dir);
      const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
      const bot = await fixtureBot(store, dataset._id, 77);
      let arrivals = 0;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (request) => {
        if (request.messages.some((message) => message.role === 'tool')) return { text: 'The request is waiting for confirmation.', toolCalls: [] };
        arrivals++;
        if (arrivals === 2) release();
        await barrier;
        return { text: null, toolCalls: [call('book_appointment', { listing_id: String(listing._id), date: '2026-12-01', time: '12:00' })] };
      } });
      for (const chatId of ['same-customer', 'different-customer']) await confirmListings(store, bot._id, 'telegram', chatId, listing._id);
      const send = (chatId: string) => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId, text: 'Book this viewing.', requestId: '46' });

      const replies = await Promise.all([send('same-customer'), send('same-customer')]);

      expect(replies.every((reply) => reply.text.includes('waiting for confirmation'))).toBe(true);
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(1);
      await send('different-customer');
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(2);
    } finally { await f.cleanup(); }
  });
  it('shows one option at a time, confirms the choice, and refuses booking until it is confirmed', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id, 77);
      await store.rows.insertOne({ datasetId: dataset._id, index: 3, data: { area: 'Marina', type: '2BHK', rent: 'AED 6,500', photos: '', terms: 'yearly' }, location: 'Marina', unitType: '2BHK', price: 6500, images: [] });
      let mode: 'search' | 'book' = 'search';
      let bookId = '';
      const results: any[] = [];
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, llm: async (r) => {
        const last = r.messages.at(-1)!;
        if (last.role === 'tool') { results.push(JSON.parse(last.content)); return { text: 'AED 999 invented', toolCalls: [] }; }
        return { text: null, toolCalls: [mode === 'search' ? call('search_listings', { location: 'Marina' }) : call('book_appointment', { listing_id: bookId, date: '2026-12-01', time: '12:00' })] };
      } });
      const input = (text: string) => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId: '101', text });
      const first = await input('Marina');
      expect(first.listings).toHaveLength(1);
      expect(first.actions).toEqual(['show_another', 'like_this']);
      expect(first.text).not.toContain('999');
      bookId = first.listings[0]!.id;
      mode = 'book';
      const refused = await input('book it');
      expect(results.at(-1)).toMatchObject({ ok: false, needsConfirmation: true });
      expect(refused.text).toContain('please confirm the Listing');
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(0);
      const second = await input('No, keep looking');
      expect(second.listings).toHaveLength(1);
      expect(second.listings[0]!.id).not.toBe(first.listings[0]!.id);
      const end = await input('Show another');
      expect(end).toMatchObject({ listings: [], text: expect.stringContaining('all the options') });
      const choice = await input('the first one');
      expect(choice.actions).toEqual(['yes_choice', 'no_choice']);
      expect(choice.text).toContain(first.listings[0]!.priceText);
      expect(choice.text).toContain('yearly');
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(0);
      expect((await input('Yes, that one')).text).toMatch(/viewing/);
      const state = await store.chatStates.findOne({ botId: bot._id, chatId: '101' });
      expect(state?.confirmedChoices.map(String)).toEqual([first.listings[0]!.id]);
      bookId = second.listings[0]!.id;
      await input('book the other one');
      expect(results.at(-1)).toMatchObject({ ok: false, needsConfirmation: true });
      bookId = first.listings[0]!.id;
      await input('book it');
      expect(results.at(-1)).toMatchObject({ ok: true, status: 'requested' });
      expect(await store.appointments.countDocuments({ botId: bot._id })).toBe(1);
      const history = await store.messages.find({ botId: bot._id, chatId: '101', role: 'bot' }).sort({ _id: 1 }).toArray();
      expect(history.slice(0, 3).map((m) => m.listingIds.map(String))).toEqual([[first.listings[0]!.id], [], [second.listings[0]!.id]]);
      await engine.resetChat(bot._id, 'telegram', '101');
      expect(await store.chatStates.countDocuments({ botId: bot._id })).toBe(0);
    } finally { await f.cleanup(); }
  });
  it('lets only the owning Customer request a reschedule and keeps the confirmed time until the Property Agent decides', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      const bot = await fixtureBot(store, dataset._id, 77);
      const listing = (await store.rows.findOne({ datasetId: dataset._id }))!;
      const scheduledFor = new Date('2026-12-01T12:00:00Z');
      const id = (await store.appointments.insertOne({ botId: bot._id, listingId: listing._id, listingSummary: '2BHK in Marina', customer: { channel: 'telegram', chatId: '101', name: null }, scheduledFor, state: 'confirmed', agentNotifiedAt: now(), locationPromptMessageId: null, createdAt: now(), decidedAt: now(), locationSharedAt: null })).insertedId;
      let date = '2026-12-02';
      const results: any[] = [];
      const requested: string[] = [];
      const offered: string[][] = [];
      const engine = createEngine({ store, defaultTimezone: 'UTC', now, hooks: { rescheduleRequested: async (a) => { requested.push(String(a._id)); } }, llm: async (r) => {
        offered.push((r.tools ?? []).map((t) => t.function.name));
        const last = r.messages.at(-1)!;
        if (last.role === 'tool') { results.push(JSON.parse(last.content)); return { text: 'Done.', toolCalls: [] }; }
        return { text: null, toolCalls: [call('request_reschedule', { appointment_id: String(id), date, time: '13:00' })] };
      } });
      const send = (chatId: string) => engine.handleMessage({ botId: bot._id, channel: 'telegram', chatId, text: 'Can we move it?' });
      const stranger = await send('202');
      expect(offered.at(-1)).not.toContain('request_reschedule');
      expect(stranger.text).not.toContain('move the viewing was sent');
      date = '2026-01-01';
      expect((await send('101')).text).toContain("I couldn't request that change");
      expect(results.at(-1)).toMatchObject({ ok: false });
      date = '2026-12-02';
      const ok = await send('101');
      expect(results.at(-1)).toMatchObject({ ok: true, status: 'reschedule-requested' });
      expect(ok.text).toContain('stands while the Property Agent reviews');
      const pending = (await store.appointments.findOne({ _id: id }))!;
      expect(pending).toMatchObject({ _id: id, listingId: listing._id, scheduledFor, state: 'reschedule-requested', previousAt: scheduledFor, requestedAt: new Date('2026-12-02T13:00:00Z'), stateBeforeReschedule: 'confirmed' });
      expect(requested).toEqual([String(id)]);
      expect(offered.at(-1)).toEqual(expect.arrayContaining(['search_listings', 'book_appointment']));
      await send('101');
      expect(offered.at(-1)).not.toContain('request_reschedule');
      expect(requested).toHaveLength(1);
      for (const state of ['requested', 'declined'] as const) {
        await store.appointments.updateOne({ _id: id }, { $set: { state } });
        await send('101');
        expect(offered.at(-1)).not.toContain('request_reschedule');
      }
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
