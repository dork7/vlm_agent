import { describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureDir, fixtureDataset, mapping, csv } from './helpers.ts';
import { availableListing, getListing, importDataset, parseDatasetText, searchListings } from '../../src/agents/dataset.ts';

describe('Dataset import and search', () => {
  const database = useMemoryMongo();
  it('imports CSV, normalizes unit types, reports missing images, and keeps exact price/payment', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      expect(dataset.rowCount).toBe(2);
      expect(dataset.missingImages).toEqual([{ row: 1, path: 'missing.jpg' }]);
      const found = await searchListings(store, dataset._id, { location: 'MARINA', unitType: '2BR', maxPrice: 6000 });
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ unitType: '2BHK', price: 5500, priceText: 'AED 5,500', payment: 'monthly|yearly' });
      expect(await searchListings(store, dataset._id, { unitType: 'studio', maxPrice: 3000 })).toEqual([]);
    } finally { await f.cleanup(); }
  });
  it('imports JSON fields and retains withdrawn rows for history', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      await f.write('homes.json', JSON.stringify([{ area: 'JVC', type: 'two bedroom', rent: 'AED 6000', photos: '', terms: 'yearly' }]));
      const dataset = await importDataset({ store, datasetDir: f.dir, sourceFile: 'homes.json', mapping });
      expect((await searchListings(store, dataset._id, { unitType: '2 bed' }))[0]?.location).toBe('JVC');
      await f.write('homes.json', JSON.stringify([{ area: 'Marina', type: '1BHK', rent: '7000', photos: '', terms: 'monthly' }]));
      await importDataset({ store, datasetDir: f.dir, sourceFile: 'homes.json', datasetId: dataset._id });
      expect(await store.rows.countDocuments({ datasetId: dataset._id, ...availableListing })).toBe(1);
      expect(await store.rows.countDocuments({ datasetId: dataset._id, sourceRetired: true })).toBe(1);
      expect(await searchListings(store, dataset._id, { location: 'JVC' })).toEqual([]);
      expect(await searchListings(store, new ObjectId(), {})).toEqual([]);
    } finally { await f.cleanup(); }
  });
  it('preserves a brokerage reference through reorder, price change, withdrawal and return', async () => {
    const f = await fixtureDir();
    try {
      const sourceFile = 'stable.csv';
      const store = createAgentsStore(database().db);
      const file = (rows: string[]) => f.write(sourceFile, ['ref,area,type,rent,photos,terms', ...rows].join('\n'));
      const marina = 'HOME-01,Marina,studio,5200,,monthly';
      const downtown = 'HOME-02,Downtown,2BHK,8300,,yearly';
      await file([marina, downtown]);
      const dataset = await importDataset({ store, datasetDir: f.dir, sourceFile, mapping });
      const refresh = (referenceField?: string) => importDataset({ store, datasetDir: f.dir, sourceFile, datasetId: dataset._id, ...(referenceField ? { referenceField } : {}) });
      const original = (await searchListings(store, dataset._id, { location: 'Marina' }))[0]!;
      await file([downtown, marina]);
      await refresh('ref');
      const repriced = marina.replace('5200', '5500');
      await file([downtown, repriced]);
      await refresh();
      expect(await getListing(store, dataset._id, original.id)).toMatchObject({ id: original.id, price: 5500 });
      await file([downtown, downtown]);
      await expect(refresh()).rejects.toThrow(/non-empty and unique/);
      expect(await getListing(store, dataset._id, original.id)).toMatchObject({ id: original.id, price: 5500 });
      await file([downtown]);
      await refresh();
      expect(await getListing(store, dataset._id, original.id)).toBeNull();
      expect(await store.rows.findOne({ _id: new ObjectId(original.id) })).toMatchObject({ sourceReference: 'HOME-01', sourceRetired: true });
      await file([repriced, downtown]);
      await refresh();
      expect(await getListing(store, dataset._id, original.id)).toMatchObject({ id: original.id, price: 5500 });
    } finally { await f.cleanup(); }
  });
  it('rejects malformed CSV and JSON with clear errors', () => {
    expect(() => parseDatasetText('a,b\n"unfinished,b', 'bad.csv')).toThrow(/unterminated/i);
    expect(() => parseDatasetText('a,b\n1', 'bad.csv')).toThrow(/row 2/i);
    expect(() => parseDatasetText('{', 'bad.json')).toThrow(/JSON/i);
    expect(() => parseDatasetText('[1]', 'bad.json')).toThrow(/list of objects/i);
  });
});
