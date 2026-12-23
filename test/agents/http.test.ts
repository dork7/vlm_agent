import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/server.ts';
import { hashPassword } from '../../src/users.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { createAgentsStore, fixtureBot, fixtureDataset } from './helpers.ts';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';

const auth = (user: string, pass: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
const form = (body: Record<string, string>) => ({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams(body).toString() });

describe('Agents console HTTP', () => {
  const database = useMemoryMongo({ replicaSet: true });
  let server: FastifyInstance;
  let dir: string;
  const store = () => createAgentsStore(database().db);
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agents-http-'));
    const engine = createEngine({ store: store(), defaultTimezone: 'UTC', llm: async () => ({ text: 'Hello from test chat', toolCalls: [] }) });
    server = buildServer({ logger: false, inventory: { items: [], apiKey: 'unused' }, agents: { database: database(), store: store(), engine, datasetDir: dir, defaultTimezone: 'UTC' } });
    await server.ready();
  });
  afterAll(async () => { await server?.close(); if (dir) await rm(dir, { recursive: true, force: true }); });
  const user = async () => (await database().users.insertOne({ username: 'alice', password: hashPassword('correct'), isAdmin: true, channelIdentities: [], createdAt: new Date() })).insertedId;
  const credentials = auth('alice', 'correct');
  const get = (url: string, headers: Record<string, string> = credentials) => server.inject({ method: 'GET', url, ...(headers ? { headers } : {}) });
  const post = (url: string, body: Record<string, string>) => server.inject({ method: 'POST', url, ...form(body), headers: { ...form(body).headers, ...credentials } });

  it('requires explicit operator credentials', async () => {
    expect((await get('/agents', {})).statusCode).toBe(401);
    await user();
    expect((await get('/agents', auth('alice', 'wrong'))).statusCode).toBe(401);
    expect((await get('/agents', {})).statusCode).toBe(401);
    expect((await get('/agents')).statusCode).toBe(200);
  });
  it('preserves bot form input on validation errors and masks saved tokens', async () => {
    await user();
    const invalid = await post('/agents/bots', { name: 'My Test Bot', token: 'wrong', guide: 'Ask for Marina', temperature: '9', maxResults: '0' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toContain('My Test Bot');
    expect(invalid.body).toContain('Ask for Marina');
    const created = await post('/agents/bots', { name: 'Homes', token: '123456:abcdefghij', guide: '# Ask for an area', temperature: '0.4', maxResults: '2' });
    expect(created.statusCode).toBe(303);
    const bot = (await store().bots.findOne({ name: 'Homes' }))!;
    const page = await get(`/agents/bots/${bot._id}`);
    expect(page.body).toContain('# Ask for an area');
    expect(page.body).toContain('••••••••ghij');
    expect(page.body).not.toContain('123456:abcdefghij');
    const edited = await post(`/agents/bots/${bot._id}`, { name: 'Homes', token: '', guide: '# New guide' });
    expect(edited.statusCode).toBe(303);
    expect((await store().bots.findOne({ _id: bot._id }))?.guide).toBe('# New guide');
  });
  it('supports test chat reset, scoped paginated logs, and appointment filters', async () => {
    const owner = await user();
    const a = await fixtureBot(store(), null);
    const b = await fixtureBot(store(), null);
    const chat = await server.inject({ method: 'POST', url: `/agents/bots/${a._id}/test-chat`, headers: credentials, payload: { text: 'Hi' } });
    expect(chat.statusCode).toBe(200);
    expect(chat.json().text).toBe('Hello from test chat');
    for (let i = 0; i < 23; i++) await store().messages.insertOne({ botId: a._id, channel: 'telegram', chatId: '123', role: 'customer', text: `entry ${i}`, listingIds: [], createdAt: new Date(Date.now() + i) });
    await store().messages.insertOne({ botId: b._id, channel: 'telegram', chatId: '999', role: 'customer', text: 'OTHER BOT SECRET', listingIds: [], createdAt: new Date() });
    const logs = await get(`/agents/bots/${a._id}/logs?page=2&chat=123`);
    expect(logs.statusCode).toBe(200);
    expect(logs.body).toContain('entry 0');
    expect(logs.body).not.toContain('OTHER BOT SECRET');
    await server.inject({ method: 'POST', url: `/agents/bots/${a._id}/test-chat/reset`, headers: credentials });
    expect(await store().messages.countDocuments({ botId: a._id, channel: 'console', chatId: String(owner) })).toBe(0);
    expect(await store().messages.countDocuments({ botId: a._id, channel: 'telegram' })).toBe(23);
    await store().appointments.insertOne({ botId: a._id, listingId: b._id, listingSummary: 'Requested place', customer: { channel: 'telegram', chatId: '1', name: null }, scheduledFor: new Date(), state: 'requested', agentNotifiedAt: null, locationPromptMessageId: null, createdAt: new Date(), decidedAt: null, locationSharedAt: null });
    await store().appointments.insertOne({ botId: a._id, listingId: b._id, listingSummary: 'Declined place', customer: { channel: 'telegram', chatId: '1', name: null }, scheduledFor: new Date(), state: 'declined', agentNotifiedAt: null, locationPromptMessageId: null, createdAt: new Date(), decidedAt: null, locationSharedAt: null });
    const filtered = await get(`/agents/bots/${a._id}/appointments?state=requested`);
    expect(filtered.body).toContain('Requested place');
    expect(filtered.body).not.toContain('Declined place');
    expect(filtered.body).toContain('Location pin: pending');
  });
  it('validates dataset upload and mapping, and blocks image path traversal', async () => {
    await user();
    const bad = await post('/agents/datasets', { filename: 'bad.csv', content: 'area,type\n"broken' });
    expect(bad.statusCode).toBe(400);
    expect(bad.body).toMatch(/unterminated/i);
    const good = await post('/agents/datasets', { filename: 'homes.csv', content: 'area,type,rent,photos,terms\nMarina,studio,4000,,monthly' });
    expect(good.statusCode).toBe(303);
    const dataset = (await store().datasets.findOne({ sourceFile: 'homes.csv' }))!;
    const invalid = await post(`/agents/datasets/${dataset._id}/mapping`, { location: 'missing', unit_type: 'type', price: 'rent', images: 'photos', payment: 'terms' });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).toContain('missing');
    const valid = await post(`/agents/datasets/${dataset._id}/mapping`, { location: 'area', unit_type: 'type', price: 'rent', images: 'photos', payment: 'terms' });
    expect(valid.statusCode).toBe(303);
    expect(await store().rows.countDocuments({ datasetId: dataset._id })).toBe(1);
    expect((await get('/agents/files/images/%2e%2e/%2e%2e/package.json')).statusCode).toBe(404);
  });
  it('exposes stale deliveries for scoped operator reconciliation without a running bot', async () => {
    await user();
    const bot = await fixtureBot(store(), null, 77);
    const other = await fixtureBot(store(), null, 77);
    const { insertedId } = await store().appointments.insertOne({
      botId: bot._id, listingId: other._id, listingSummary: 'Stale pin', customer: { channel: 'telegram', chatId: '1', name: null },
      scheduledFor: new Date(), state: 'confirmed', agentNotifiedAt: new Date(), locationPromptMessageId: 42,
      createdAt: new Date(), decidedAt: new Date(), locationSharedAt: null,
    });
    const setSending = (lastAttemptAt: Date) => store().appointments.updateOne({ _id: insertedId }, { $set: {
      'delivery.location': { status: 'sending', attempts: 1, lastAttemptAt, deliveredAt: null, error: null },
    } });
    const url = (id: typeof bot._id) => `/agents/bots/${id}/appointments/${insertedId}/reconcile`;
    const body = { recipient: 'location', outcome: 'sent', attempt: '1' };
    await setSending(new Date());
    expect((await get(`/agents/bots/${bot._id}/appointments`)).body).not.toContain('Mark delivered');
    expect((await post(url(bot._id), body)).headers.location).toContain('delivery=unavailable');
    await setSending(new Date(0));
    expect((await get(`/agents/bots/${bot._id}/appointments`)).body).toContain('Mark delivered');
    expect((await post(url(other._id), body)).headers.location).toContain('delivery=unavailable');
    expect((await post(url(bot._id), { ...body, attempt: '2' })).headers.location).toContain('delivery=unavailable');
    const crossOrigin = await server.inject({ method: 'POST', url: url(bot._id), ...form(body), headers: { ...form(body).headers, ...credentials, origin: 'https://other.example' } });
    expect(crossOrigin.statusCode).toBe(403);
    expect((await post(url(bot._id), body)).headers.location).toContain('delivery=reconciled');
    expect((await store().appointments.findOne({ _id: insertedId }))?.delivery?.location?.status).toBe('sent');
  });
  it('shows chat Listings, the requested new time and reschedule notices in the console, and clears chat state with a bot', async () => {
    await user();
    const dataset = await fixtureDataset(store(), dir, 'chat-preview.csv');
    await store().rows.insertOne({ datasetId: dataset._id, index: 0, data: { area: 'JVC', type: 'studio', rent: 'AED 7,000', photos: 'images/chat-1.jpg', terms: 'monthly' }, location: 'JVC', unitType: 'studio', price: 7000, images: ['images/chat-1.jpg'], workspaceManaged: true, source: 'chat' });
    const datasetPage = await get(`/agents/datasets/${dataset._id}`);
    expect(datasetPage.body).toContain('Added in chat (1)');
    expect(datasetPage.body).toContain('JVC');
    const bot = await fixtureBot(store(), dataset._id, 77);
    const pending = { status: 'pending' as const, attempts: 0, lastAttemptAt: null, deliveredAt: null, error: null };
    await store().appointments.insertOne({ botId: bot._id, listingId: bot._id, listingSummary: 'JVC studio', customer: { channel: 'telegram', chatId: '101', name: null }, scheduledFor: new Date('2026-12-01T12:00:00Z'), previousAt: new Date('2026-12-01T12:00:00Z'), requestedAt: new Date('2026-12-02T13:00:00Z'), rescheduleToken: 'abcdefabcdef', stateBeforeReschedule: 'confirmed', state: 'reschedule-requested', agentNotifiedAt: new Date(), locationPromptMessageId: null, createdAt: new Date(), decidedAt: new Date(), locationSharedAt: null, delivery: { reschedule: { ...pending, status: 'failed', attempts: 1 }, rescheduleDecision: pending } });
    const page = (await get(`/agents/bots/${bot._id}/appointments?state=reschedule-requested`)).body;
    expect(page).toContain('JVC studio');
    expect(page).toContain('Requested new time');
    expect(page).toContain('Agent reschedule notice: failed');
    expect(page).toContain('Customer reschedule notice: pending');
    await store().appointments.insertOne({ botId: bot._id, listingId: bot._id, listingSummary: 'Plain viewing', customer: { channel: 'telegram', chatId: '102', name: null }, scheduledFor: new Date('2026-12-01T12:00:00Z'), state: 'confirmed', agentNotifiedAt: new Date(), locationPromptMessageId: null, createdAt: new Date(), decidedAt: new Date(), locationSharedAt: null });
    const all = (await get(`/agents/bots/${bot._id}/appointments`)).body;
    expect(all.split('Agent reschedule notice').length - 1).toBe(1);
    await store().chatStates.insertOne({ botId: bot._id, channel: 'telegram', chatId: '101', queue: [], shown: [], current: null, pendingChoice: null, confirmedChoices: [] });
    await store().listingDrafts.insertOne({ botId: bot._id, agentId: 77, datasetId: dataset._id, fieldIndex: 0, data: {}, images: [], stage: 'fields' });
    expect((await post(`/agents/bots/${bot._id}/delete`, {})).statusCode).toBe(303);
    expect(await store().chatStates.countDocuments({ botId: bot._id })).toBe(0);
    expect(await store().listingDrafts.countDocuments({ botId: bot._id })).toBe(0);
  });
  it('lets a named operator take over a chat from Chat Logs and resume it only with a reason and the current revision (#67)', async () => {
    await user();
    const bot = await fixtureBot(store(), null);
    await store().messages.insertOne({ botId: bot._id, channel: 'telegram', chatId: '101', role: 'customer', text: 'Can a person call me?', listingIds: [], createdAt: new Date() });
    const logs = `/agents/bots/${bot._id}/logs?channel=telegram&chat=101`;
    expect((await get(logs)).body).toContain('The bot is answering this chat.');
    const action = (body: Record<string, string>) => post(`/agents/bots/${bot._id}/takeover`, { channel: 'telegram', chatId: '101', ...body });
    const claimed = await action({ action: 'claim', revision: '0' });
    expect(claimed.statusCode).toBe(303);
    expect(claimed.headers.location).toContain('takeover=claimed');
    const page = (await get(logs)).body;
    expect(page).toContain('owned by alice');
    expect(page).toContain('Can a person call me?');
    const takeover = (await store().takeovers.findOne({ botId: bot._id, chatId: '101' }))!;
    expect((await action({ action: 'claim', revision: '0' })).headers.location).toContain('takeover=claimed');
    expect((await action({ action: 'resume', revision: String(takeover.revision), reason: '' })).headers.location).toContain('takeover=reason-required');
    expect((await action({ action: 'resume', revision: '0', reason: 'Called back' })).headers.location).toContain('takeover=stale');
    expect((await action({ action: 'resume', revision: String(takeover.revision), reason: 'Called back' })).headers.location).toContain('takeover=resumed');
    expect(await store().takeovers.findOne({ botId: bot._id, chatId: '101' })).toMatchObject({ state: 'automated', owner: null });
    expect((await action({ action: 'bogus', revision: '0' })).statusCode).toBe(400);
  });
});
