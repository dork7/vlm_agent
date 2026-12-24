import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId, type Document } from 'mongodb';
import { buildServer } from '../../src/server.ts';
import { hashPassword } from '../../src/users.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { ensureAgentsIndexes, type AgentsStore, type AppointmentDoc } from '../../src/agents/types.ts';
import { buildCrmExport } from '../../src/agents/crm-handoff.ts';
import { createTakeover } from '../../src/agents/takeover.ts';
import {
  AUDIT_COLLECTION, PURGE_COLLECTIONS, PURGED_CHANNEL, cleanupExpiredCustomerData, countSubjectCopies, parseSubject, purgeCustomer,
  type AuditDoc, type PurgeSubject,
} from '../../src/agents/purge.ts';
import { loadConfig } from '../../src/config.ts';
import { confirmListings, createAgentsStore, fixtureBot } from './helpers.ts';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';

// Every identifier, name, text and pin below is synthetic.
const SUBJECT: PurgeSubject = { channel: 'telegram', chatId: '7710071001' };
const SUBJECT_NAME = 'Synthetic Subject Zed';
const SUBJECT_TEXT = 'synthetic subject asks about marina';
const SUBJECT_PIN = 25.0771071;
const OTHER: PurgeSubject = { channel: 'telegram', chatId: '7720072002' };
const operator = { kind: 'operator' as const, userId: 'synthetic-admin', username: 'admin' };
const at = new Date('2026-12-20T09:00:00Z');

/** Every document in every collection, so a rehearsal checks copies nobody thought to list. */
async function everything(store: AgentsStore): Promise<Record<string, Document[]>> {
  const all: Record<string, Document[]> = {};
  for (const collection of await store.db.collections()) all[collection.collectionName] = await collection.find().sort({ _id: 1 }).toArray();
  return all;
}
const mentions = (docs: unknown, ...needles: Array<string | number>) => {
  const text = JSON.stringify(docs);
  return needles.filter((needle) => text.includes(String(needle)));
};

/** Seeds one subject's chat, state, takeover, Appointment and CRM reference in a bot. */
async function seedSubject(store: AgentsStore, botId: ObjectId, subject: PurgeSubject, name: string, text: string, pin: number) {
  const listingId = new ObjectId();
  const { channel, chatId } = subject;
  await store.messages.insertMany([
    { botId, channel, chatId, role: 'customer', text, listingIds: [], createdAt: at },
    { botId, channel, chatId, role: 'bot', text: `Reply to ${name}`, listingIds: [listingId], createdAt: at },
  ]);
  await confirmListings(store, botId, channel, chatId, listingId);
  // A takeover request and opt-out (#67) quote the Customer's own words.
  await store.takeovers.insertOne({
    botId, channel, chatId, state: 'requested', owner: null, revision: 1, requestedAt: at, ackDueAt: at, escalatedAt: null, claimedAt: null,
    suppression: { at, text }, events: [{ type: 'requested', at, note: text }], updatedAt: at,
  });
  const appointment: AppointmentDoc = {
    botId, listingId, listingSummary: '2BHK in Marina', customer: { channel, chatId, name }, requestIds: [`${chatId}:42`],
    scheduledFor: new Date('2026-12-28T10:00:00Z'), state: 'confirmed', agentNotifiedAt: at, locationPromptMessageId: 9001,
    createdAt: at, decidedAt: at, locationSharedAt: null,
    delivery: { agent: { status: 'sent', attempts: 1, lastAttemptAt: at, deliveredAt: at, error: null }, decision: { status: 'failed', attempts: 2, lastAttemptAt: at, deliveredAt: null, error: `chat ${chatId} not found` } },
    pendingLocation: { latitude: pin, longitude: 55.1, token: 'synthetic-token' },
  };
  await store.appointments.insertOne(appointment);
}

describe('customer data purge rehearsal (#71)', () => {
  const database = useMemoryMongo();
  const store = () => createAgentsStore(database().db);
  beforeAll(async () => { await ensureAgentsIndexes(store()); });

  async function seedRehearsal() {
    const a = await fixtureBot(store(), null, 501);
    const b = await fixtureBot(store(), null, 502);
    await seedSubject(store(), a._id, SUBJECT, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN);
    await seedSubject(store(), b._id, SUBJECT, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN);
    await seedSubject(store(), a._id, OTHER, 'Synthetic Other Yan', 'synthetic other asks about downtown', 25.2);
    // The export creates the opaque CRM references the purge must also remove.
    await buildCrmExport(store());
    expect((await store().crmRefs.countDocuments({ kind: 'cust' }))).toBe(3);
    return { a, b };
  }
  const otherCopies = async () => {
    const all = await everything(store());
    return Object.fromEntries(Object.entries(all)
      .map(([name, docs]) => [name, docs.filter((doc) => mentions(doc, OTHER.chatId).length)] as const)
      .filter(([, docs]) => docs.length));
  };

  it('de-identifies Appointments, deletes every other copy in both bots and leaves the unrelated subject untouched', async () => {
    await seedRehearsal();
    expect(await countSubjectCopies(store(), SUBJECT)).toEqual({
      agentMessages: 4, agentChatStates: 2, agentTakeovers: 2, appointments: 2, ownerAppointments: 0, crmRefs: 2,
    });
    const before = await otherCopies();
    expect(Object.keys(before).sort()).toEqual(['agentChatStates', 'agentMessages', 'agentTakeovers', 'appointments', 'crmRefs']);

    const result = await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => at });

    expect(result.counts).toEqual({
      agentMessages: { deleted: 4, deidentified: 0 }, agentChatStates: { deleted: 2, deidentified: 0 },
      agentTakeovers: { deleted: 2, deidentified: 0 }, appointments: { deleted: 0, deidentified: 2 },
      ownerAppointments: { deleted: 0, deidentified: 0 }, crmRefs: { deleted: 2, deidentified: 0 },
    });
    expect(Object.values(await countSubjectCopies(store(), SUBJECT)).every((n) => n === 0)).toBe(true);
    // No stored copy anywhere: chat ID, name, text, pin or inbound request ID.
    expect(mentions(await everything(store()), SUBJECT.chatId, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN)).toEqual([]);
    expect(await otherCopies()).toEqual(before);

    // The decision record survives without identity, and no delivery path matches it again.
    const kept = await store().appointments.find({ 'customer.channel': PURGED_CHANNEL }).toArray();
    expect(kept).toHaveLength(2);
    for (const doc of kept) {
      expect(doc).toMatchObject({ state: 'confirmed', listingSummary: '2BHK in Marina', customer: { name: null }, pendingLocation: null, purgedAt: at });
      expect(doc.requestIds).toBeUndefined();
      expect(doc.delivery?.decision).toMatchObject({ status: 'failed', attempts: 2, error: null });
    }

    const audit = await database().db.collection<AuditDoc>(AUDIT_COLLECTION).find().toArray();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'customer-purge', ref: result.auditRef, actor: operator, appointmentMode: 'deidentify', counts: result.counts });
    expect(mentions(audit, SUBJECT.chatId, SUBJECT.channel, SUBJECT_NAME, SUBJECT_TEXT)).toEqual([]);

    // A repeat finds nothing left.
    const again = await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => at });
    expect(Object.values(again.counts).every((c) => c.deleted === 0 && c.deidentified === 0)).toBe(true);
  });

  it('deletes Appointments when asked', async () => {
    await seedRehearsal();
    const before = await otherCopies();
    const result = await purgeCustomer(store(), SUBJECT, { actor: operator, appointments: 'delete', now: () => at });
    expect(result.counts.appointments).toEqual({ deleted: 2, deidentified: 0 });
    expect(await store().appointments.countDocuments({ 'customer.channel': PURGED_CHANNEL })).toBe(0);
    expect(mentions(await everything(store()), SUBJECT.chatId, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN)).toEqual([]);
    expect(await otherCopies()).toEqual(before);
  });

  it('matches channel and chat ID together, so the same chat ID on another channel is untouched', async () => {
    const a = await fixtureBot(store(), null);
    await seedSubject(store(), a._id, SUBJECT, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN);
    await seedSubject(store(), a._id, { channel: 'console', chatId: SUBJECT.chatId }, 'Console Tester', 'console text', 25.3);
    await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => at });
    expect(await countSubjectCopies(store(), { channel: 'console', chatId: SUBJECT.chatId })).toMatchObject({ agentMessages: 2, agentChatStates: 1, agentTakeovers: 1, appointments: 1 });
  });

  it('covers SIP callers in owner-shape appointments in both collections', async () => {
    const a = await fixtureBot(store(), null);
    const room = 'synthetic-room-7731';
    const sip: PurgeSubject = { channel: 'sip', chatId: room };
    await seedSubject(store(), a._id, sip, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN);
    const owner = { ownerId: new ObjectId(), propertyId: new ObjectId(), propertyName: 'Owner property', customer: SUBJECT_NAME, startsAt: at, status: 'requested', sourceRoom: room, createdAt: at };
    await database().db.collection('appointments').insertOne({ ...owner });
    await database().db.collection('ownerAppointments').insertOne({ ...owner });
    const unrelated = { ...owner, customer: 'Synthetic Owner Other', sourceRoom: 'synthetic-room-other' };
    await database().db.collection('ownerAppointments').insertOne(unrelated);

    const result = await purgeCustomer(store(), sip, { actor: operator, now: () => at });
    expect(result.counts.appointments.deidentified).toBe(2);
    expect(result.counts.ownerAppointments.deidentified).toBe(1);
    expect(Object.values(await countSubjectCopies(store(), sip)).every((n) => n === 0)).toBe(true);
    expect(mentions(await everything(store()), room, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN)).toEqual([]);
    expect(await database().db.collection('ownerAppointments').countDocuments({ sourceRoom: 'synthetic-room-other', customer: 'Synthetic Owner Other' })).toBe(1);

    await purgeCustomer(store(), { channel: 'sip', chatId: 'synthetic-room-other' }, { actor: operator, appointments: 'delete', now: () => at });
    expect(await database().db.collection('ownerAppointments').countDocuments({ sourceRoom: 'synthetic-room-other' })).toBe(0);
  });

  it('escapes chat IDs when matching CRM reference keys', async () => {
    const a = await fixtureBot(store(), null);
    await store().crmRefs.insertMany([
      { kind: 'cust', key: `${a._id}:telegram:1.3`, ref: 'cust-a', createdAt: at },
      { kind: 'cust', key: `${a._id}:telegram:123`, ref: 'cust-b', createdAt: at },
      { kind: 'agent', key: `${a._id}:1.3`, ref: 'agent-a', createdAt: at },
    ]);
    const result = await purgeCustomer(store(), { channel: 'telegram', chatId: '1.3' }, { actor: operator });
    expect(result.counts.crmRefs.deleted).toBe(1);
    expect((await store().crmRefs.find().toArray()).map((r) => r.ref).sort()).toEqual(['agent-a', 'cust-b']);
  });

  it('validates the subject', () => {
    expect(parseSubject(' telegram ', ' 42 ')).toEqual({ channel: 'telegram', chatId: '42' });
    expect(() => parseSubject('', '42')).toThrow(/channel/);
    expect(() => parseSubject('Tele gram', '42')).toThrow(/channel/);
    expect(() => parseSubject(PURGED_CHANNEL, '42')).toThrow(/de-identified/);
    expect(() => parseSubject('telegram', '  ')).toThrow(/chat ID/);
  });

  it('age-based cleanup removes only data older than the configured period and is off by default', async () => {
    const env = { TELEGRAM_BOT_TOKEN: 'x', MONGODB_URI: 'mongodb://x', OPENROUTER_API_KEY: 'x', OPENROUTER_MODELS: 'm', ADMIN_TELEGRAM_ID: '1', INVENTORY_API_KEY: 'k' };
    expect(loadConfig(env).customerDataRetentionDays).toBeUndefined();
    expect(loadConfig({ ...env, CUSTOMER_DATA_RETENTION_DAYS: ' 90 ' }).customerDataRetentionDays).toBe(90);
    expect(() => loadConfig({ ...env, CUSTOMER_DATA_RETENTION_DAYS: '0' })).toThrow(/CUSTOMER_DATA_RETENTION_DAYS/);
    expect(() => loadConfig({ ...env, CUSTOMER_DATA_RETENTION_DAYS: '1.5' })).toThrow(/CUSTOMER_DATA_RETENTION_DAYS/);

    const a = await fixtureBot(store(), null);
    await seedSubject(store(), a._id, SUBJECT, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN);
    const now = new Date('2027-02-01T00:00:00Z');
    await store().messages.insertOne({ botId: a._id, channel: 'telegram', chatId: OTHER.chatId, role: 'customer', text: 'recent', listingIds: [], createdAt: new Date('2027-01-31T00:00:00Z') });
    // An open or opted-out takeover keeps automation off, so age alone never removes it.
    await store().takeovers.insertOne({ botId: a._id, channel: 'telegram', chatId: 'synthetic-old-done', state: 'automated', owner: null, revision: 3, requestedAt: null, ackDueAt: null, escalatedAt: null, claimedAt: null, suppression: null, events: [], updatedAt: at });
    const result = await cleanupExpiredCustomerData(store(), { retentionDays: 30, now: () => now });
    // The subject's opted-out takeover is kept but loses its text (#86); its chat state goes with its last message.
    expect(result.counts).toEqual({
      agentMessages: { deleted: 2, deidentified: 0 }, agentChatStates: { deleted: 1, deidentified: 0 }, agentTakeovers: { deleted: 1, deidentified: 1 },
      appointments: { deleted: 0, deidentified: 1 }, ownerAppointments: { deleted: 0, deidentified: 0 }, crmRefs: { deleted: 0, deidentified: 0 },
    });
    expect(await store().messages.countDocuments()).toBe(1);
    expect(await store().takeovers.countDocuments({ chatId: SUBJECT.chatId, state: 'requested' })).toBe(1);
    const audit = await database().db.collection<AuditDoc>(AUDIT_COLLECTION).findOne({ ref: result.auditRef });
    expect(audit).toMatchObject({ action: 'retention-cleanup', actor: { kind: 'system' }, retentionDays: 30 });
  });
});

describe('customer data purge console (#71)', () => {
  const database = useMemoryMongo({ replicaSet: true });
  let server: FastifyInstance;
  let dir: string;
  const store = () => createAgentsStore(database().db);
  const auth = (user: string) => ({ authorization: `Basic ${Buffer.from(`${user}:correct`).toString('base64')}` });
  const post = (url: string, body: Record<string, string>, user = 'admin') => server.inject({
    method: 'POST', url, payload: new URLSearchParams(body).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...auth(user) },
  });
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agents-purge-'));
    await ensureAgentsIndexes(store());
    const engine = createEngine({ store: store(), defaultTimezone: 'UTC', llm: async () => ({ text: 'unused', toolCalls: [] }) });
    server = buildServer({ logger: false, inventory: { items: [], apiKey: 'unused' }, agents: { database: database(), store: store(), engine, datasetDir: dir, defaultTimezone: 'UTC' } });
    await server.ready();
  });
  afterAll(async () => { await server?.close(); if (dir) await rm(dir, { recursive: true, force: true }); });
  const users = async () => {
    await database().users.insertOne({ username: 'admin', password: hashPassword('correct'), isAdmin: true, channelIdentities: [], createdAt: new Date() });
    await database().users.insertOne({ username: 'member', password: hashPassword('correct'), isAdmin: false, channelIdentities: [], createdAt: new Date() });
  };

  it('is admin-only, previews counts, requires confirmation and reports per-collection counts', async () => {
    await users();
    const a = await fixtureBot(store(), null);
    await seedSubject(store(), a._id, SUBJECT, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN);
    expect((await server.inject({ method: 'GET', url: '/agents/purge' })).statusCode).toBe(401);
    expect((await server.inject({ method: 'GET', url: '/agents/purge', headers: auth('member') })).statusCode).toBe(403);
    expect((await post('/agents/purge', { ...SUBJECT, appointments: 'delete', confirm: 'PURGE' }, 'member')).statusCode).toBe(403);
    expect(await store().messages.countDocuments()).toBe(2);

    const form = await server.inject({ method: 'GET', url: '/agents/purge', headers: auth('admin') });
    expect(form.statusCode).toBe(200);
    const preview = await post('/agents/purge/preview', SUBJECT);
    expect(preview.statusCode).toBe(200);
    expect(preview.body).toMatch(/agentMessages<\/td><td>2/);
    expect(await store().messages.countDocuments()).toBe(2);

    const unconfirmed = await post('/agents/purge', { ...SUBJECT, appointments: 'deidentify', confirm: '' });
    expect(unconfirmed.statusCode).toBe(400);
    expect(unconfirmed.body).toContain('Type PURGE to confirm');
    expect((await post('/agents/purge', { ...SUBJECT, appointments: 'shred', confirm: 'PURGE' })).statusCode).toBe(400);
    expect(await store().messages.countDocuments()).toBe(2);

    const done = await post('/agents/purge', { ...SUBJECT, appointments: 'deidentify', confirm: 'PURGE' });
    expect(done.statusCode).toBe(200);
    expect(done.body).toContain('Purge complete');
    for (const name of PURGE_COLLECTIONS) expect(done.body).toContain(name);
    expect(done.body).toMatch(/appointments<\/td><td>0<\/td><td>1/);
    expect(done.body).not.toContain(SUBJECT.chatId);
    expect(Object.values(await countSubjectCopies(store(), SUBJECT)).every((n) => n === 0)).toBe(true);
    const audit = await database().db.collection<AuditDoc>(AUDIT_COLLECTION).findOne({});
    expect(audit?.actor).toMatchObject({ kind: 'operator', username: 'admin' });
  });
});

describe('customer purge follow-ups (#86)', () => {
  const database = useMemoryMongo();
  const store = () => createAgentsStore(database().db);
  beforeAll(async () => { await ensureAgentsIndexes(store()); });
  const noLlm = async () => { throw new Error('a suppressed chat must not reach the model'); };

  it('keeps an opt-out after purge, so a purged Customer who writes again gets no automated reply', async () => {
    const a = await fixtureBot(store(), null);
    const engine = createEngine({ store: store(), defaultTimezone: 'UTC', llm: noLlm });
    const key = { botId: a._id, channel: SUBJECT.channel, chatId: SUBJECT.chatId };
    expect((await engine.handleMessage({ ...key, text: 'stop messaging me' })).suppressed).toBe(true);
    // A second chat that never opted out stays automated after its own purge.
    const plain = { botId: a._id, channel: OTHER.channel, chatId: OTHER.chatId };
    await store().messages.insertOne({ ...plain, role: 'customer', text: 'synthetic hello', listingIds: [], createdAt: at });

    await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => at });
    await purgeCustomer(store(), OTHER, { actor: operator, now: () => at });
    // The marker holds no chat ID or text.
    expect(mentions(await everything(store()), SUBJECT.chatId, 'stop messaging me')).toEqual([]);

    const takeover = createTakeover({ store: store() });
    expect(await takeover.isGated(key)).toBe(true);
    expect(await takeover.isGated(plain)).toBe(false);
    const again = await engine.handleMessage({ ...key, text: 'synthetic: any 2 bed in marina?' });
    expect(again).toMatchObject({ suppressed: true, text: '' });
    // A handoff request recreates the takeover record with the opt-out still on it.
    await engine.handleMessage({ ...key, text: 'can a person call me' });
    const doc = await takeover.get(key);
    expect(doc?.suppression).not.toBeNull();
    expect(JSON.stringify(doc?.suppression)).not.toContain('stop messaging');

    // Only an admin's recorded renewed permission lifts it, and that also drops the marker.
    const admin = { kind: 'operator' as const, id: 'synthetic-admin', name: 'Admin', admin: true };
    expect((await takeover.clearSuppression(key, admin, { note: 'synthetic renewed consent', revision: doc!.revision })).ok).toBe(true);
    await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => at });
    expect(await takeover.isGated(key)).toBe(false);
  });

  it('retention cleanup scrubs old opt-out text, ages chat states, CRM references and owner records', async () => {
    const a = await fixtureBot(store(), null);
    const old = new Date('2026-10-01T00:00:00Z');
    const now = new Date('2027-02-01T00:00:00Z');
    const recent = new Date('2027-01-31T00:00:00Z');
    const optedOut = { botId: a._id, channel: 'telegram', chatId: 'synthetic-old-optout' };
    await store().takeovers.insertOne({
      ...optedOut, state: 'requested', owner: null, revision: 2, requestedAt: old, ackDueAt: old, escalatedAt: null, claimedAt: null,
      suppression: { at: old, text: 'synthetic stop texting me' }, events: [{ type: 'opt-out', at: old, note: 'synthetic stop texting me' }], updatedAt: old,
    });
    // Chat states: one whose messages all aged out, one with a recent message.
    const stale = { botId: a._id, channel: 'telegram', chatId: 'synthetic-stale' };
    const live = { botId: a._id, channel: 'telegram', chatId: 'synthetic-live' };
    await store().messages.insertMany([
      { ...stale, role: 'customer', text: 'synthetic old', listingIds: [], createdAt: old },
      { ...live, role: 'customer', text: 'synthetic new', listingIds: [], createdAt: recent },
    ]);
    await confirmListings(store(), a._id, stale.channel, stale.chatId, new ObjectId());
    await confirmListings(store(), a._id, live.channel, live.chatId, new ObjectId());
    await store().crmRefs.insertMany([
      { kind: 'cust', key: `${a._id}:telegram:synthetic-stale`, ref: 'cust-stale', createdAt: old },
      { kind: 'cust', key: `${a._id}:telegram:synthetic-live`, ref: 'cust-live', createdAt: old },
      { kind: 'cust', key: `${a._id}:telegram:synthetic-new`, ref: 'cust-new', createdAt: recent },
    ]);
    const owner = { ownerId: new ObjectId(), propertyId: new ObjectId(), propertyName: 'Owner property', status: 'requested', createdAt: old };
    await database().db.collection('ownerAppointments').insertMany([
      { ...owner, customer: 'Synthetic Old Caller', startsAt: old, sourceRoom: 'synthetic-room-old' },
      { ...owner, customer: 'Synthetic Future Caller', startsAt: new Date('2027-03-01T00:00:00Z'), sourceRoom: 'synthetic-room-new' },
    ]);
    await database().db.collection('appointments').insertOne({ ...owner, customer: 'Synthetic Legacy Caller', startsAt: old, sourceRoom: 'synthetic-room-legacy' });

    const result = await cleanupExpiredCustomerData(store(), { retentionDays: 30, now: () => now });

    const kept = await store().takeovers.findOne(optedOut);
    expect(kept?.suppression).not.toBeNull();
    expect(mentions(kept, 'synthetic stop texting me')).toEqual([]);
    expect(await createTakeover({ store: store() }).isGated(optedOut)).toBe(true);
    expect(await store().chatStates.countDocuments(stale)).toBe(0);
    expect(await store().chatStates.countDocuments(live)).toBe(1);
    expect((await store().crmRefs.find().toArray()).map((r) => r.ref).sort()).toEqual(['cust-live', 'cust-new']);
    expect(mentions(await everything(store()), 'Synthetic Old Caller', 'synthetic-room-old', 'Synthetic Legacy Caller', 'synthetic-room-legacy')).toEqual([]);
    expect(await database().db.collection('ownerAppointments').countDocuments({ sourceRoom: 'synthetic-room-new' })).toBe(1);
    expect(result.counts).toMatchObject({
      agentTakeovers: { deleted: 0, deidentified: 1 }, agentChatStates: { deleted: 1, deidentified: 0 }, crmRefs: { deleted: 1, deidentified: 0 },
      appointments: { deleted: 0, deidentified: 1 }, ownerAppointments: { deleted: 0, deidentified: 1 },
    });

    // A second run finds nothing more to do.
    const again = await cleanupExpiredCustomerData(store(), { retentionDays: 30, now: () => now });
    expect(Object.values(again.counts).every((c) => c.deleted === 0 && c.deidentified === 0)).toBe(true);
  });

  it('audits a purge that fails part-way, keeps the opt-out, and a rerun finishes the job', async () => {
    const a = await fixtureBot(store(), null);
    await seedSubject(store(), a._id, SUBJECT, SUBJECT_NAME, SUBJECT_TEXT, SUBJECT_PIN);
    await store().crmRefs.insertOne({ kind: 'cust', key: `${a._id}:${SUBJECT.channel}:${SUBJECT.chatId}`, ref: 'cust-subject', createdAt: at });
    const broken = store();
    vi.spyOn(broken.crmRefs, 'deleteMany').mockRejectedValueOnce(new Error('synthetic outage'));

    await expect(purgeCustomer(broken, SUBJECT, { actor: operator, now: () => at })).rejects.toThrow('synthetic outage');
    const audit = database().db.collection<AuditDoc>(AUDIT_COLLECTION);
    const failed = await audit.find().toArray();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ action: 'customer-purge', status: 'incomplete', actor: operator });
    expect(failed[0]!.counts.agentMessages).toEqual({ deleted: 2, deidentified: 0 });
    expect(mentions(failed, SUBJECT.chatId, SUBJECT_TEXT, 'synthetic outage')).toEqual([]);
    expect(await countSubjectCopies(store(), SUBJECT)).toMatchObject({ agentTakeovers: 0, crmRefs: 1 });
    expect(await createTakeover({ store: store() }).isGated({ botId: a._id, ...SUBJECT })).toBe(true);

    const rerun = await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => at });
    expect(rerun.counts.crmRefs.deleted).toBe(1);
    expect(Object.values(await countSubjectCopies(store(), SUBJECT)).every((n) => n === 0)).toBe(true);
    expect(await audit.findOne({ ref: rerun.auditRef })).toMatchObject({ status: 'complete' });
  });
});
