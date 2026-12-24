import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../../src/server.ts';
import { hashPassword } from '../../src/users.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { createTakeover } from '../../src/agents/takeover.ts';
import { ensureAgentsIndexes } from '../../src/agents/types.ts';
import { AUDIT_COLLECTION, purgeCustomer, type AuditDoc, type PurgeSubject } from '../../src/agents/purge.ts';
import * as marker from '../../src/agents/opt-out-marker.ts';
import { createAgentsStore, fixtureBot } from './helpers.ts';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';

// Every identifier, secret and text below is synthetic. Nothing here talks to Telegram.
const SUBJECT: PurgeSubject = { channel: 'telegram', chatId: '7790079001' };
const OTHER: PurgeSubject = { channel: 'telegram', chatId: '7790079002' };
const operator = { kind: 'operator' as const, userId: 'synthetic-admin', username: 'alice' };
const at = new Date('2026-12-20T09:00:00Z');
const SECRET_A = 'synthetic-secret-a-0123456789abcdef0123456789abcdef';
const SECRET_B = 'synthetic-secret-b-0123456789abcdef0123456789abcdef';
const auth = { authorization: `Basic ${Buffer.from('alice:correct').toString('base64')}` };
const form = (body: Record<string, string>) => ({ 'content-type': 'application/x-www-form-urlencoded', payload: new URLSearchParams(body).toString() });

describe('opt-out marker follow-ups (#96)', () => {
  const database = useMemoryMongo({ replicaSet: true });
  const store = () => createAgentsStore(database().db);
  let server: FastifyInstance;
  let dir: string;
  beforeAll(async () => {
    await ensureAgentsIndexes(store());
    dir = await mkdtemp(join(tmpdir(), 'agents-optout-'));
    const engine = createEngine({ store: store(), defaultTimezone: 'UTC', llm: async () => { throw new Error('a suppressed chat must not reach the model'); } });
    server = buildServer({ logger: false, inventory: { items: [], apiKey: 'unused' }, agents: { database: database(), store: store(), engine, datasetDir: dir, defaultTimezone: 'UTC' } });
    await server.ready();
  });
  afterAll(async () => { await server?.close(); if (dir) await rm(dir, { recursive: true, force: true }); });
  // Each test starts, on an emptied database, in the pre-#96 local-development mode; the secret tests switch themselves.
  beforeEach(async () => { await marker.prepareOptOutSecret?.(database().db, {}); });
  const admin = async () => { await database().users.insertOne({ username: 'alice', password: hashPassword('correct'), isAdmin: true, channelIdentities: [], createdAt: new Date() }); };
  const get = (url: string) => server.inject({ method: 'GET', url, headers: auth });
  const post = (url: string, body: Record<string, string>) => { const { payload, ...headers } = form(body); return server.inject({ method: 'POST', url, payload, headers: { ...headers, ...auth } }); };

  async function optedOutAndPurged() {
    const bot = await fixtureBot(store(), null);
    const key = { botId: bot._id, ...SUBJECT };
    await createTakeover({ store: store() }).recordOptOut(key, 'synthetic stop messaging me');
    await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => at });
    // The Customer writes again after the purge: the message is stored, nothing is sent, and there is still no record.
    await store().messages.insertOne({ ...key, role: 'customer', text: 'synthetic: hello again', listingIds: [], createdAt: at });
    expect(await store().takeovers.countDocuments(key)).toBe(0);
    return { bot, key };
  }

  describe('1. Chat Logs shows the opt-out kept by a marker', () => {
    it('shows the purged chat as opted out instead of "The bot is answering this chat."', async () => {
      await admin();
      const { bot } = await optedOutAndPurged();
      const page = (await get(`/agents/bots/${bot._id}/logs?channel=telegram&chat=${SUBJECT.chatId}`)).body;
      expect(page).not.toContain('The bot is answering this chat.');
      expect(page).toContain('Customer opted out on');
      expect(page).toContain('kept by an opt-out marker');
      expect(page).toContain('Clear opt-out');
      expect(page).not.toContain('stop messaging me');
    });

    it('lets an admin clear the marker-only opt-out from Chat Logs, after which the panel no longer shows it', async () => {
      await admin();
      const { bot, key } = await optedOutAndPurged();
      const logs = `/agents/bots/${bot._id}/logs?channel=telegram&chat=${SUBJECT.chatId}`;
      const cleared = await post(`/agents/bots/${bot._id}/takeover`, { channel: 'telegram', chatId: SUBJECT.chatId, action: 'clear', revision: '0', note: 'synthetic renewed consent' });
      expect(cleared.headers.location).toContain('takeover=cleared');
      expect(await marker.findOptOut(store().db, key)).toBeNull();
      expect((await store().takeovers.findOne(key))?.suppression).toBeNull();
      const page = (await get(logs)).body;
      expect(page).not.toContain('Customer opted out on');
      expect(page).not.toContain('kept by an opt-out marker');
    });

    it('a chat with neither record nor marker still reads as answered by the bot', async () => {
      await admin();
      const bot = await fixtureBot(store(), null);
      const page = (await get(`/agents/bots/${bot._id}/logs?channel=telegram&chat=${OTHER.chatId}`)).body;
      expect(page).toContain('The bot is answering this chat.');
      expect(page).not.toContain('kept by an opt-out marker');
    });
  });

  describe('2. A purge rerun completes and links the original audit entry', () => {
    it('marks the stopped entry complete, links both ways, and leaves no subject reference behind', async () => {
      const bot = await fixtureBot(store(), null);
      await store().crmRefs.insertOne({ kind: 'cust', key: `${bot._id}:${SUBJECT.channel}:${SUBJECT.chatId}`, ref: 'cust-subject', createdAt: at });
      await store().messages.insertOne({ botId: bot._id, ...SUBJECT, role: 'customer', text: 'synthetic hi', listingIds: [], createdAt: at });
      const broken = store();
      vi.spyOn(broken.crmRefs, 'deleteMany').mockRejectedValueOnce(new Error('synthetic outage'));
      await expect(purgeCustomer(broken, SUBJECT, { actor: operator, now: () => at })).rejects.toThrow('synthetic outage');
      const audit = database().db.collection<AuditDoc>(AUDIT_COLLECTION);
      const original = (await audit.findOne({ status: 'incomplete' }))!;
      expect(JSON.stringify(original)).not.toContain(SUBJECT.chatId);

      // A purge of someone else neither links to nor completes it.
      const other = await purgeCustomer(store(), OTHER, { actor: operator, now: () => at });
      expect(other.completes).toEqual([]);
      expect(await audit.findOne({ ref: original.ref })).toMatchObject({ status: 'incomplete' });

      const later = new Date('2026-12-20T10:00:00Z');
      const rerun = await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => later });
      expect(rerun.completes).toEqual([original.ref]);
      const first = await audit.findOne({ ref: original.ref });
      const second = await audit.findOne({ ref: rerun.auditRef });
      expect(first).toMatchObject({ status: 'complete', completedBy: rerun.auditRef, completedAt: later });
      expect(first?.counts.agentMessages).toEqual({ deleted: 1, deidentified: 0 });
      expect(second).toMatchObject({ status: 'complete', completes: [original.ref] });
      expect(await audit.countDocuments({ status: 'incomplete' })).toBe(0);
      expect(await audit.countDocuments({ subjectRef: { $exists: true } })).toBe(0);

      // A further rerun has nothing left to complete.
      expect((await purgeCustomer(store(), SUBJECT, { actor: operator, now: () => later })).completes).toEqual([]);
    });

    it('the purge page names the earlier entry the rerun finished', async () => {
      await admin();
      const bot = await fixtureBot(store(), null);
      await store().crmRefs.insertOne({ kind: 'cust', key: `${bot._id}:${SUBJECT.channel}:${SUBJECT.chatId}`, ref: 'cust-subject', createdAt: at });
      const broken = store();
      vi.spyOn(broken.crmRefs, 'deleteMany').mockRejectedValueOnce(new Error('synthetic outage'));
      await expect(purgeCustomer(broken, SUBJECT, { actor: operator, now: () => at })).rejects.toThrow();
      const original = (await database().db.collection<AuditDoc>(AUDIT_COLLECTION).findOne({ status: 'incomplete' }))!;
      const done = await post('/agents/purge', { ...SUBJECT, appointments: 'deidentify', confirm: 'PURGE' });
      expect(done.statusCode).toBe(200);
      expect(done.body).toContain('finished an earlier purge');
      expect(done.body).toContain(original.ref);
    });
  });

  describe('3. The marker key is a deployment secret', () => {
    const settings = () => database().db.collection(marker.LEGACY_SETTINGS);
    const key = (botHex: string) => ({ botId: botHex as never, ...SUBJECT });

    it('with a secret, stores no salt in the database and keys markers by the secret', async () => {
      expect(await marker.prepareOptOutSecret(database().db, { secret: SECRET_A })).toBe('secret');
      await marker.rememberOptOut(database().db, key('bot-a'), at);
      expect(await settings().countDocuments({ _id: marker.LEGACY_SALT_ID as never })).toBe(0);
      expect(JSON.stringify(await settings().find().toArray())).not.toContain(SECRET_A);
      expect(JSON.stringify(await database().db.collection(marker.OPT_OUT_MARKERS).find().toArray())).not.toContain(SUBJECT.chatId);
      const idA = await marker.markerId(database().db, key('bot-a'));
      // A different key is only accepted once no marker needs the old one.
      await database().db.collection(marker.OPT_OUT_MARKERS).deleteMany({});
      await marker.prepareOptOutSecret(database().db, { secret: SECRET_B });
      expect(await marker.markerId(database().db, key('bot-a'))).not.toBe(idA);
    });

    it('migrates an existing deployment: the stored salt moved to the secret keeps every marker and is deleted', async () => {
      expect(await marker.prepareOptOutSecret(database().db, {})).toBe('legacy-salt');
      await marker.rememberOptOut(database().db, key('bot-a'), at);
      const stored = (await settings().findOne({ _id: marker.LEGACY_SALT_ID as never }))!.value as string;

      expect(await marker.prepareOptOutSecret(database().db, { secret: stored })).toBe('migrated');
      expect(await settings().countDocuments({ _id: marker.LEGACY_SALT_ID as never })).toBe(0);
      expect(await marker.findOptOut(database().db, key('bot-a'))).toMatchObject({ at });
    });

    it('refuses a different secret while markers made with the stored salt exist, and keeps the salt', async () => {
      await marker.prepareOptOutSecret(database().db, {});
      await marker.rememberOptOut(database().db, key('bot-a'), at);
      await expect(marker.prepareOptOutSecret(database().db, { secret: SECRET_A })).rejects.toThrow(/OPT_OUT_MARKER_SECRET does not match/);
      expect(await settings().countDocuments({ _id: marker.LEGACY_SALT_ID as never })).toBe(1);
    });

    it('drops an unused stored salt when a new secret is set and no marker exists', async () => {
      await marker.prepareOptOutSecret(database().db, {});
      expect(await settings().countDocuments({ _id: marker.LEGACY_SALT_ID as never })).toBe(1);
      expect(await marker.prepareOptOutSecret(database().db, { secret: SECRET_A })).toBe('secret');
      expect(await settings().countDocuments({ _id: marker.LEGACY_SALT_ID as never })).toBe(0);
    });

    it('fails clearly without a secret in production, and on a short or placeholder secret', async () => {
      await expect(marker.prepareOptOutSecret(database().db, { production: true })).rejects.toThrow(/OPT_OUT_MARKER_SECRET is required in production/);
      await expect(marker.prepareOptOutSecret(database().db, { secret: 'short' })).rejects.toThrow(/at least 32 characters/);
      await expect(marker.prepareOptOutSecret(database().db, { secret: marker.OPT_OUT_SECRET_PLACEHOLDER, production: true })).rejects.toThrow(/placeholder/);
      // A copied .env.example works in development: the placeholder counts as unset.
      expect(await marker.prepareOptOutSecret(database().db, { secret: marker.OPT_OUT_SECRET_PLACEHOLDER })).toBe('legacy-salt');
    });

    it('after migration, refuses a restart with a different or mistyped secret while markers exist', async () => {
      await marker.rememberOptOut(database().db, key('bot-a'), at);
      const stored = (await settings().findOne({ _id: marker.LEGACY_SALT_ID as never }))!.value as string;
      expect(await marker.prepareOptOutSecret(database().db, { secret: stored })).toBe('migrated');
      // The key check holds no key.
      expect(JSON.stringify(await settings().find().toArray())).not.toContain(stored);

      await expect(marker.prepareOptOutSecret(database().db, { secret: SECRET_A })).rejects.toThrow(/does not match the key the existing opt-out markers were made with/);
      await expect(marker.prepareOptOutSecret(database().db, { secret: `${stored.slice(0, -1)}x` })).rejects.toThrow(/does not match/);
      // The right secret still starts, and the kept opt-out still matches.
      expect(await marker.prepareOptOutSecret(database().db, { secret: stored })).toBe('secret');
      expect(await marker.findOptOut(database().db, key('bot-a'))).toMatchObject({ at });
    });

    it('refuses a restart without the secret outside production while markers exist, and creates no fresh salt', async () => {
      await settings().deleteMany({});
      await marker.prepareOptOutSecret(database().db, { secret: SECRET_A });
      await marker.rememberOptOut(database().db, key('bot-a'), at);

      await expect(marker.prepareOptOutSecret(database().db, {})).rejects.toThrow(/not set|no key is available/);
      expect(await settings().countDocuments({ _id: marker.LEGACY_SALT_ID as never })).toBe(0);
      expect(await marker.prepareOptOutSecret(database().db, { secret: SECRET_A })).toBe('secret');
      expect(await marker.findOptOut(database().db, key('bot-a'))).toMatchObject({ at });
    });

    it('never creates a fresh salt while markers exist, even with no key check stored', async () => {
      await marker.rememberOptOut(database().db, key('bot-a'), at);
      // A salt and key check lost from settings: a new salt would silently lift the opt-out.
      await settings().deleteMany({});
      await expect(marker.prepareOptOutSecret(database().db, {})).rejects.toThrow(/no key is available/);
      expect(await settings().countDocuments()).toBe(0);
    });

    it('lets a secret change while no marker exists', async () => {
      await marker.prepareOptOutSecret(database().db, { secret: SECRET_A });
      expect(await marker.prepareOptOutSecret(database().db, { secret: SECRET_B })).toBe('secret');
      expect(await marker.prepareOptOutSecret(database().db, {})).toBe('legacy-salt');
    });

    it('purges and gates end to end under a secret', async () => {
      await marker.prepareOptOutSecret(database().db, { secret: SECRET_A });
      const { key: chat } = await optedOutAndPurged();
      expect(await createTakeover({ store: store() }).isGated(chat)).toBe(true);
      expect(await settings().countDocuments({ _id: marker.LEGACY_SALT_ID as never })).toBe(0);
    });
  });
});
