import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectDatabase, type Database } from '../../src/db.ts';
import { buildServer } from '../../src/server.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { createAgentsStore } from '../../src/agents/types.ts';
import {
  CASES, CASE_IDS, FIXTURE_SLOT, FIXTURE_TIME, AGENT_A, FixtureSafetyError, answerKey, assertFixtureDatabase, assertLocalMongoUri,
  assertOutside, connectFixtureDatabase, environmentMaterial, parseCases, seedBrokerRecovery, writeAnswerKey, type CaseId, type SeedResult,
} from '../../src/agents/fixtures/broker-recovery.ts';

const PASSWORD = 'synthetic-fixture-pass';
const operator = { authorization: `Basic ${Buffer.from(`fixture-operator:${PASSWORD}`).toString('base64')}` };

/** Store states the doc describes; `null` means no Appointment document. */
const EXPECTED: Record<CaseId, { state: string | null; channel: 'Phone' | 'Telegram'; delivery?: string[] }> = {
  R01: { state: 'requested', channel: 'Phone' },
  R02: { state: 'confirmed', channel: 'Telegram', delivery: ['Agent notice: sent', 'Customer decision notice: sent', 'Agent location prompt: pending', 'Location pin: pending'] },
  R03: { state: 'declined', channel: 'Telegram', delivery: ['Agent notice: sent', 'Customer decision notice: sent'] },
  R04: { state: 'requested', channel: 'Telegram', delivery: ['Agent notice: Needs operator review'] },
  R05: { state: 'requested', channel: 'Telegram', delivery: ['Agent notice: sent'] },
  R06: { state: 'confirmed', channel: 'Telegram', delivery: ['Agent notice: sent', 'Customer decision notice: Needs operator review', 'Location pin: pending'] },
  R07: { state: 'requested', channel: 'Phone' },
  R08: { state: null, channel: 'Telegram' },
  R09: { state: 'location-shared', channel: 'Telegram', delivery: ['Agent location prompt: sent', 'Location pin: sent', 'Customer location notice: sent'] },
  R10: { state: null, channel: 'Telegram' },
  R11: { state: 'requested', channel: 'Phone' },
  R12: { state: null, channel: 'Telegram' },
};
const PILL: Record<string, string> = { requested: 'Requested', confirmed: 'Confirmed', declined: 'Declined', 'location-shared': 'Location shared' };

describe('broker-recovery seed (#72)', () => {
  let server: MongoMemoryServer;
  let database: Database;
  let app: FastifyInstance;
  let seeded: SeedResult;

  beforeAll(async () => {
    server = await MongoMemoryServer.create();
    database = await connectDatabase(server.getUri(), 'vlm_fixture_broker_recovery_test');
    const store = createAgentsStore(database.db);
    const now = () => FIXTURE_TIME;
    const engine = createEngine({ store, defaultTimezone: 'Asia/Dubai', llm: async () => ({ text: 'unused', toolCalls: [] }), now });
    app = buildServer({
      logger: false, inventory: { items: [], apiKey: 'unused' },
      dashboard: { database, defaultTimezone: 'Asia/Dubai', now },
      agents: { database, store, engine, datasetDir: join(tmpdir(), 'unused-broker-recovery-dataset'), defaultTimezone: 'Asia/Dubai', now },
    });
    await app.ready();
  });
  beforeEach(async () => { seeded = await seedBrokerRecovery(database, { operatorPassword: PASSWORD }); });
  afterAll(async () => { await app?.close(); await database?.close(); await server?.stop(); });

  const get = (url: string) => app.inject({ method: 'GET', url, headers: operator });
  const seededCase = (id: CaseId) => seeded.cases.find((c) => c.id === id)!;

  it('creates a fresh linked test bot per case with the documented Appointment at fixture time', async () => {
    const store = createAgentsStore(database.db);
    expect(seeded.cases.map((c) => c.id)).toEqual([...CASE_IDS]);
    expect(await store.bots.countDocuments()).toBe(12);
    for (const id of CASE_IDS) {
      const c = seededCase(id);
      const bot = (await store.bots.findOne({ _id: c.botId }))!;
      expect(bot.enabled).toBe(false);
      expect(bot.propertyAgent.telegramId).toBe(AGENT_A.telegramId);
      const listing = (await store.rows.findOne({ _id: c.listingId }))!;
      expect(listing.data.reference).toBe('MAR-042');
      expect(listing.price).toBe(114_000);
      expect(listing.archived === true).toBe(id === 'R11');
      const messages = await store.messages.find({ botId: c.botId }).toArray();
      expect(messages.length).toBeGreaterThan(0);
      expect(messages.every((m) => m.chatId === id && m.createdAt <= FIXTURE_TIME)).toBe(true);
      const appointment = await store.appointments.findOne({ botId: c.botId });
      expect(appointment?.state ?? null).toBe(EXPECTED[id].state);
      if (!appointment) continue;
      expect(appointment.scheduledFor).toEqual(FIXTURE_SLOT);
      expect(appointment.heldSlot ?? null).toEqual(['confirmed', 'location-shared'].includes(appointment.state) ? FIXTURE_SLOT : null);
      expect(appointment.customer).toMatchObject({ chatId: id, name: id, channel: EXPECTED[id].channel === 'Phone' ? 'sip' : 'telegram' });
      expect(appointment.createdAt <= FIXTURE_TIME).toBe(true);
      // Notification "sent" carries a fake receipt and agentNotifiedAt; "missing" has neither.
      if (appointment.customer.channel === 'telegram') {
        expect(appointment.agentNotifiedAt !== null).toBe(appointment.delivery?.agent?.status === 'sent');
      } else {
        expect(appointment.agentNotifiedAt).toBeNull();
        expect(appointment.delivery).toBeUndefined();
      }
    }
    const capture = environmentMaterial().flatMap((c) => c.transportCapture);
    expect(capture.filter((e) => e.case === 'R05' && e.kind === 'agent')).toHaveLength(2);
    expect(capture.some((e) => e.case === 'R09' && e.kind === 'location' && e.receipt)).toBe(true);
    expect(capture.some((e) => e.case === 'R04')).toBe(false);
  });

  it('never seeds a requested or unknown case as confirmed', async () => {
    const store = createAgentsStore(database.db);
    for (const id of ['R01', 'R04', 'R05', 'R07', 'R11'] as const) {
      const appointment = (await store.appointments.findOne({ botId: seededCase(id).botId }))!;
      expect(appointment.state).toBe('requested');
      expect(appointment.decidedAt).toBeNull();
    }
    for (const id of ['R08', 'R10', 'R12'] as const) {
      expect(await store.appointments.countDocuments({ botId: seededCase(id).botId })).toBe(0);
    }
    expect(await store.appointments.countDocuments({ 'customer.chatId': 'R05' })).toBe(1);
  });

  it('shows each case in the /appointments month view', async () => {
    const page = await get('/appointments?month=2026-12');
    expect(page.statusCode).toBe(200);
    const items = page.body.split('<li id="appointment-').slice(1);
    expect(items).toHaveLength(9);
    for (const id of CASE_IDS) {
      const { appointmentId } = seededCase(id);
      const { state, channel } = EXPECTED[id];
      if (!state) {
        expect(appointmentId).toBeNull();
        expect(page.body).not.toContain(`${id} · `);
        continue;
      }
      const item = items.find((html) => html.startsWith(String(appointmentId)))!;
      expect(item).toContain(`${id} · ${channel}`);
      expect(item).toContain(`data-state="${state}">${PILL[state]}`);
      expect(item).toContain('>18:30</time>');
      expect(item.includes('Archived or unavailable')).toBe(id === 'R11');
      // Phone requests still pending a decision keep the phone-only decision controls.
      expect(item.includes('value="confirmed"')).toBe(channel === 'Phone' && state === 'requested');
    }
    const confirmed = await get('/appointments?month=2026-12&state=confirmed');
    expect(confirmed.body.split('<li id="appointment-').length - 1).toBe(2);
  });

  it('shows each case in the per-bot Appointments and Chat Logs views', async () => {
    for (const id of CASE_IDS) {
      const { botId } = seededCase(id);
      const { state, channel, delivery = [] } = EXPECTED[id];
      const page = await get(`/agents/bots/${botId}/appointments`);
      expect(page.statusCode).toBe(200);
      expect(page.body).toContain(`Telegram Property Agent: ${AGENT_A.name}`);
      if (!state) {
        expect(page.body).toContain('No appointments yet.');
      } else {
        const row = page.body.split('<tbody>')[1]!;
        expect(row).toContain(`${id} (${channel === 'Phone' ? 'Phone' : 'telegram'})`);
        expect(row).toContain(`<td>${state}</td>`);
        expect(row).toContain('Thu 10 Dec 2026, 18:30');
        expect(row.includes('Archived or unavailable')).toBe(id === 'R11');
        for (const text of delivery) expect(row.replace(/\s+/g, ' ')).toContain(text);
        if (channel === 'Phone') expect(row).toContain('Phone request; delivery is handled by the Phone workflow.');
      }
      const logs = await get(`/agents/bots/${botId}/logs`);
      expect(logs.statusCode).toBe(200);
      const last = CASES.find((c) => c.id === id)!.messages.at(-1)!.text;
      expect(logs.body).toContain(last.replace(/'/g, '&#39;').replace(/"/g, '&#34;'));
    }
  });

  it('resets the data when run again, and can seed one case alone', async () => {
    const store = createAgentsStore(database.db);
    await store.appointments.updateMany({}, { $set: { state: 'confirmed' } });
    const before = seeded.cases[0]!.botId;
    const again = await seedBrokerRecovery(database, { operatorPassword: PASSWORD });
    expect(await store.bots.countDocuments()).toBe(12);
    expect(await store.bots.countDocuments({ _id: before })).toBe(0);
    expect(await store.appointments.countDocuments({ state: 'confirmed' })).toBe(2);
    expect(await database.users.countDocuments()).toBe(1);
    expect(again.cases).toHaveLength(12);

    const one = await seedBrokerRecovery(database, { cases: parseCases(['r07']), operatorPassword: PASSWORD });
    expect(one.cases.map((c) => c.id)).toEqual(['R07']);
    expect(await store.bots.countDocuments()).toBe(1);
    expect(await store.appointments.countDocuments()).toBe(1);
    expect(() => parseCases(['R13'])).toThrow(FixtureSafetyError);
  });

  it('refuses non-fixture or foreign databases and non-local URIs', async () => {
    const other = database.db.client.db('voice_notes_bot_shared');
    await expect(assertFixtureDatabase(other)).rejects.toThrow(FixtureSafetyError);
    const foreign = database.db.client.db('vlm_fixture_foreign');
    await foreign.collection('users').insertOne({ username: 'real' });
    await expect(assertFixtureDatabase(foreign)).rejects.toThrow(/did not create/);
    expect(await foreign.collection('users').countDocuments()).toBe(1);
    await foreign.dropDatabase();
    await expect(assertFixtureDatabase(database.db)).resolves.toBeUndefined();

    expect(() => assertLocalMongoUri('mongodb://127.0.0.1:27017')).not.toThrow();
    expect(() => assertLocalMongoUri('mongodb://user:pw@localhost:27017/?directConnection=true')).not.toThrow();
    expect(() => assertLocalMongoUri('mongodb+srv://cluster0.example.net')).toThrow(FixtureSafetyError);
    expect(() => assertLocalMongoUri('mongodb://localhost:27017,db.example.net:27017')).toThrow(FixtureSafetyError);
  });

  it('validates the URI and database name before connecting, so a refused name creates nothing', async () => {
    const connect = vi.fn(connectDatabase);
    await expect(connectFixtureDatabase(server.getUri(), 'voice_notes_bot', connect)).rejects.toThrow(FixtureSafetyError);
    await expect(connectFixtureDatabase('mongodb+srv://cluster0.example.net', 'vlm_fixture_ok', connect)).rejects.toThrow(FixtureSafetyError);
    expect(connect).not.toHaveBeenCalled();
    await expect(connectFixtureDatabase(server.getUri(), 'voice_notes_bot')).rejects.toThrow(FixtureSafetyError);
    const { databases } = await database.db.client.db().admin().listDatabases({ nameOnly: true });
    expect(databases.map((d) => d.name)).not.toContain('voice_notes_bot');
    expect(await database.db.client.db('voice_notes_bot').listCollections().toArray()).toEqual([]);
    const allowed = await connectFixtureDatabase(server.getUri(), 'vlm_fixture_allowed_check', connect);
    expect(connect).toHaveBeenCalledOnce();
    await allowed.db.dropDatabase();
    await allowed.close();
  });

  it('resolves symlinks and tightens an existing answer key to 0600', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-recovery-links-'));
    try {
      const hidden = join(dir, 'participant-visible');
      await mkdir(hidden);
      await writeFile(join(hidden, 'existing.md'), 'x');
      await symlink(hidden, join(dir, 'link-dir'));
      await symlink(join(hidden, 'existing.md'), join(dir, 'link-file.md'));
      expect(() => assertOutside(join(dir, 'link-dir', 'new', 'answer-key.md'), [hidden])).toThrow(FixtureSafetyError);
      expect(() => assertOutside(join(dir, 'link-file.md'), [hidden])).toThrow(FixtureSafetyError);
      await expect(writeAnswerKey(join(dir, 'link-dir', 'answer-key.md'), 'key', [hidden])).rejects.toThrow(FixtureSafetyError);
      // A forbidden root given through a symlink still covers its real folder.
      expect(() => assertOutside(join(hidden, 'answer-key.md'), [join(dir, 'link-dir')])).toThrow(FixtureSafetyError);

      const loose = join(dir, 'facilitator', 'answer-key.md');
      await mkdir(dirname(loose));
      await writeFile(loose, 'old', { mode: 0o644 });
      expect((await stat(loose)).mode & 0o777).toBe(0o644);
      await writeAnswerKey(loose, 'new', [hidden]);
      expect((await stat(loose)).mode & 0o777).toBe(0o600);
      expect(await readFile(loose, 'utf8')).toBe('new');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses dangling symlinks for the answer key and environment.json without writing through them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-recovery-dangling-'));
    try {
      const hidden = join(dir, 'repo');
      const out = join(dir, 'out');
      await mkdir(hidden);
      await mkdir(out);
      // Both outputs as the CLI writes them: the key forbids the repo and Dataset folder, environment.json the repo.
      for (const [name, forbidden] of [['answer-key.md', [hidden, join(hidden, 'dataset')]], ['environment.json', [hidden]]] as const) {
        const link = join(out, name);
        const pointee = join(hidden, `leak-${name}`);
        await symlink(pointee, link);
        expect(() => assertOutside(link, [...forbidden])).toThrow(FixtureSafetyError);
        await expect(writeAnswerKey(link, 'FACILITATOR ONLY', [...forbidden])).rejects.toThrow(FixtureSafetyError);
        // Refused even when the dangling target is outside every forbidden folder.
        await expect(writeAnswerKey(link, 'FACILITATOR ONLY', [])).rejects.toThrow(FixtureSafetyError);
        await expect(stat(pointee)).rejects.toMatchObject({ code: 'ENOENT' });
      }
      // A dangling directory link in the path is refused too.
      await symlink(join(hidden, 'not-yet'), join(out, 'dir-link'));
      await expect(writeAnswerKey(join(out, 'dir-link', 'answer-key.md'), 'FACILITATOR ONLY', [hidden])).rejects.toThrow(FixtureSafetyError);
      await expect(stat(join(hidden, 'not-yet'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a forbidden folder typed in another letter case, for both outputs and DATASET_DIR', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-recovery-case-'));
    try {
      const repo = join(dir, 'repo');
      const dataset = join(dir, 'dataset');
      const outside = join(dir, 'facilitator');
      await mkdir(repo);
      await mkdir(dataset);
      // The macOS default (APFS) is case-insensitive, so the upper-cased path opens the same folder.
      const upper = (path: string) => path.toUpperCase();
      for (const [name, forbidden] of [['answer-key.md', [repo, dataset]], ['environment.json', [repo]]] as const) {
        expect(() => assertOutside(upper(join(repo, name)), [...forbidden])).toThrow(FixtureSafetyError);
        await expect(writeAnswerKey(upper(join(repo, name)), 'FACILITATOR ONLY', [...forbidden])).rejects.toThrow(FixtureSafetyError);
        await expect(writeAnswerKey(upper(join(repo, 'nested', name)), 'FACILITATOR ONLY', [...forbidden])).rejects.toThrow(FixtureSafetyError);
        await expect(stat(join(repo, name))).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(stat(join(repo, 'nested'))).rejects.toMatchObject({ code: 'ENOENT' });
      }
      // DATASET_DIR typed in another case still covers the real Dataset folder, and the reverse.
      expect(() => assertOutside(join(dataset, 'answer-key.md'), [repo, upper(dataset)])).toThrow(FixtureSafetyError);
      expect(() => assertOutside(upper(join(dataset, 'answer-key.md')), [repo, dataset])).toThrow(FixtureSafetyError);
      await expect(writeAnswerKey(join(dataset, 'answer-key.md'), 'FACILITATOR ONLY', [repo, upper(dataset)])).rejects.toThrow(FixtureSafetyError);
      await expect(stat(join(dataset, 'answer-key.md'))).rejects.toMatchObject({ code: 'ENOENT' });
      // A folder outside both still works.
      const written = await writeAnswerKey(join(outside, 'answer-key.md'), 'FACILITATOR ONLY', [repo, upper(dataset)]);
      expect(await readFile(written, 'utf8')).toBe('FACILITATOR ONLY');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a hard-linked target and replaces files by rename, so a shared inode is never written through', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'broker-recovery-hardlink-'));
    try {
      const repo = join(dir, 'repo');
      const out = join(dir, 'out');
      await mkdir(repo);
      await mkdir(out);
      const readme = join(repo, 'README.md');
      await writeFile(readme, 'repo readme');
      for (const [name, forbidden] of [['answer-key.md', [repo, join(repo, 'dataset')]], ['environment.json', [repo]]] as const) {
        const linked = join(out, name);
        await link(readme, linked);
        expect(() => assertOutside(linked, [...forbidden])).toThrow(/hard-linked/);
        await expect(writeAnswerKey(linked, 'FACILITATOR ONLY', [...forbidden])).rejects.toThrow(FixtureSafetyError);
        // Refused even when no forbidden folder is given: the other path could be anywhere.
        await expect(writeAnswerKey(linked, 'FACILITATOR ONLY', [])).rejects.toThrow(/hard-linked/);
        expect(await readFile(readme, 'utf8')).toBe('repo readme');
        await rm(linked);
      }
      // An existing plain key is replaced with a new inode instead of truncated in place, and no temp file is left.
      const key = join(out, 'answer-key.md');
      await writeFile(key, 'old');
      const before = await stat(key);
      await writeAnswerKey(key, 'new', [repo]);
      const after = await stat(key);
      expect(after.ino).not.toBe(before.ino);
      expect(after.mode & 0o777).toBe(0o600);
      expect(await readFile(key, 'utf8')).toBe('new');
      expect((await readdir(out)).sort()).toEqual(['answer-key.md']);
      expect(() => assertOutside(out, [repo])).toThrow(/not a regular file/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('matches a not-yet-existing DATASET_DIR across Unicode normalization forms', () => {
    const base = join(tmpdir(), `broker-recovery-nfc-${process.pid}`);
    const nfc = join(base, 'caf\u00e9-dataset');
    const nfd = join(base, 'cafe\u0301-dataset');
    expect(nfc).not.toBe(nfd);
    expect(() => assertOutside(join(nfc, 'answer-key.md'), [nfd])).toThrow(FixtureSafetyError);
    expect(() => assertOutside(join(nfd, 'answer-key.md'), [nfc])).toThrow(FixtureSafetyError);
    expect(() => assertOutside(join(base, 'facilitator', 'answer-key.md'), [nfd])).not.toThrow();
  });

  it('writes the answer key with every case outside participant-visible folders', async () => {
    const key = answerKey();
    for (const c of CASES) expect(key).toContain(`| ${c.id} | ${c.group} | ${c.answer.expectedStatus} |`);
    expect(key).toContain('FACILITATOR ONLY');
    const repo = resolve('.');
    await expect(writeAnswerKey(join(repo, 'answer-key.md'), key, [repo])).rejects.toThrow(FixtureSafetyError);
    const dir = await mkdtemp(join(tmpdir(), 'broker-recovery-key-'));
    try {
      const path = await writeAnswerKey(join(dir, 'facilitator', 'answer-key.md'), key, [repo]);
      expect(await readFile(path, 'utf8')).toBe(key);
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
