import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ObjectId } from 'mongodb';
import { buildServer } from '../../src/server.ts';
import { hashPassword } from '../../src/users.ts';
import { createEngine } from '../../src/agents/engine.ts';
import { ensureAgentsIndexes, type AppointmentDoc } from '../../src/agents/types.ts';
import { buildCrmExport, CRM_COLUMNS, streamCrmExport, toCsv, validateCrmRow, viewingRevisions, type CrmRow } from '../../src/agents/crm-handoff.ts';
import type { AgentsStore } from '../../src/agents/types.ts';
import { deliverRow, SyntheticCrm } from '../../src/agents/crm-adapter.ts';
import { parseCsv } from '../../src/agents/csv.ts';
import { createAgentsStore, fixtureBot } from './helpers.ts';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';

// All identifiers below are synthetic.
const row = (overrides: Partial<CrmRow> = {}): CrmRow => ({
  schema_version: '1', office_ref: 'office-syn-a', viewing_ref: 'view-syn-007', revision: '2', customer_ref: 'cust-syn-071',
  external_listing_id: 'stock:DXB-042', inquiry_source: 'portal', agent_ref: 'agent-syn-02', consent_ref: 'consent-syn-071', viewing_status: 'confirmed',
  ...overrides,
});
const t = (minute: number) => new Date(Date.UTC(2026, 11, 1, 9, minute));
const appointment = (overrides: Partial<AppointmentDoc> = {}): Pick<AppointmentDoc, 'state' | 'createdAt' | 'decidedAt' | 'locationSharedAt' | 'timeHistory'> => ({
  state: 'requested', createdAt: t(0), decidedAt: null, locationSharedAt: null, ...overrides,
});

describe('CRM handoff status mapping', () => {
  it('numbers each revision and maps states to canonical statuses', () => {
    expect(viewingRevisions(appointment())).toEqual([{ revision: 1, status: 'requested' }]);
    expect(viewingRevisions(appointment({ state: 'declined', decidedAt: t(1) }))).toEqual([{ revision: 1, status: 'requested' }, { revision: 2, status: 'declined' }]);
    expect(viewingRevisions(appointment({ state: 'confirmed', decidedAt: t(1) })).at(-1)).toEqual({ revision: 2, status: 'confirmed' });
  });
  it('maps location-shared to confirmed only when the broker decision is recorded', () => {
    expect(viewingRevisions(appointment({ state: 'location-shared', decidedAt: t(1), locationSharedAt: t(2) })).map((r) => r.status)).toEqual(['requested', 'confirmed', 'confirmed']);
    expect(viewingRevisions(appointment({ state: 'location-shared', decidedAt: null, locationSharedAt: t(2) })).map((r) => r.status)).toEqual(['requested', 'unknown', 'unknown']);
    expect(viewingRevisions(appointment({ state: 'confirmed', decidedAt: null })).map((r) => r.status)).toEqual(['requested', 'unknown']);
  });
  it('adds revisions for reschedules without ever lowering the latest revision', () => {
    const history = [{ previousAt: t(30), requestedAt: t(40), decidedAt: t(5), accepted: true }];
    const pending = viewingRevisions(appointment({ state: 'reschedule-requested', decidedAt: t(1), locationSharedAt: t(2), timeHistory: history }));
    expect(pending.map((r) => r.status)).toEqual(['requested', 'confirmed', 'confirmed', 'unknown', 'confirmed', 'unknown']);
    const decided = viewingRevisions(appointment({ state: 'location-shared', decidedAt: t(1), locationSharedAt: t(2), timeHistory: [...history, { previousAt: t(40), requestedAt: t(50), decidedAt: t(9), accepted: false }] }));
    expect(decided.slice(0, pending.length - 1)).toEqual(pending.slice(0, -1));
    expect(decided.map((r) => r.revision).at(-1)).toBe(7);
    expect(decided.at(-1)?.status).toBe('confirmed');
  });
  it('falls back to the _id timestamp for an Appointment without createdAt (#99)', () => {
    const _id = ObjectId.createFromTime(t(3).getTime() / 1000);
    const legacy = { state: 'location-shared' as const, decidedAt: null, locationSharedAt: t(2), _id, timeHistory: [{ previousAt: t(30), requestedAt: t(40), decidedAt: t(4), accepted: true }] };
    // The location share at t(2) sorts before the request at t(3), which only the _id timestamp can place.
    expect(viewingRevisions(legacy).map((r) => r.status)).toEqual(['unknown', 'requested', 'unknown', 'unknown', 'unknown']);
    expect(viewingRevisions({ ...legacy, createdAt: null } as never).map((r) => r.status)).toEqual(['unknown', 'requested', 'unknown', 'unknown', 'unknown']);
  });
});

describe('CRM handoff row validation', () => {
  it('accepts the documented fixture and serialises it as text', () => {
    expect(validateCrmRow(row())).toEqual([]);
    const csv = toCsv([row({ external_listing_id: 'stock:007' })]);
    expect(csv.startsWith(`${CRM_COLUMNS.join(',')}\r\n`)).toBe(true);
    expect(parseCsv(csv)[1]).toContain('stock:007');
    // The streamed download writes these same bytes (#99).
    expect(toCsv([row(), row({ revision: '3', agent_ref: 'agent-syn-"x"' })])).toBe(
      'schema_version,office_ref,viewing_ref,revision,customer_ref,external_listing_id,inquiry_source,agent_ref,consent_ref,viewing_status\r\n'
      + '1,office-syn-a,view-syn-007,2,cust-syn-071,stock:DXB-042,portal,agent-syn-02,consent-syn-071,confirmed\r\n'
      + '1,office-syn-a,view-syn-007,3,cust-syn-071,stock:DXB-042,portal,"agent-syn-""x""",consent-syn-071,confirmed\r\n',
    );
    expect(toCsv([])).toBe(`${CRM_COLUMNS.join(',')}\r\n`);
  });
  it('rejects formulas and values outside ID or enum formats', () => {
    for (const prefix of ['=', '+', '-', '@']) {
      expect(validateCrmRow(row({ customer_ref: `${prefix}cmd` }))).toContain('customer_ref starts with a spreadsheet formula character');
    }
    expect(validateCrmRow(row({ external_listing_id: '=HYPERLINK("x")' }))).toHaveLength(1);
    expect(validateCrmRow(row({ inquiry_source: 'email' }))).toEqual(['inquiry_source is outside the approved format']);
    expect(validateCrmRow(row({ viewing_status: 'location-shared' }))).toEqual(['viewing_status is outside the approved format']);
    expect(validateCrmRow(row({ customer_ref: '+971500000000' }))).toHaveLength(1);
    expect(validateCrmRow(row({ agent_ref: 'agent syn' }))).toEqual(['agent_ref is outside the approved format']);
    expect(validateCrmRow(row({ revision: '0' }))).toEqual(['revision is outside the approved format']);
    expect(validateCrmRow(row({ consent_ref: '' }))).toEqual(['no consent reference']);
  });
});

describe('Synthetic CRM adapter', () => {
  it('stores the first write as one record', () => {
    const crm = new SyntheticCrm();
    const receipt = crm.write(row());
    expect(receipt).toEqual({ office_ref: 'office-syn-a', viewing_ref: 'view-syn-007', applied_revision: 2, outcome: 'applied', destination_record_ref: 'synthetic-crm-810', retryable: false });
    expect(crm.size).toBe(1);
    expect(crm.writes).toBe(1);
  });
  it('returns an unchanged receipt for a same-revision replay', () => {
    const crm = new SyntheticCrm();
    const first = crm.write(row());
    const replay = crm.write(row());
    expect(replay).toEqual({ ...first, outcome: 'unchanged' });
    expect(crm.writes).toBe(1);
    expect(crm.size).toBe(1);
  });
  it('sends a conflicting payload at the same revision to manual review', () => {
    const crm = new SyntheticCrm();
    crm.write(row());
    expect(crm.write(row({ viewing_status: 'declined' })).outcome).toBe('manual-review');
    expect(crm.lookup('office-syn-a', 'view-syn-007')?.row.viewing_status).toBe('confirmed');
    expect(crm.writes).toBe(1);
  });
  it('never regresses on a stale revision', () => {
    const crm = new SyntheticCrm();
    crm.write(row({ revision: '3', viewing_status: 'confirmed' }));
    const stale = crm.write(row({ revision: '1', viewing_status: 'requested' }));
    expect(stale).toMatchObject({ outcome: 'stale', applied_revision: 3 });
    expect(crm.lookup('office-syn-a', 'view-syn-007')?.row).toMatchObject({ revision: '3', viewing_status: 'confirmed' });
    expect(crm.writes).toBe(1);
    expect(crm.write(row({ revision: '4', viewing_status: 'declined' }))).toMatchObject({ outcome: 'applied', applied_revision: 4, destination_record_ref: 'synthetic-crm-810' });
    expect(crm.size).toBe(1);
  });
  it('makes zero writes for a row missing consent', () => {
    const crm = new SyntheticCrm();
    const receipt = crm.write(row({ consent_ref: '' }));
    expect(receipt).toMatchObject({ outcome: 'rejected', applied_revision: 0, destination_record_ref: null, reasons: ['no consent reference'] });
    expect(crm.writes).toBe(0);
    expect(crm.size).toBe(0);
  });
  it('looks the record up by viewing key before retrying after a lost receipt', () => {
    const crm = new SyntheticCrm();
    crm.loseNextReceipt = true;
    const receipt = deliverRow(crm, row());
    expect(crm.lookups).toBe(1);
    expect(receipt).toMatchObject({ outcome: 'applied', applied_revision: 2, destination_record_ref: 'synthetic-crm-810' });
    expect(crm.writes).toBe(1);
    expect(crm.size).toBe(1);
    // A later delivery of the same revision is a plain replay.
    expect(deliverRow(crm, row()).outcome).toBe('unchanged');
    expect(crm.writes).toBe(1);
  });
});

describe('CRM handoff export', () => {
  const database = useMemoryMongo({ replicaSet: true });
  let server: FastifyInstance;
  let dir: string;
  const store = () => createAgentsStore(database().db);
  const consent = (r: Omit<CrmRow, 'consent_ref'>) => `consent-syn-${r.customer_ref.slice(5, 13)}`;
  const auth = (user: string, pass: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agents-crm-'));
    await ensureAgentsIndexes(store());
    const engine = createEngine({ store: store(), defaultTimezone: 'UTC', llm: async () => ({ text: 'unused', toolCalls: [] }) });
    server = buildServer({ logger: false, inventory: { items: [], apiKey: 'unused' }, agents: { database: database(), store: store(), engine, datasetDir: dir, defaultTimezone: 'UTC' } });
    await server.ready();
  });
  afterAll(async () => { await server?.close(); if (dir) await rm(dir, { recursive: true, force: true }); });

  /** A Listing with a brokerage reference, a linked Property Agent and one location-shared viewing. */
  async function seed(reference = 'DXB-042') {
    const bot = await fixtureBot(store(), null, 700_000_123);
    const listingId = new ObjectId();
    await store().rows.insertOne({ _id: listingId, datasetId: new ObjectId(), index: 1, data: { ref: reference }, location: 'Marina', unitType: '2BHK', price: 5500, images: [], sourceReference: reference });
    const { insertedId } = await store().appointments.insertOne({
      botId: bot._id, listingId, listingSummary: 'Marina 2BHK SECRET-SUMMARY', customer: { channel: 'telegram', chatId: '555000111', name: 'Synthetic Customer' },
      scheduledFor: t(60), state: 'location-shared', agentNotifiedAt: t(0), locationPromptMessageId: 42, createdAt: t(0), decidedAt: t(1), locationSharedAt: t(2),
    });
    await store().messages.insertOne({ botId: bot._id, channel: 'telegram', chatId: '555000111', role: 'customer', text: 'RAW CHAT TEXT', listingIds: [], createdAt: t(0) });
    return { bot, listingId, appointmentId: insertedId };
  }

  it('blocks every row while consent is undefined and says so', async () => {
    await seed();
    const result = await buildCrmExport(store());
    expect(result.rows).toEqual([]);
    expect(result.consentDefined).toBe(false);
    expect(result.blocked).toHaveLength(3);
    expect(result.blocked.every((b) => b.reasons.includes('consent source not defined'))).toBe(true);
  });

  it('exports one row per revision with opaque references and no contact details', async () => {
    const { appointmentId, bot } = await seed('007-A');
    const result = await buildCrmExport(store(), { consent });
    expect(result.blocked).toEqual([]);
    expect(result.rows.map((r) => [r.revision, r.viewing_status])).toEqual([['1', 'requested'], ['2', 'confirmed'], ['3', 'confirmed']]);
    const first = result.rows[0]!;
    expect(first).toMatchObject({ schema_version: '1', office_ref: `office-${bot._id}`, viewing_ref: `view-${appointmentId}`, external_listing_id: 'stock:007-A', inquiry_source: 'telegram' });
    expect(first.customer_ref).toMatch(/^cust-[0-9a-f]{16}$/);
    expect(first.agent_ref).toMatch(/^agent-[0-9a-f]{16}$/);
    const csv = toCsv(result.rows);
    for (const secret of ['555000111', 'Synthetic Customer', 'SECRET-SUMMARY', 'RAW CHAT TEXT', '700000123', '123456:abcdefghij']) expect(csv).not.toContain(secret);
    // References are stable across exports.
    expect((await buildCrmExport(store(), { consent })).rows).toEqual(result.rows);
  });

  it('blocks rows with formula, unknown or missing values instead of exporting them', async () => {
    await seed('=HYPERLINK("http://example.invalid")');
    const formula = await buildCrmExport(store(), { consent });
    expect(formula.rows).toEqual([]);
    expect(formula.blocked[0]?.reasons).toEqual(['external_listing_id is outside the approved format']);
    const unconsented = await buildCrmExport(store(), { consent: () => null });
    expect(unconsented.blocked[0]?.reasons).toContain('no consent reference');
    const badConsent = await buildCrmExport(store(), { consent: () => '@evil' });
    expect(badConsent.blocked[0]?.reasons).toContain('consent_ref starts with a spreadsheet formula character');
  });

  it('serves the download to admins only, with consent blocking stated', async () => {
    await seed();
    await database().users.insertOne({ username: 'admin', password: hashPassword('correct'), isAdmin: true, channelIdentities: [], createdAt: new Date() });
    await database().users.insertOne({ username: 'member', password: hashPassword('correct'), isAdmin: false, channelIdentities: [], createdAt: new Date() });
    expect((await server.inject({ method: 'GET', url: '/agents/crm-handoff.csv' })).statusCode).toBe(401);
    expect((await server.inject({ method: 'GET', url: '/agents/crm-handoff.csv', headers: auth('member', 'correct') })).statusCode).toBe(403);
    const download = await server.inject({ method: 'GET', url: '/agents/crm-handoff.csv', headers: auth('admin', 'correct') });
    expect(download.statusCode).toBe(200);
    expect(download.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(download.headers['content-disposition']).toContain('attachment');
    expect(download.headers['x-crm-blocked-rows']).toBe('3');
    expect(download.headers['x-crm-blocked-reason']).toBe('consent source not defined');
    expect(download.body).toBe(`${CRM_COLUMNS.join(',')}\r\n`);
    const page = await server.inject({ method: 'GET', url: '/agents/crm-handoff', headers: auth('admin', 'correct') });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Consent source is not defined by the owner yet');
    expect(page.body).toContain('0 rows ready, 3 rows blocked.');
  });

  it('exports every Appointment past the old 5000 cap, newest included (#80)', async () => {
    const { bot, listingId } = await seed();
    const base = { botId: bot._id, listingId, listingSummary: 'Synthetic', customer: { channel: 'telegram', chatId: '555000222', name: null }, scheduledFor: t(60), state: 'requested' as const, agentNotifiedAt: null, locationPromptMessageId: null, decidedAt: null, locationSharedAt: null };
    await store().appointments.insertMany(Array.from({ length: 5000 }, (_, i) => ({ ...base, scheduledFor: new Date(t(60).getTime() + i * 60_000), createdAt: new Date(t(10).getTime() + i * 1000) })));
    const { insertedId: newest } = await store().appointments.insertOne({ ...base, scheduledFor: new Date(Date.UTC(2027, 0, 2)), createdAt: new Date(Date.UTC(2027, 0, 1)) });
    const result = await buildCrmExport(store(), { consent });
    expect(result.blocked).toEqual([]);
    // 3 revisions for the seeded viewing plus one per requested viewing.
    expect(result.rows).toHaveLength(5004);
    expect(new Set(result.rows.map((r) => r.viewing_ref)).size).toBe(5002);
    expect(result.rows.at(-1)?.viewing_ref).toBe(`view-${newest}`);
  }, 60_000);

  it('pages through Appointments in batches without skipping or repeating any (#80)', async () => {
    const { bot, listingId } = await seed();
    const same = t(5);
    const base = { botId: bot._id, listingId, listingSummary: 'Synthetic', customer: { channel: 'telegram', chatId: '555000333', name: null }, scheduledFor: t(60), state: 'requested' as const, agentNotifiedAt: null, locationPromptMessageId: null, decidedAt: null, locationSharedAt: null };
    // Equal createdAt values straddle batch boundaries, so paging must break ties by _id.
    await store().appointments.insertMany(Array.from({ length: 7 }, (_, i) => ({ ...base, scheduledFor: new Date(t(60).getTime() + i * 60_000), createdAt: same })));
    const all = await store().appointments.find().sort({ createdAt: 1, _id: 1 }).toArray();
    const paged = await buildCrmExport(store(), { consent, batchSize: 3 });
    expect([...new Set(paged.rows.map((r) => r.viewing_ref))]).toEqual(all.map((a) => `view-${a._id}`));
    expect(paged.rows).toEqual((await buildCrmExport(store(), { consent })).rows);
  });

  it('exports Appointments without createdAt by their _id timestamp, in order and once each, across batches (#99)', async () => {
    const { bot, listingId, appointmentId: seeded } = await seed();
    const base = { botId: bot._id, listingId, listingSummary: 'Synthetic', customer: { channel: 'telegram', chatId: '555000444', name: null }, scheduledFor: t(60), state: 'requested' as const, agentNotifiedAt: null, locationPromptMessageId: null, decidedAt: null, locationSharedAt: null };
    const at = (minute: number) => ObjectId.createFromTime(t(minute).getTime() / 1000);
    // Older documents without createdAt, before, between and after dated ones (the seeded viewing is at t(0)).
    const before = at(-5), between = at(3), tied = at(5), after = at(20);
    let slot = 0;
    const scheduledFor = () => new Date(t(60).getTime() + ++slot * 60_000);
    for (const _id of [after, before, tied, between]) await store().appointments.insertOne({ ...base, scheduledFor: scheduledFor(), _id } as never);
    const { insertedId: dated5 } = await store().appointments.insertOne({ ...base, scheduledFor: scheduledFor(), createdAt: t(5) });
    const { insertedId: dated10 } = await store().appointments.insertOne({ ...base, scheduledFor: scheduledFor(), createdAt: t(10) });
    const { insertedId: nullDate } = await store().appointments.insertOne({ ...base, scheduledFor: scheduledFor(), _id: at(7), createdAt: null } as never);
    const expected = [before, seeded, between, ...(tied.toHexString() < dated5.toHexString() ? [tied, dated5] : [dated5, tied]), nullDate, dated10, after].map((id) => `view-${id}`);
    for (const batchSize of [1, 2, 3, 500]) {
      const result = await buildCrmExport(store(), { consent, batchSize });
      expect(result.blocked).toEqual([]);
      expect([...new Set(result.rows.map((r) => r.viewing_ref))]).toEqual(expected);
      expect(result.rows).toHaveLength(expected.length + 2);
    }
  });

  it('hands each row over as its batch is built, before later batches are read (#99)', async () => {
    const { bot, listingId } = await seed();
    const base = { botId: bot._id, listingId, listingSummary: 'Synthetic', customer: { channel: 'telegram', chatId: '555000555', name: null }, scheduledFor: t(60), state: 'requested' as const, agentNotifiedAt: null, locationPromptMessageId: null, decidedAt: null, locationSharedAt: null };
    await store().appointments.insertMany([1, 2, 3].map((minute) => ({ ...base, scheduledFor: t(60 + minute), createdAt: t(minute) })));
    const real = store();
    let finds = 0;
    const appointments = new Proxy(real.appointments, {
      get(target, key, receiver) {
        if (key === 'find') return (...args: unknown[]) => { finds++; return (target.find as (...a: unknown[]) => unknown)(...args); };
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const counted = { ...real, appointments } as AgentsStore;
    const seen: Array<{ viewing: string; finds: number }> = [];
    const totals = await streamCrmExport(counted, { row: (r) => { seen.push({ viewing: r.viewing_ref, finds }); } }, { consent, batchSize: 1 });
    expect(totals).toEqual({ exported: 6, blocked: 0, consentDefined: true });
    expect(seen).toHaveLength(6);
    expect(seen[0]!.finds).toBeLessThan(finds);
    expect(seen.map((s) => s.viewing)).toEqual((await buildCrmExport(store(), { consent })).rows.map((r) => r.viewing_ref));
  });

  it('streams the CSV download byte for byte as before, with the same headers and no spool file left (#99)', async () => {
    const { bot, listingId } = await seed();
    const base = { botId: bot._id, listingId, listingSummary: 'Synthetic', customer: { channel: 'telegram', chatId: '555000666', name: null }, scheduledFor: t(60), state: 'requested' as const, agentNotifiedAt: null, locationPromptMessageId: null, decidedAt: null, locationSharedAt: null };
    await store().appointments.insertMany(Array.from({ length: 1200 }, (_, i) => ({ ...base, scheduledFor: new Date(t(60).getTime() + i * 60_000), createdAt: new Date(t(10).getTime() + i * 1000) })));
    const engine = createEngine({ store: store(), defaultTimezone: 'UTC', llm: async () => ({ text: 'unused', toolCalls: [] }) });
    const consenting = buildServer({ logger: false, inventory: { items: [], apiKey: 'unused' }, agents: { database: database(), store: store(), engine, datasetDir: dir, defaultTimezone: 'UTC', crmConsent: consent } });
    try {
      await consenting.ready();
      await database().users.insertOne({ username: 'admin', password: hashPassword('correct'), isAdmin: true, channelIdentities: [], createdAt: new Date() });
      await database().users.insertOne({ username: 'member', password: hashPassword('correct'), isAdmin: false, channelIdentities: [], createdAt: new Date() });
      const spools = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('crm-handoff-')).length;
      const spoolsBefore = await spools();
      expect((await consenting.inject({ method: 'GET', url: '/agents/crm-handoff.csv' })).statusCode).toBe(401);
      expect((await consenting.inject({ method: 'GET', url: '/agents/crm-handoff.csv', headers: auth('member', 'correct') })).statusCode).toBe(403);
      const download = await consenting.inject({ method: 'GET', url: '/agents/crm-handoff.csv', headers: auth('admin', 'correct') });
      const expected = toCsv((await buildCrmExport(store(), { consent })).rows);
      expect(download.statusCode).toBe(200);
      expect(download.body).toBe(expected);
      expect(download.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(download.headers['content-disposition']).toBe('attachment; filename="crm-handoff-v1.csv"');
      expect(download.headers['content-length']).toBe(String(Buffer.byteLength(expected)));
      expect(download.headers['x-crm-exported-rows']).toBe('1203');
      expect(download.headers['x-crm-blocked-rows']).toBe('0');
      expect(download.headers['x-crm-blocked-reason']).toBe('see console');
      expect(await spools()).toBe(spoolsBefore);
      const page = await consenting.inject({ method: 'GET', url: '/agents/crm-handoff', headers: auth('admin', 'correct') });
      expect(page.body).toContain('1203 rows ready, 0 rows blocked.');
    } finally {
      await consenting.close();
    }
  }, 60_000);

  it('clears the deleted bot\'s CRM references and keeps other bots\' (#80)', async () => {
    const { bot } = await seed();
    const other = await seed('DXB-043');
    await buildCrmExport(store(), { consent });
    expect(await store().crmRefs.countDocuments({ key: { $regex: `^${bot._id}:` } })).toBe(2);
    await database().users.insertOne({ username: 'admin', password: hashPassword('correct'), isAdmin: true, channelIdentities: [], createdAt: new Date() });
    const deleted = await server.inject({ method: 'POST', url: `/agents/bots/${bot._id}/delete`, headers: auth('admin', 'correct'), payload: {} });
    expect(deleted.statusCode).toBe(303);
    const left = await store().crmRefs.find().toArray();
    expect(left.some((r) => r.key.startsWith(`${bot._id}:`))).toBe(false);
    expect(left.some((r) => r.key.includes('555000111') && r.key.startsWith(`${other.bot._id}:`))).toBe(true);
    expect(left.filter((r) => r.key.startsWith(`${other.bot._id}:`))).toHaveLength(2);
  });
});
