import { describe, expect, it, vi } from 'vitest';
import { MongoNetworkError, MongoServerError, ObjectId } from 'mongodb';
import { useMemoryMongo } from '../fakes/memory-mongo.ts';
import { createAgentsStore, fixtureDir, fixtureDataset, mapping, csv, provideFixturePhoto } from './helpers.ts';
import { availableListing, getListing, importDataset, parseDatasetText, searchListings, writeWorkspaceInventory } from '../../src/agents/dataset.ts';

const transactionRejection = "Transaction numbers are only allowed on a replica set member or mongos";

function wrappedServerError(originalError: MongoServerError): MongoServerError {
  return new MongoServerError({
    message: "This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.",
    originalError,
  });
}

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('Dataset import and search', () => {
  const database = useMemoryMongo({ replicaSet: true });

  it("propagates a transaction rejection from the property write without replaying it", async () => {
    const store = createAgentsStore(database().db);
    const dataset = { _id: new ObjectId(), name: "Workspace", sourceFile: "workspace.csv", mapping,
      fields: Object.values(mapping), rowCount: 0, importedAt: new Date(), missingImages: [] };
    await store.datasets.insertOne(dataset);
    const failure = wrappedServerError(new MongoServerError({
      code: 20, codeName: "IllegalOperation", message: transactionRejection,
    }));
    const write = vi.fn(async () => { throw failure; });

    await expect(writeWorkspaceInventory(store, dataset, write)).rejects.toBe(failure);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('imports CSV, normalizes unit types, reports missing images, and keeps exact price/payment', async () => {
    const f = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const dataset = await fixtureDataset(store, f.dir);
      expect(dataset.rowCount).toBe(2);
      expect(dataset.missingImages).toEqual([{ row: 1, path: 'missing.jpg' }]);
      // The missing photo holds the Marina row (#68) until a re-import finds the file.
      expect(dataset.report?.held).toEqual([{ row: 1, reasons: ['missing_photo'] }]);
      expect(await searchListings(store, dataset._id, { location: 'MARINA' })).toEqual([]);
      await provideFixturePhoto(f.dir);
      const refreshed = await importDataset({ store, datasetDir: f.dir, sourceFile: 'homes.csv', datasetId: dataset._id });
      expect(refreshed.missingImages).toEqual([]);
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
  it('maps an existing brokerage reference to the current Listing instead of a retired import', async () => {
    const f = await fixtureDir();
    try {
      const sourceFile = 'legacy.csv';
      const store = createAgentsStore(database().db);
      const writePrice = (price: number) => f.write(sourceFile, `ref,area,type,rent,photos,terms\nHOME-01,Marina,studio,${price},,monthly`);
      await writePrice(5200);
      const dataset = await importDataset({ store, datasetDir: f.dir, sourceFile, mapping });
      const [earlier] = await searchListings(store, dataset._id, { location: 'Marina' });
      const refresh = () => importDataset({ store, datasetDir: f.dir, sourceFile, datasetId: dataset._id });
      await writePrice(5500);
      await refresh();
      const [current] = await searchListings(store, dataset._id, { location: 'Marina' });
      expect(current!.id).not.toBe(earlier!.id);

      await writePrice(5800);
      await importDataset({ store, datasetDir: f.dir, sourceFile, datasetId: dataset._id, referenceField: 'ref' });
      expect(await getListing(store, dataset._id, current!.id)).toMatchObject({ id: current!.id, price: 5800 });
      expect(await getListing(store, dataset._id, earlier!.id)).toBeNull();
      expect(await store.rows.findOne({ _id: new ObjectId(earlier!.id) })).toMatchObject({ sourceRetired: true, price: 5200 });

      await f.write(sourceFile, 'ref,area,type,rent,photos,terms\nHOME-02,Downtown,studio,5100,,monthly');
      await refresh();
      expect(await getListing(store, dataset._id, current!.id)).toBeNull();
      await writePrice(6100);
      await refresh();
      expect(await getListing(store, dataset._id, current!.id)).toMatchObject({ id: current!.id, price: 6100 });
      expect(await getListing(store, dataset._id, earlier!.id)).toBeNull();
    } finally { await f.cleanup(); }
  });
  it('keeps old stock visible through a partial database failure and can retry the same source', async () => {
    const fixture = await fixtureDir();
    const store = createAgentsStore(database().db);
    const readStore = createAgentsStore(database().db);
    await provideFixturePhoto(fixture.dir);
    const committed = await fixtureDataset(store, fixture.dir);
    const before = await searchListings(readStore, committed._id, {});
    const staged = barrier();
    const resume = barrier();
    const operations = store.rows.bulkWrite.bind(store.rows);
    const failure = vi.spyOn(store.rows, "bulkWrite").mockImplementationOnce(async (writes, options) => {
      await operations(writes.slice(0, 1), options);
      staged.resolve();
      await resume.promise;
      const row = await store.rows.findOne({ datasetId: committed._id }, { session: options?.session });
      await store.rows.insertOne(row!, { session: options?.session }); // A real duplicate key aborts the transaction after its first write.
      throw new Error("Expected the database to reject the duplicate");
    });
    try {
      await fixture.write("replacement.csv", "area,type,rent,photos,terms\nNew Stock,1BHK,6200,,monthly");
      const refresh = () => importDataset({ store, datasetDir: fixture.dir, sourceFile: "replacement.csv", datasetId: committed._id });
      const pending = refresh();
      const failed = expect(pending).rejects.toMatchObject({ code: 11000 });
      await staged.promise;
      try {
        expect(await searchListings(readStore, committed._id, {})).toEqual(before);
        expect(await readStore.datasets.findOne({ _id: committed._id })).toEqual(committed);
      } finally {
        resume.resolve();
      }
      await failed;
      expect(await searchListings(readStore, committed._id, {})).toEqual(before);
      expect(await readStore.rows.countDocuments({ datasetId: committed._id })).toBe(before.length);
      expect(await readStore.datasets.findOne({ _id: committed._id })).toEqual(committed);
      const retried = await refresh();
      expect(retried.publicationId).not.toEqual(committed.publicationId);
      expect(await searchListings(readStore, committed._id, {})).toMatchObject([{ location: "New Stock", price: 6200 }]);
    } finally {
      resume.resolve();
      failure.mockRestore();
      await fixture.cleanup();
    }
  });

  it('publishes exactly one overlapping refresh from the same starting version', async () => {
    const fixture = await fixtureDir();
    const firstStore = createAgentsStore(database().db);
    const secondStore = createAgentsStore(database().db);
    const readStore = createAgentsStore(database().db);
    const original = await fixtureDataset(firstStore, fixture.dir);
    const before = await searchListings(readStore, original._id, {});
    const written = barrier();
    const resume = barrier();
    const secondStarted = barrier();
    const operations = firstStore.rows.bulkWrite.bind(firstStore.rows);
    const pause = vi.spyOn(firstStore.rows, "bulkWrite").mockImplementationOnce(async (writes, options) => {
      const result = await operations(writes, options);
      written.resolve();
      await resume.promise;
      return result;
    });
    const find = secondStore.datasets.findOne.bind(secondStore.datasets);
    const observe = vi.spyOn(secondStore.datasets, "findOne").mockImplementationOnce(async (...args) => {
      const result = await find(...args);
      secondStarted.resolve();
      return result;
    });
    try {
      for (const [name, stock] of [["first.csv", "First Stock"], ["second.csv", "Second Stock"]] as const) {
        await fixture.write(name, `area,type,rent,photos,terms\n${stock},1BHK,6200,,monthly`);
      }
      const refresh = (store: typeof firstStore, sourceFile: string) =>
        importDataset({ store, datasetDir: fixture.dir, sourceFile, datasetId: original._id, now: () => original.importedAt });
      const first = refresh(firstStore, "first.csv");
      await written.promise;
      const second = refresh(secondStore, "second.csv");
      const conflict = expect(second).rejects.toMatchObject({ status: 409 });
      await secondStarted.promise;
      try {
        expect(await searchListings(readStore, original._id, {})).toEqual(before);
      } finally {
        resume.resolve();
      }
      const published = await first;
      await conflict;
      expect(published.importedAt).toEqual(original.importedAt);
      expect(await readStore.datasets.findOne({ _id: original._id })).toEqual(published);
      expect(await searchListings(readStore, original._id, {})).toMatchObject([{ location: "First Stock" }]);
      expect(await readStore.rows.countDocuments({ datasetId: original._id, location: "Second Stock" })).toBe(0);
    } finally {
      resume.resolve();
      pause.mockRestore();
      observe.mockRestore();
      await fixture.cleanup();
    }
  });

  it('reconciles a workspace row created during an in-flight remap', async () => {
    const fixture = await fixtureDir();
    const importer = createAgentsStore(database().db);
    const workspace = createAgentsStore(database().db);
    const sourceFile = "both-columns.csv";
    const ready = barrier();
    const resume = barrier();
    try {
      await fixture.write(sourceFile, "area,district,type,rent,photos,terms\nOld source,New source,Studio,5300,,monthly");
      const existing = await importDataset({ store: importer, datasetDir: fixture.dir, sourceFile, mapping });
      const operations = importer.rows.bulkWrite.bind(importer.rows);
      const pause = vi.spyOn(importer.rows, "bulkWrite").mockImplementationOnce(async (writes, options) => {
        ready.resolve();
        await resume.promise;
        return operations(writes, options);
      });
      try {
        const refresh = importDataset({ store: importer, datasetDir: fixture.dir, sourceFile, datasetId: existing._id,
          mapping: { ...mapping, location: "district" } });
        await ready.promise;
        let added;
        try {
          added = await writeWorkspaceInventory(workspace, existing, (session) => workspace.rows.insertOne({
            datasetId: existing._id, workspaceManaged: true, index: 0, location: "Old workspace", unitType: "Studio", price: 4800, images: [],
            // Terms are filled in so the re-import does not hold this row (#68).
            data: { area: "Old workspace", district: "New workspace", type: "Studio", rent: "4800", photos: "", terms: "monthly" },
          }, { session }));
        } finally {
          resume.resolve();
        }
        await refresh;
        expect(await searchListings(workspace, existing._id, { location: "Old workspace" })).toEqual([]);
        expect(await searchListings(workspace, existing._id, { location: "New workspace" })).toMatchObject([{ id: String(added?.insertedId) }]);
      } finally {
        pause.mockRestore();
      }
    } finally {
      resume.resolve();
      await fixture.cleanup();
    }
  });

  it('pins a search to one published mapping when refresh commits mid-read', async () => {
    const fixture = await fixtureDir();
    const writer = createAgentsStore(database().db);
    const reader = createAgentsStore(database().db);
    const original = await fixtureDataset(writer, fixture.dir);
    const observed = barrier();
    const resume = barrier();
    const find = reader.datasets.findOne.bind(reader.datasets);
    const pause = vi.spyOn(reader.datasets, "findOne").mockImplementationOnce(async (...args) => {
      const result = await find(...args);
      observed.resolve();
      await resume.promise;
      return result;
    });
    try {
      const old = await searchListings(writer, original._id, {});
      const read = searchListings(reader, original._id, {});
      await observed.promise;
      try {
        await fixture.write("new-mapping.csv", "location,unit,rent,photos,terms\nFuture Stock,1BHK,7200,,monthly");
        await importDataset({ store: writer, datasetDir: fixture.dir, sourceFile: "new-mapping.csv", datasetId: original._id,
          mapping: { ...mapping, location: "location", unit_type: "unit" } });
      } finally {
        resume.resolve();
      }
      expect(await read).toEqual(old);
      expect(await searchListings(reader, original._id, {})).toMatchObject([{ location: "Future Stock", price: 7200 }]);
    } finally {
      resume.resolve();
      pause.mockRestore();
      await fixture.cleanup();
    }
  });

  it('rejects malformed CSV and JSON with clear errors', () => {
    expect(() => parseDatasetText('a,b\n"unfinished,b', 'bad.csv')).toThrow(/unterminated/i);
    expect(() => parseDatasetText('a,b\n1', 'bad.csv')).toThrow(/row 2/i);
    expect(() => parseDatasetText('{', 'bad.json')).toThrow(/JSON/i);
    expect(() => parseDatasetText('[1]', 'bad.json')).toThrow(/list of objects/i);
  });
});

describe("Dataset publication on a standalone server", () => {
  const database = useMemoryMongo();

  it.each([
    ["an unrelated illegal operation", new MongoServerError({ code: 20, codeName: "IllegalOperation", message: "Another illegal operation" })],
    ["a wrapped unrelated illegal operation", wrappedServerError(new MongoServerError({
      code: 20, codeName: "IllegalOperation", message: "Another illegal operation",
    }))],
    ["a wrapped transaction rejection with another code name", wrappedServerError(new MongoServerError({
      code: 20, codeName: "OtherOperation", message: transactionRejection,
    }))],
    ["a wrapped transaction rejection without a code name", wrappedServerError(new MongoServerError({
      code: 20, message: transactionRejection,
    }))],
    ["a validation error", new MongoServerError({ code: 121, message: "Document failed validation" })],
    ["a duplicate key", new MongoServerError({ code: 11000, message: "Duplicate key" })],
    ["a network error", new MongoNetworkError("Connection lost")],
  ] as const)("propagates %s without attempting an untransactional property write", async (_label, failure) => {
    const store = createAgentsStore(database().db);
    const dataset = { _id: new ObjectId(), name: "Legacy", sourceFile: "legacy.csv", mapping,
      fields: Object.values(mapping), rowCount: 0, importedAt: new Date(), missingImages: [] };
    const update = vi.spyOn(store.datasets, "updateOne").mockRejectedValueOnce(failure);
    const write = vi.fn(async () => true);
    try {
      await expect(writeWorkspaceInventory(store, dataset, write)).rejects.toBe(failure);
      expect(write).not.toHaveBeenCalled();
    } finally {
      update.mockRestore();
    }
  });

  it("keeps legacy stock readable and refuses an unsafe import", async () => {
    const fixture = await fixtureDir();
    try {
      const store = createAgentsStore(database().db);
      const datasetId = new ObjectId();
      await store.datasets.insertOne({ _id: datasetId, name: "Legacy", sourceFile: "legacy.csv", mapping,
        fields: Object.values(mapping), rowCount: 1, importedAt: new Date(), missingImages: [] });
      const row = { datasetId, index: 1, data: { area: "Legacy Stock", type: "Studio", rent: "5300", photos: "", terms: "" },
        location: "Legacy Stock", unitType: "Studio", price: 5300, images: [] };
      await store.rows.insertOne(row);
      const old = await searchListings(store, datasetId, {});
      expect(old).toMatchObject([{ location: "Legacy Stock" }]);
      await fixture.write("replacement.csv", "area,type,rent,photos,terms\nNew Stock,1BHK,6200,,monthly");
      const input = { store, datasetDir: fixture.dir, sourceFile: "replacement.csv" };
      const publicationError = { status: 503, message: expect.stringContaining("needs a MongoDB replica set or Atlas") };
      await expect(importDataset({ ...input, datasetId })).rejects.toMatchObject(publicationError);
      await expect(importDataset(input)).rejects.toMatchObject(publicationError);
      expect(await store.datasets.countDocuments()).toBe(1);
      expect(await store.rows.countDocuments()).toBe(1);
      expect(await searchListings(store, datasetId, {})).toEqual(old);
    } finally {
      await fixture.cleanup();
    }
  });
});
