import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { ObjectId } from 'mongodb';
import { buildServer } from '../../src/server.ts';
import { hashPassword } from '../../src/users.ts';
import { currentListingIds } from '../../src/agents/appointments.ts';
import { currentListing, datasetRevision, getListing, importDataset, listingFreshness, searchListings } from '../../src/agents/dataset.ts';
import type { AgentsStore } from '../../src/agents/types.ts';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureDir } from './helpers.ts';

// Ticket #68: the #25 synthetic brokerage export at its fixture clock and a 30-day freshness window.
const repo = join(import.meta.dirname, '..', '..');
const exportFile = join(repo, 'docs', 'market', 'fixtures', 'synthetic-brokerage-export.csv');
const clock = new Date('2026-12-03T08:00:00Z');
const now = () => clock;
const listingMaxAgeDays = 30;
const freshness = listingFreshness(listingMaxAgeDays, clock);
const mapping = { location: 'community', unit_type: 'bedrooms', price: 'asking_rent', images: 'photo_files', payment: 'lease_terms' };
const auth = { authorization: `Basic ${Buffer.from('operator:fixture-pass').toString('base64')}` };

async function brokerageDir() {
  const f = await fixtureDir();
  await copyFile(exportFile, join(f.dir, 'export.csv'));
  // The two images shipped in ticket 08. missing-synthetic.png stays absent.
  for (const image of ['listing1-a.png', 'listing1-b.png']) await copyFile(join(repo, 'dataset', 'images', image), join(f.dir, 'images', image));
  return f;
}

const importExport = (store: AgentsStore, dir: string, datasetId?: ObjectId) => importDataset({
  store, datasetDir: dir, sourceFile: 'export.csv', mapping, referenceField: 'external_id', listingMaxAgeDays, now,
  ...(datasetId ? { datasetId } : {}),
});

const rowOf = (store: AgentsStore, datasetId: ObjectId, reference: string) =>
  store.rows.findOne({ datasetId, sourceReference: reference });

describe('import holds for the synthetic brokerage export', () => {
  const database = useMemoryMongo({ replicaSet: true });
  let f: Awaited<ReturnType<typeof brokerageDir>>;
  beforeEach(async () => { f = await brokerageDir(); });
  afterEach(async () => { await f.cleanup(); });

  it('persists 100 rows, makes 95 eligible, holds SYN-098/099/100 and excludes SYN-096/097', async () => {
    const store = createAgentsStore(database().db);
    const dataset = await importExport(store, f.dir);

    expect(await store.rows.countDocuments({ datasetId: dataset._id })).toBe(100);
    expect(dataset.report).toEqual({
      persisted: 100, eligible: 95, excluded: 2, rejected: 0,
      held: [
        { row: 98, reference: 'SYN-098', reasons: ['missing_photo'] },
        { row: 99, reference: 'SYN-099', reasons: ['missing_terms'] },
        { row: 100, reference: 'SYN-100', reasons: ['unparseable_price'] },
      ],
    });
    expect(dataset.missingImages).toEqual([{ row: 98, path: 'missing-synthetic.png' }]);
    expect(await store.rows.countDocuments({ datasetId: dataset._id, ...currentListing(freshness) })).toBe(95);

    // Customer search, cards (getListing) and booking checks all exclude held, withdrawn and stale rows.
    for (const reference of ['SYN-096', 'SYN-097', 'SYN-098', 'SYN-099', 'SYN-100']) {
      const row = (await rowOf(store, dataset._id, reference))!;
      expect(await getListing(store, dataset._id, row._id.toHexString(), freshness), reference).toBeNull();
      expect((await currentListingIds(store, [{ listingId: row._id }], listingMaxAgeDays, clock)).size, reference).toBe(0);
    }
    const harbourStudios = await searchListings(store, dataset._id, { location: 'Synthetic Harbour', unitType: 'studio', limit: 20 }, freshness);
    expect(harbourStudios.map((l) => l.data.external_id)).not.toContain('SYN-100');
    const creek = await searchListings(store, dataset._id, { location: 'Synthetic Creek', minPrice: 8400, maxPrice: 8400 }, freshness);
    expect(creek).toEqual([]);

    const [first] = await searchListings(store, dataset._id, { location: 'Synthetic Marina', unitType: 'studio', maxPrice: 3550 }, freshness);
    expect(first).toMatchObject({ location: 'Synthetic Marina', unitType: 'studio', price: 3550, priceText: 'AED 3,550 / month', payment: 'Monthly: AED 3,550' });
    expect(first!.data.external_id).toBe('SYN-001');
    expect(first!.images).toEqual(['images/listing1-a.png']);
  });

  it('releases a hold when a re-import fixes the source row', async () => {
    const store = createAgentsStore(database().db);
    const dataset = await importExport(store, f.dir);
    const held = (await rowOf(store, dataset._id, 'SYN-099'))!;

    await copyFile(join(repo, 'dataset', 'images', 'listing1-a.png'), join(f.dir, 'images', 'missing-synthetic.png'));
    const refreshed = await importExport(store, f.dir, dataset._id);
    expect(refreshed.report).toMatchObject({ persisted: 100, eligible: 96, excluded: 2 });
    expect(refreshed.report!.held.map((h) => h.reference)).toEqual(['SYN-099', 'SYN-100']);
    expect((await rowOf(store, dataset._id, 'SYN-098'))!.holds).toBeUndefined();
    expect((await rowOf(store, dataset._id, 'SYN-099'))!._id).toEqual(held._id);
  });
});

describe('import holds in the console and workspace', () => {
  const database = useMemoryMongo({ replicaSet: true });
  let app: FastifyInstance;
  let f: Awaited<ReturnType<typeof brokerageDir>>;
  let store: AgentsStore;
  beforeEach(async () => {
    f = await brokerageDir();
    store = createAgentsStore(database().db);
    app = buildServer({
      logger: false, inventory: { items: [], apiKey: 'test' },
      dashboard: { database: database(), defaultTimezone: 'UTC', now, listingMaxAgeDays, datasetDir: f.dir },
      agents: {
        database: database(), store, datasetDir: f.dir, defaultTimezone: 'UTC', now, listingMaxAgeDays,
        engine: { handleMessage: async () => ({ text: '', listings: [] }), resetChat: async () => {} },
      },
    });
    await app.ready();
    await database().users.insertOne({ username: 'operator', password: hashPassword('fixture-pass'), isAdmin: true, channelIdentities: [], createdAt: clock });
  });
  afterEach(async () => { await app.close(); await f.cleanup(); });

  it('shows persisted, eligible, held with reason, excluded and rejected counts', async () => {
    const dataset = await importExport(store, f.dir);
    const page = await app.inject({ method: 'GET', url: `/agents/datasets/${dataset._id}`, headers: auth });
    expect(page.statusCode).toBe(200);
    for (const [label, count] of [['Persisted', 100], ['Eligible for customers', 95], ['Held for review', 3], ['Excluded (withdrawn, stale or archived)', 2], ['Rejected', 0]] as const) {
      expect(page.body).toContain(`<th scope="row">${label}</th><td>${count}</td>`);
    }
    expect(page.body).toContain('Row 98 (SYN-098): a listed photo file is missing');
    expect(page.body).toContain('Row 99 (SYN-099): lease terms are empty');
    expect(page.body).toContain('Row 100 (SYN-100): the price is not a number');

    const index = await app.inject({ method: 'GET', url: '/agents', headers: auth });
    expect(index.body).toContain('<th>Eligible</th><th>Held</th><th>Excluded</th><th>Rejected</th>');
    expect(index.body).toContain('<td>95</td><td>3</td><td>2</td><td>0</td>');
  });

  const editRow = async (datasetId: ObjectId, reference: string, changes: Record<string, string>) => {
    const dataset = (await store.datasets.findOne({ _id: datasetId }))!;
    const row = (await rowOf(store, datasetId, reference))!;
    const fields = Object.fromEntries(dataset.fields.map((name, i) => [`field${i}`, changes[name] ?? row.data[name] ?? '']));
    const response = await app.inject({
      method: 'POST', url: `/properties/${row._id}`, headers: { ...auth, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ ...fields, revision: datasetRevision(dataset) }).toString(),
    });
    expect(response.statusCode).toBe(303);
    return row._id;
  };
  const visible = async (datasetId: ObjectId, id: ObjectId) => getListing(store, datasetId, id.toHexString(), freshness);
  const holdsOf = async (id: ObjectId) => (await store.rows.findOne({ _id: id }))!.holds;

  it('lets an operator resolve a terms hold in the workspace', async () => {
    const dataset = await importExport(store, f.dir);
    const list = await app.inject({ method: 'GET', url: `/properties?dataset=${dataset._id}&q=Unit%20099`, headers: auth });
    expect(list.body).toContain('Hidden from customers: lease terms are empty');

    const id = await editRow(dataset._id, 'SYN-099', { lease_terms: 'Monthly: AED 8,450' });
    expect(await holdsOf(id)).toBeUndefined();
    expect(await visible(dataset._id, id)).toMatchObject({ payment: 'Monthly: AED 8,450' });
  });

  it('checks the photo file on every edit before releasing a missing-photo hold', async () => {
    const dataset = await importExport(store, f.dir);
    const id = await editRow(dataset._id, 'SYN-098', { title: 'Fixture Unit 098 edited' });
    expect(await holdsOf(id)).toEqual(['missing_photo']);

    await editRow(dataset._id, 'SYN-098', { photo_files: 'another-missing.png' });
    expect(await holdsOf(id)).toEqual(['missing_photo']);
    expect(await visible(dataset._id, id)).toBeNull();

    await editRow(dataset._id, 'SYN-098', { photo_files: 'listing1-b.png' });
    expect(await holdsOf(id)).toBeUndefined();
    expect(await visible(dataset._id, id)).toMatchObject({ images: ['images/listing1-b.png'] });

    // Pointing an eligible row at a missing file holds it too.
    const other = await editRow(dataset._id, 'SYN-002', { photo_files: 'listing1-a.png|gone.png' });
    expect(await holdsOf(other)).toEqual(['missing_photo']);
    expect(await visible(dataset._id, other)).toBeNull();
  });

  it('holds an eligible row when an edit empties its lease terms or rent', async () => {
    const dataset = await importExport(store, f.dir);
    const terms = await editRow(dataset._id, 'SYN-002', { lease_terms: '' });
    expect(await holdsOf(terms)).toEqual(['missing_terms']);
    expect(await visible(dataset._id, terms)).toBeNull();

    const rent = await editRow(dataset._id, 'SYN-003', { asking_rent: '' });
    expect(await holdsOf(rent)).toEqual(['unparseable_price']);
    expect(await visible(dataset._id, rent)).toBeNull();
    expect(await searchListings(store, dataset._id, { location: 'Synthetic Park', maxPrice: 3650, limit: 20 }, freshness)).toEqual([]);

    const restored = await editRow(dataset._id, 'SYN-003', { asking_rent: 'AED 3,650 / month' });
    expect(await holdsOf(restored)).toBeUndefined();
    expect(await visible(dataset._id, restored)).toMatchObject({ price: 3650 });
  });
});
