import { constants } from "node:fs";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import { MongoServerError, ObjectId, type AnyBulkWriteOperation, type ClientSession, type WithId } from "mongodb";
import { createHash } from "node:crypto";
import { parseCsv } from "./csv.ts";
import { normalizeUnitType } from "./unit-type.ts";
import {
  FIELD_ROLES,
  type AgentsStore,
  type DatasetDoc,
  type DatasetRowDoc,
  type FieldMapping,
  type FieldRole,
  type HeldRow,
  type HoldReason,
  type ImportReport,
  type Listing,
  type MissingImage,
} from "./types.ts";

/** Visibility stored by the workspace and source reconciliation. */
export const availableListing = { archived: { $ne: true }, sourceRetired: { $ne: true } } as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const sourceTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const withdrawnStatus = /^\s*withdrawn\s*$/i;
const staleStatus = /^\s*stale\s*$/i;
export const listingFollowUp = "I couldn't verify a current match. A Property Agent can check availability for you.";

export function listingFreshness(maxAgeDays: number | undefined, at: Date) {
  // Bound the cutoff to the earliest instant representable by a JavaScript Date.
  return maxAgeDays === undefined ? undefined : { at, cutoff: new Date(Math.max(-8.64e15, at.getTime() - maxAgeDays * DAY_MS)) };
}

type ListingFreshness = ReturnType<typeof listingFreshness>;

/** Rows without an import hold. A held row stays in the workspace but never reaches customers. */
const unheldListing = { holds: { $exists: false } } as const;

/** Withdrawal takes precedence over age. With the pilot limit enabled, active rows become stale when outside the window. Held rows are never current. */
export function currentListing(freshness?: ListingFreshness) {
  return { ...currentSourceListing(freshness), ...unheldListing };
}

/** Source availability alone: not archived, retired, withdrawn or (with a window) stale. Ignores import holds. */
function currentSourceListing(freshness?: ListingFreshness) {
  if (!freshness) return { ...availableListing, "data.status": { $nin: [withdrawnStatus, staleStatus] } };
  return {
    ...availableListing,
    "data.status": /^\s*active\s*$/i,
    "data.updated_at": sourceTimestamp,
    $expr: {
      $let: {
        vars: { updated: { $convert: { input: "$data.updated_at", to: "date", onError: null, onNull: null } } },
        in: { $and: [{ $gte: ["$$updated", freshness.cutoff] }, { $lte: ["$$updated", freshness.at] }] },
      },
    },
  };
}

export class DatasetError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** Header names that usually hold each role, used to guess a mapping. */
const GUESSES: Record<FieldRole, RegExp[]> = {
  location: [/^location$/i, /area|community|neighbou?rhood|address|city/i],
  unit_type: [/^unit[_ ]?type$/i, /unit|bedroom|beds?$|type/i],
  price: [/^price$/i, /rent|price|cost|amount/i],
  images: [/^images?$/i, /image|photo|picture/i],
  payment: [/^payment/i, /payment|terms|cheque|installment/i],
};

export function guessMapping(fields: string[]): Partial<FieldMapping> {
  const mapping: Partial<FieldMapping> = {};
  const taken = new Set<string>();
  for (const role of FIELD_ROLES) {
    for (const pattern of GUESSES[role]) {
      const hit = fields.find((f) => pattern.test(f) && !taken.has(f));
      if (hit) { mapping[role] = hit; taken.add(hit); break; }
    }
  }
  return mapping;
}

/** The mapping if it names a field of the Dataset for every role; otherwise the roles that are missing or unknown. */
export function validateMapping(fields: string[], mapping: Partial<FieldMapping>): { ok: true; mapping: FieldMapping } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  for (const role of FIELD_ROLES) {
    const field = mapping[role];
    if (!field) problems.push(`Choose the field that holds ${role.replace("_", " ")}.`);
    else if (!fields.includes(field)) problems.push(`The field "${field}" for ${role.replace("_", " ")} is not in the Dataset.`);
  }
  return problems.length ? { ok: false, problems } : { ok: true, mapping: mapping as FieldMapping };
}

/** Reads CSV or JSON text into records of strings; throws a DatasetError that says what is wrong with it. */
export function parseDatasetText(text: string, filename: string): { fields: string[]; records: Record<string, string>[] } {
  const ext = extname(filename).toLowerCase();
  if (ext === ".json") {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (error) { throw new DatasetError(`The JSON file could not be read: ${(error as Error).message}`); }
    const list = Array.isArray(parsed) ? parsed : (parsed && typeof parsed === "object" ? Object.values(parsed).find(Array.isArray) : undefined);
    if (!Array.isArray(list) || list.some((x) => !x || typeof x !== "object" || Array.isArray(x))) {
      throw new DatasetError("The JSON file must be a list of objects, one per Listing.");
    }
    const fields: string[] = [];
    const records = list.map((item) => {
      const record: Record<string, string> = {};
      for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
        if (!fields.includes(key)) fields.push(key);
        record[key] = Array.isArray(value) ? value.map(String).join("|") : value === null || value === undefined ? "" : String(value);
      }
      return record;
    });
    if (records.length === 0) throw new DatasetError("The file has no rows.");
    return { fields, records };
  }
  if (ext !== ".csv") throw new DatasetError("Datasets must be .csv or .json files.");
  let rows: string[][];
  try { rows = parseCsv(text); } catch (error) { throw new DatasetError((error as Error).message); }
  if (rows.length < 2) throw new DatasetError("The CSV needs a header row and at least one row.");
  const fields = rows[0]!.map((f) => f.trim());
  if (fields.some((f) => f === "") || new Set(fields).size !== fields.length) throw new DatasetError("The CSV header has an empty or repeated field name.");
  const records = rows.slice(1).map((cells, i) => {
    if (cells.length !== fields.length) throw new DatasetError(`CSV row ${i + 2} has ${cells.length} cells but the header has ${fields.length}.`);
    return Object.fromEntries(fields.map((f, j) => [f, cells[j]!.trim()]));
  });
  return { fields, records };
}

/** Parses a price like "AED 5,500", "5500/month" or "$1.2k"; null when there is no number. */
export function parsePrice(text: string): number | null {
  const match = /(\d[\d,]*(?:\.\d+)?)\s*(k)?/i.exec(text);
  if (!match) return null;
  const value = Number(match[1]!.replace(/,/g, ""));
  return Number.isFinite(value) ? (match[2] ? value * 1000 : value) : null;
}

export function splitImages(text: string): string[] {
  return text.split(/[|;]|,(?=\s*\S+\.(?:jpe?g|png|webp|gif)\b)/i).map((s) => s.trim()).filter(Boolean);
}

/** Whether `relative` is inside `root` once resolved (blocks "../" tricks). */
export function insideFolder(root: string, relative: string): string | null {
  const absolute = resolve(root, relative);
  return absolute === resolve(root) || absolute.startsWith(resolve(root) + sep) ? absolute : null;
}

/** Resolve a readable Dataset file while keeping links inside the Dataset directory. */
export async function existingDatasetFile(root: string, relative: string): Promise<string | null> {
  const path = insideFolder(root, relative);
  if (!path) return null;
  try {
    const [directory, file] = await Promise.all([realpath(root), realpath(path)]);
    return insideFolder(directory, file) && (await stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}

export type ImportInput = {
  store: AgentsStore;
  datasetDir: string;
  /** A file already inside the dataset folder. */
  sourceFile: string;
  name?: string;
  mapping?: Partial<FieldMapping>;
  /** Empty clears the selected reference column. Omission retains the last mapping. */
  referenceField?: string;
  /** Re-import into this existing Dataset, replacing its rows. */
  datasetId?: ObjectId;
  /** The pilot freshness window, used to count eligible rows in the import report. */
  listingMaxAgeDays?: number | undefined;
  now?: () => Date;
};

/** Why a row of the source file must wait for operator review before customers can see it. */
export function rowHolds(data: Record<string, string>, mapping: FieldMapping, missingPhoto: boolean): HoldReason[] {
  const holds: HoldReason[] = [];
  if (missingPhoto) holds.push("missing_photo");
  if (!(data[mapping.payment] ?? "").trim()) holds.push("missing_terms");
  if (parsePrice(data[mapping.price] ?? "") === null) holds.push("unparseable_price");
  return holds;
}

export const HOLD_LABELS: Record<HoldReason, string> = {
  missing_photo: "a listed photo file is missing",
  missing_terms: "lease terms are empty",
  unparseable_price: "the price is not a number",
};

export function sourceRowKey(data: Record<string, string>): string {
  return createHash("sha256").update(JSON.stringify(Object.entries(data).sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
}

/** Derive indexed customer-search values from the same raw data and mapping used to display a Listing. */
export function mappedListingData(data: Record<string, string>, mapping: FieldMapping) {
  return {
    location: data[mapping.location]?.trim() ?? "",
    unitType: normalizeUnitType(data[mapping.unit_type] ?? ""),
    price: parsePrice(data[mapping.price] ?? ""),
    images: splitImages(data[mapping.images] ?? ""),
  };
}

function inventoryTransaction<T>(store: AgentsStore, work: (session: ClientSession) => Promise<T>): Promise<T> {
  return store.db.client.withSession((session) => session.withTransaction(work, {
    readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary",
  }));
}

export function datasetRevision(dataset: DatasetDoc): string {
  return dataset.publicationId?.toHexString() ?? dataset.importedAt.toISOString();
}

function isStandaloneTransactionRejection(error: unknown): boolean {
  if (!(error instanceof MongoServerError)) return false;
  // The driver wraps code 20 on write commands and preserves the server error in originalError.
  const original: unknown = error.originalError;
  const serverError = error.code === undefined && original instanceof MongoServerError ? original : error;
  return serverError.code === 20 &&
    serverError.codeName === "IllegalOperation" &&
    serverError.message === "Transaction numbers are only allowed on a replica set member or mongos";
}

/** Guard a single Listing mutation against concurrent publication on transaction-capable servers. */
export async function writeWorkspaceInventory<T>(
  store: AgentsStore,
  dataset: WithId<DatasetDoc>,
  write: (session?: ClientSession) => Promise<T>,
): Promise<T | null> {
  const marker = new ObjectId();
  // Once the marker succeeds on any attempt, the transaction has been accepted and the write may have run.
  let markerAccepted = false;
  try {
    return await inventoryTransaction(store, async (session) => {
      const result = await store.datasets.updateOne(
        { _id: dataset._id, publicationId: dataset.publicationId ?? { $exists: false } },
        { $set: { workspaceWriteId: marker } },
        { session },
      );
      markerAccepted = true;
      return result.matchedCount ? write(session) : null;
    });
  } catch (error) {
    if (!markerAccepted && isStandaloneTransactionRejection(error)) return write();
    throw error;
  }
}

export async function importDataset(input: ImportInput): Promise<WithId<DatasetDoc>> {
  const { store, datasetDir, sourceFile, now = () => new Date() } = input;
  const existing = input.datasetId ? await store.datasets.findOne({ _id: input.datasetId }) : null;
  if (input.datasetId && !existing) throw new DatasetError("That Dataset does not exist.");
  if (!insideFolder(datasetDir, sourceFile)) throw new DatasetError("That file is outside the dataset folder.");
  const path = await existingDatasetFile(datasetDir, sourceFile);
  if (!path) throw new DatasetError(`Could not read ${sourceFile} in the dataset folder.`);
  let text: string;
  try { text = await readFile(path, "utf8"); } catch { throw new DatasetError(`Could not read ${sourceFile} in the dataset folder.`); }
  const { fields, records } = parseDatasetText(text, sourceFile);

  const requested = input.mapping ?? existing?.mapping ?? guessMapping(fields);
  const checked = validateMapping(fields, requested);
  if ((input.mapping || existing?.mapping) && !checked.ok) throw new DatasetError(checked.problems.join(" "));

  const referenceField = input.referenceField ?? existing?.referenceField ?? "";
  const references = new Set<string>();
  if (referenceField) {
    if (!fields.includes(referenceField)) throw new DatasetError("Choose a reference field that exists in the file.");
    for (const [index, row] of records.entries()) {
      const reference = row[referenceField]?.trim() ?? "";
      if (!reference || references.has(reference)) {
        throw new DatasetError(`Listing references must be non-empty and unique. Check row ${index + 1}.`);
      }
      references.add(reference);
    }
  }

  const _id = existing?._id ?? new ObjectId();
  const publicationId = new ObjectId();
  const importedAt = now();
  try {
    return await inventoryTransaction(store, async (session) => {
      const filter = { _id, publicationId: existing?.publicationId ?? { $exists: false } };
      if (existing && !await store.datasets.findOne(filter, { projection: { _id: 1 }, session })) {
        throw new DatasetError("The Dataset changed during this import. Review the current Dataset and try again.", 409);
      }
      const retained = existing ? await store.rows.find({ datasetId: _id }, { session }).sort({ _id: 1 }).toArray() : [];
      const reconciled = checked.ok
        ? reconcileRows(_id, records, retained, checked.mapping, referenceField, existing?.referenceField)
        : [];
      const { missingImages, rowsMissingPhotos } = await findMissingImages(datasetDir, reconciled);
      const held: HeldRow[] = [];
      for (const row of reconciled) {
        delete row.holds;
        if (!checked.ok) continue;
        const holds = rowHolds(row.data, checked.mapping, rowsMissingPhotos.has(String(row._id)));
        if (!holds.length) continue;
        row.holds = holds;
        // The report covers rows of this file; workspace-created rows (index 0) are held but not counted.
        if (!row.sourceRetired && row.index >= 1) held.push({ row: row.index, ...(row.sourceReference ? { reference: row.sourceReference } : {}), reasons: holds });
      }
      const doc: DatasetDoc = {
        name: input.name?.trim() || existing?.name || basename(sourceFile, extname(sourceFile)),
        sourceFile, fields, mapping: checked.ok ? checked.mapping : null,
        ...(referenceField ? { referenceField } : {}),
        rowCount: checked.ok ? records.length : 0, missingImages, importedAt, publicationId,
      };
      if (reconciled.length) {
        const operations: AnyBulkWriteOperation<DatasetRowDoc>[] = reconciled.map(({ _id: rowId, ...replacement }) => ({
          replaceOne: { filter: { _id: rowId, datasetId: _id }, replacement, upsert: true },
        }));
        await store.rows.bulkWrite(operations, { session });
      }
      if (checked.ok) doc.report = await importReport(store, _id, records.length, held, listingFreshness(input.listingMaxAgeDays, importedAt), session);
      if (existing) {
        const result = await store.datasets.replaceOne(filter, doc, { session });
        if (!result.matchedCount) throw new DatasetError("The Dataset changed during this import. Review the current Dataset and try again.", 409);
      } else {
        await store.datasets.insertOne({ _id, ...doc }, { session });
      }
      return { ...doc, _id };
    });
  } catch (error) {
    if (isStandaloneTransactionRejection(error)) {
      const message = "Dataset publication needs a MongoDB replica set or Atlas.";
      throw new DatasetError(existing ? `${message} The current Dataset is still available.` : message, 503);
    }
    throw error;
  }
}

/** Whether a photo path from a Listing's images field resolves to a file under the Dataset's images/ folder. */
export async function listedPhotoExists(datasetDir: string, image: string): Promise<boolean> {
  return !!(await existingDatasetFile(datasetDir, image.startsWith("images/") ? image : join("images", image)));
}

/** Count the rows of the source file by outcome, inside the import transaction so the counts match what was committed. */
async function importReport(
  store: AgentsStore, datasetId: ObjectId, persisted: number, held: HeldRow[], freshness: ListingFreshness, session: ClientSession,
): Promise<ImportReport> {
  // Rows of this file: workspace-created rows use index 0 and withdrawn source rows are retired.
  const fileRows = { datasetId, index: { $gte: 1 }, sourceRetired: { $ne: true } };
  const eligible = await store.rows.countDocuments({ ...fileRows, ...currentListing(freshness) }, { session });
  return { persisted, eligible, held, excluded: persisted - eligible - held.length, rejected: 0 };
}

/** Missing images of rows still in the file, for the report, and the IDs of every row that lists a missing image, for holds. */
async function findMissingImages(datasetDir: string, rows: WithId<DatasetRowDoc>[]) {
  const checks = new Map<string, boolean>();
  const missingImages: MissingImage[] = [];
  const rowsMissingPhotos = new Set<string>();
  for (const row of rows) {
    for (const image of row.images) {
      let exists = checks.get(image);
      if (exists === undefined) {
        exists = await listedPhotoExists(datasetDir, image);
        checks.set(image, exists);
      }
      if (exists) continue;
      rowsMissingPhotos.add(String(row._id));
      if (!row.archived && !row.sourceRetired) missingImages.push({ row: row.index, path: image });
    }
  }
  return { missingImages, rowsMissingPhotos };
}

function isWorkspaceCreated(row: DatasetRowDoc): boolean {
  return row.workspaceManaged === true && !row.sourceKey && !row.sourceReference && !row.sourceRetired;
}

function reconcileRows(
  datasetId: ObjectId,
  records: Record<string, string>[],
  retained: WithId<DatasetRowDoc>[],
  mapping: FieldMapping,
  referenceField: string,
  previousReferenceField?: string,
): WithId<DatasetRowDoc>[] {
  const byReference = new Map<string, WithId<DatasetRowDoc>[]>();
  const byFingerprint = new Map<string, WithId<DatasetRowDoc>[]>();
  function index(map: typeof byReference, key: string, row: WithId<DatasetRowDoc>) {
    const occurrences = map.get(key);
    if (occurrences) occurrences.push(row);
    else map.set(key, [row]);
  }

  for (const row of retained) {
    if (isWorkspaceCreated(row)) continue;
    index(byFingerprint, row.sourceKey ?? sourceRowKey(row.data), row);
    const reference = referenceField && (previousReferenceField === referenceField && row.sourceReference
      ? row.sourceReference : row.data[referenceField]?.trim());
    if (reference) index(byReference, reference, row);
  }
  const matched = new Set<string>();
  function choose(rows: WithId<DatasetRowDoc>[] | undefined) {
    return rows?.find((row) => !matched.has(String(row._id)));
  }
  function chooseReference(reference: string, fingerprint: string) {
    const candidates = byReference.get(reference)?.filter((row) => !matched.has(String(row._id))) ?? [];
    // Older fingerprint-only imports can leave several IDs for the same reference.
    const mapped = previousReferenceField === referenceField ? candidates.filter((row) => row.sourceReference === reference) : [];
    const eligible = mapped.length ? mapped : candidates;
    const current = eligible.filter((row) => !row.sourceRetired && !row.archived);
    const retainedSource = eligible.filter((row) => !row.sourceRetired);
    const preferred = current.length ? current : retainedSource.length ? retainedSource : eligible;
    return preferred.find((row) => (row.sourceKey ?? sourceRowKey(row.data)) === fingerprint) ?? preferred[0];
  }
  const rows: WithId<DatasetRowDoc>[] = records.map((source, index) => {
    const sourceKey = sourceRowKey(source);
    const sourceReference = referenceField ? source[referenceField]!.trim() : "";
    const old = (sourceReference ? chooseReference(sourceReference, sourceKey) : undefined) ?? choose(byFingerprint.get(sourceKey));
    if (old) matched.add(String(old._id));
    const data = old?.workspaceManaged ? { ...old.data } : source;
    if (old?.workspaceManaged) {
      // A workspace edit preserves listing details, while the new export supplies availability evidence.
      for (const field of ["status", "updated_at"]) {
        if (source[field] === undefined) delete data[field];
        else data[field] = source[field];
      }
    }
    return {
      _id: old?._id ?? new ObjectId(), datasetId, index: index + 1, data,
      ...mappedListingData(data, mapping), sourceKey,
      ...(sourceReference ? { sourceReference } : {}),
      ...(old?.workspaceManaged ? { workspaceManaged: true, ...(old.archived ? { archived: true } : {}) } : {}),
    };
  });
  // Retain withdrawn source rows at their original URL for historical appointments.
  for (const row of retained) {
    if (matched.has(String(row._id))) continue;
    rows.push({ ...row, ...mappedListingData(row.data, mapping),
      ...(isWorkspaceCreated(row) ? {} : { sourceRetired: true }),
    });
  }
  return rows;
}

/** Saves uploaded text into the dataset folder (only .csv/.json, no paths) and returns the stored file name. */
export async function saveUpload(datasetDir: string, filename: string, content: string): Promise<string> {
  const name = basename(filename).replace(/[^\w.\- ]/g, "_");
  if (![".csv", ".json"].includes(extname(name).toLowerCase())) throw new DatasetError("Datasets must be .csv or .json files.");
  await mkdir(datasetDir, { recursive: true });
  try {
    await writeFile(join(datasetDir, name), content, {
      encoding: "utf8",
      flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw new DatasetError("Choose a file name without a symbolic link.");
    throw error;
  }
  return name;
}

/** Keep queries that combine Dataset metadata and listings on the same committed inventory. */
export async function readInventorySnapshot<T>(store: AgentsStore, read: (session?: ClientSession) => Promise<T>): Promise<T> {
  try {
    return await store.db.client.withSession({ snapshot: true }, (session) => read(session));
  } catch (error) {
    // A standalone server can serve an existing Dataset, but cannot publish a new version.
    if (error instanceof MongoServerError && error.code === 123) return read();
    throw error;
  }
}

export type SearchFilters = {
  location?: string | undefined;
  unitType?: string | undefined;
  minPrice?: number | undefined;
  maxPrice?: number | undefined;
  limit?: number | undefined;
  sort?: "price_asc" | "price_desc" | undefined;
};

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Rows of one Dataset matching the filters. Location matches when every word of it appears in the row's location. */
export async function searchListings(store: AgentsStore, datasetId: ObjectId, filters: SearchFilters, freshness?: ListingFreshness): Promise<Listing[]> {
  const query: Record<string, unknown> = { datasetId, ...currentListing(freshness) };
  const and: Record<string, unknown>[] = [];
  for (const word of (filters.location ?? "").split(/[\s,]+/).filter((w) => w.length > 0)) {
    and.push({ location: { $regex: escapeRegExp(word), $options: "i" } });
  }
  if (filters.unitType) query.unitType = { $regex: `^${escapeRegExp(normalizeUnitType(filters.unitType))}$`, $options: "i" };
  if (filters.minPrice !== undefined || filters.maxPrice !== undefined) {
    query.price = { ...(filters.minPrice !== undefined ? { $gte: filters.minPrice } : {}), ...(filters.maxPrice !== undefined ? { $lte: filters.maxPrice } : {}) };
  }
  if (and.length) query.$and = and;
  const limit = Math.max(1, Math.min(filters.limit ?? 5, 20));
  return readInventorySnapshot(store, async (session) => {
    const dataset = await store.datasets.findOne({ _id: datasetId }, { session });
    if (!dataset?.mapping) return [];
    const rows = await store.rows.find(query, { session }).sort({ price: filters.sort === "price_desc" ? -1 : 1, index: 1 }).limit(limit).toArray();
    return rows.map((row) => toListing(row, dataset.mapping));
  });
}

export function toListing(row: DatasetRowDoc & { _id: ObjectId }, mapping: FieldMapping | null): Listing {
  const projected = mapping ? mappedListingData(row.data, mapping) : row;
  return {
    id: row._id.toHexString(),
    location: projected.location,
    unitType: projected.unitType,
    price: projected.price,
    priceText: mapping ? (row.data[mapping.price] ?? "") : "",
    payment: mapping ? (row.data[mapping.payment] ?? "") : "",
    images: projected.images.map((i) => (i.startsWith("images/") ? i : `images/${i}`)),
    data: row.data,
  };
}

export async function getListing(store: AgentsStore, datasetId: ObjectId, id: string, freshness?: ListingFreshness): Promise<Listing | null> {
  if (!ObjectId.isValid(id) || id.length !== 24) return null;
  return readInventorySnapshot(store, async (session) => {
    const dataset = await store.datasets.findOne({ _id: datasetId }, { session });
    if (!dataset?.mapping) return null;
    const row = await store.rows.findOne({ _id: new ObjectId(id), datasetId, ...currentListing(freshness) }, { session });
    return row ? toListing(row, dataset.mapping) : null;
  });
}
