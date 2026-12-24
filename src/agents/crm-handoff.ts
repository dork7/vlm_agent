import { randomBytes } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Filter, ObjectId, Sort } from "mongodb";
import type { AgentBotDoc, AgentsStore, AppointmentDoc } from "./types.ts";

/**
 * Provisional v1 CRM handoff (#29, #69): one canonical CSV row per viewing revision, following
 * docs/market/crm-handoff.md. Nothing here calls a CRM; rows leave only through the console download.
 */
export const CRM_SCHEMA_VERSION = 1;
export const CRM_COLUMNS = [
  "schema_version", "office_ref", "viewing_ref", "revision", "customer_ref", "external_listing_id",
  "inquiry_source", "agent_ref", "consent_ref", "viewing_status",
] as const;
export type CrmColumn = (typeof CRM_COLUMNS)[number];
export type CrmRow = Record<CrmColumn, string>;

export const INQUIRY_SOURCES = ["portal", "whatsapp", "telegram", "phone", "other"] as const;
export const VIEWING_STATUSES = ["requested", "confirmed", "declined", "cancelled", "attended", "no_show", "unknown"] as const;
export type ViewingStatus = (typeof VIEWING_STATUSES)[number];

/** Opaque ID: lowercase letters, digits and `._-`, starting with a letter. */
const OPAQUE_ID = /^[a-z][a-z0-9._-]{0,79}$/;
/** Source-qualified listing ID such as `stock:DXB-042`; text, so leading zeros survive. */
const LISTING_ID = /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;
const FORMATS: Record<CrmColumn, (value: string) => boolean> = {
  schema_version: (v) => v === String(CRM_SCHEMA_VERSION),
  office_ref: (v) => OPAQUE_ID.test(v),
  viewing_ref: (v) => OPAQUE_ID.test(v),
  revision: (v) => /^[1-9]\d{0,8}$/.test(v),
  customer_ref: (v) => OPAQUE_ID.test(v),
  external_listing_id: (v) => LISTING_ID.test(v),
  inquiry_source: (v) => (INQUIRY_SOURCES as readonly string[]).includes(v),
  agent_ref: (v) => OPAQUE_ID.test(v),
  consent_ref: (v) => OPAQUE_ID.test(v),
  viewing_status: (v) => (VIEWING_STATUSES as readonly string[]).includes(v),
};

/** Problems with a row; empty means it may be exported. Formula prefixes are rejected before the format check. */
export function validateCrmRow(row: Partial<Record<CrmColumn, unknown>>): string[] {
  const problems: string[] = [];
  for (const column of CRM_COLUMNS) {
    const value = row[column];
    if (value === undefined || value === null || value === "") {
      problems.push(column === "consent_ref" ? "no consent reference" : `missing ${column}`);
    } else if (typeof value !== "string") {
      problems.push(`${column} is not text`);
    } else if (/^[=+\-@\t\r]/.test(value)) {
      problems.push(`${column} starts with a spreadsheet formula character`);
    } else if (!FORMATS[column](value)) {
      problems.push(`${column} is outside the approved format`);
    }
  }
  return problems;
}

/** Looks up the current consent reference for a row; null blocks it. The owner has not defined a source yet (#29). */
export type ConsentSource = (row: Omit<CrmRow, "consent_ref">) => Promise<string | null> | string | null;
export const CONSENT_UNDEFINED = "Consent source is not defined by the owner yet (#29), so every row is blocked.";

export type ViewingRevision = { revision: number; status: ViewingStatus };

/** When the Appointment was made: `createdAt`, or the `_id` timestamp for documents stored without one (#99). */
export function appointmentCreatedAt(a: { createdAt?: Date | null; _id?: ObjectId }): Date {
  if (a.createdAt instanceof Date) return a.createdAt;
  if (a._id) return a._id.getTimestamp();
  throw new Error("Appointment has neither createdAt nor _id");
}

type RevisionInput = Pick<AppointmentDoc, "state" | "decidedAt" | "locationSharedAt" | "timeHistory"> & { createdAt?: Date | null; _id?: ObjectId };

/**
 * The viewing's history as numbered revisions, oldest first. Numbers only grow as the Appointment moves on:
 * the request, the broker's decision, the location share, then each reschedule request and its decision.
 * `location-shared` and reschedule outcomes count as `confirmed` only when the broker's decision is recorded.
 */
export function viewingRevisions(a: RevisionInput): ViewingRevision[] {
  const decided = a.decidedAt instanceof Date;
  const confirmedIfDecided: ViewingStatus = decided ? "confirmed" : "unknown";
  const createdAt = appointmentCreatedAt(a).getTime();
  const events: Array<{ at: number; order: number; status: ViewingStatus }> = [{ at: createdAt, order: 0, status: "requested" }];
  if (a.state !== "requested") {
    // A decision without a recorded time is not evidence of a broker action.
    events.push({ at: decided ? a.decidedAt!.getTime() : createdAt, order: 1, status: !decided ? "unknown" : a.state === "declined" ? "declined" : "confirmed" });
  }
  if (a.locationSharedAt instanceof Date) events.push({ at: a.locationSharedAt.getTime(), order: 2, status: confirmedIfDecided });
  for (const entry of a.timeHistory ?? []) {
    const at = entry.decidedAt.getTime();
    // The request time is not stored; it always precedes its own decision.
    events.push({ at, order: 3, status: "unknown" }, { at, order: 4, status: confirmedIfDecided });
  }
  // A pending reschedule leaves the time in doubt until the broker answers.
  if (a.state === "reschedule-requested") events.push({ at: Number.MAX_SAFE_INTEGER, order: 5, status: "unknown" });
  events.sort((x, y) => x.at - y.at || x.order - y.order);
  return events.map((event, index) => ({ revision: index + 1, status: event.status }));
}

export function inquirySource(channel: string): (typeof INQUIRY_SOURCES)[number] {
  if (channel === "telegram" || channel === "whatsapp" || channel === "portal") return channel;
  if (channel === "sip" || channel === "phone") return "phone";
  return "other";
}

/**
 * A stable opaque reference for a customer or agent, so chat IDs and Telegram IDs never leave the app.
 * Random rather than hashed, because small numeric IDs could be recovered from a hash.
 */
export async function opaqueRef(store: AgentsStore, kind: "cust" | "agent", key: string): Promise<string> {
  const ref = `${kind}-${randomBytes(8).toString("hex")}`;
  try {
    const doc = await store.crmRefs.findOneAndUpdate(
      { kind, key },
      { $setOnInsert: { kind, key, ref, createdAt: new Date() } },
      { upsert: true, returnDocument: "after" },
    );
    if (doc) return doc.ref;
  } catch (error) {
    // A concurrent export inserted the same key first; its reference wins.
    if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
  }
  const existing = await store.crmRefs.findOne({ kind, key });
  if (!existing) throw new Error("CRM reference could not be stored");
  return existing.ref;
}

export type BlockedRow = { viewing_ref: string; revision: string; reasons: string[] };
export type CrmExport = { rows: CrmRow[]; blocked: BlockedRow[]; consentDefined: boolean };
export type CrmExportOptions = { consent?: ConsentSource; batchSize?: number };
/** Receives each row as its batch is built; awaited, so a slow consumer holds the export back. */
export type CrmExportSink = { row?: (row: CrmRow) => unknown; blocked?: (row: BlockedRow) => unknown };
export type CrmExportTotals = { exported: number; blocked: number; consentDefined: boolean };

type StoredAppointment = AppointmentDoc & { _id: ObjectId };

/** One keyset-paged query, read lazily in batches. */
async function* pagedAppointments(
  store: AgentsStore, batchSize: number, sort: Sort, filterAfter: (after: StoredAppointment | null) => Filter<AppointmentDoc>,
): AsyncGenerator<StoredAppointment> {
  let after: StoredAppointment | null = null;
  for (;;) {
    const batch: StoredAppointment[] = await store.appointments.find(filterAfter(after)).sort(sort).limit(batchSize).toArray();
    yield* batch;
    if (batch.length < batchSize) return;
    after = batch.at(-1)!;
  }
}

const byCreation = (x: StoredAppointment, y: StoredAppointment) =>
  appointmentCreatedAt(x).getTime() - appointmentCreatedAt(y).getTime() || x._id.toHexString().localeCompare(y._id.toHexString());

/**
 * Every Appointment, oldest first by (createdAt, _id). Appointments stored without a `createdAt` date are paged
 * separately by `_id`, whose leading bytes are its timestamp, and merged in by that timestamp (#99), so the dated
 * keyset never meets a missing value. With no such Appointments the order is the plain (createdAt, _id) order.
 */
async function* appointmentsOldestFirst(store: AgentsStore, batchSize: number): AsyncGenerator<StoredAppointment> {
  const dated = pagedAppointments(store, batchSize, { createdAt: 1, _id: 1 }, (after) =>
    after ? { $or: [{ createdAt: { $gt: after.createdAt } }, { createdAt: after.createdAt, _id: { $gt: after._id } }] } : { createdAt: { $type: "date" } });
  const undated = pagedAppointments(store, batchSize, { _id: 1 }, (after) =>
    ({ createdAt: { $not: { $type: "date" } }, ...(after ? { _id: { $gt: after._id } } : {}) }) as Filter<AppointmentDoc>);
  let d = await dated.next();
  let u = await undated.next();
  while (!d.done || !u.done) {
    if (u.done || (!d.done && byCreation(d.value, u.value) <= 0)) {
      yield d.value;
      d = await dated.next();
    } else {
      yield u.value;
      u = await undated.next();
    }
  }
}

/**
 * Builds the export for every Appointment, oldest first, and hands each row to the sink as its batch is built;
 * rows that fail validation or lack consent go to `blocked`, not `row`. Appointments are read in batches, so none
 * is dropped however many there are (#80), and nothing here holds more than one batch (#99). References are cached
 * for the batch, so a repeat customer within it costs one lookup.
 */
export async function streamCrmExport(store: AgentsStore, sink: CrmExportSink, options: CrmExportOptions = {}): Promise<CrmExportTotals> {
  const batchSize = Math.max(1, options.batchSize ?? 500);
  const totals: CrmExportTotals = { exported: 0, blocked: 0, consentDefined: options.consent !== undefined };
  const counting: Required<CrmExportSink> = {
    row: async (row) => { totals.exported++; await sink.row?.(row); },
    blocked: async (row) => { totals.blocked++; await sink.blocked?.(row); },
  };
  let batch: StoredAppointment[] = [];
  for await (const appointment of appointmentsOldestFirst(store, batchSize)) {
    batch.push(appointment);
    if (batch.length === batchSize) {
      await exportBatch(store, batch, options.consent, counting);
      batch = [];
    }
  }
  if (batch.length) await exportBatch(store, batch, options.consent, counting);
  return totals;
}

/** The whole export in memory; for the console page summary and tests. The download streams instead. */
export async function buildCrmExport(store: AgentsStore, options: CrmExportOptions = {}): Promise<CrmExport> {
  const result: CrmExport = { rows: [], blocked: [], consentDefined: options.consent !== undefined };
  await streamCrmExport(store, { row: (row) => result.rows.push(row), blocked: (row) => result.blocked.push(row) }, options);
  return result;
}

async function exportBatch(
  store: AgentsStore,
  appointments: StoredAppointment[],
  consentSource: ConsentSource | undefined,
  sink: Required<CrmExportSink>,
): Promise<void> {
  const refs = new Map<string, Promise<string>>();
  const ref = (kind: "cust" | "agent", key: string) => {
    const id = `${kind}\u0000${key}`;
    let found = refs.get(id);
    if (!found) refs.set(id, (found = opaqueRef(store, kind, key)));
    return found;
  };
  const botIds = [...new Map(appointments.map((a) => [String(a.botId), a.botId])).values()];
  const listingIds = [...new Map(appointments.map((a) => [String(a.listingId), a.listingId])).values()];
  const [bots, listings] = await Promise.all([
    store.bots.find({ _id: { $in: botIds } }, { projection: { propertyAgent: 1 } }).toArray(),
    store.rows.find({ _id: { $in: listingIds } }, { projection: { sourceReference: 1 } }).toArray(),
  ]);
  const botById = new Map(bots.map((b) => [String(b._id), b as Pick<AgentBotDoc, "propertyAgent"> & { _id: ObjectId }]));
  const referenceById = new Map(listings.map((l) => [String(l._id), l.sourceReference?.trim() || null]));
  for (const a of appointments) {
    const bot = botById.get(String(a.botId));
    const reference = referenceById.get(String(a.listingId)) ?? null;
    const agentId = bot?.propertyAgent.telegramId ?? null;
    const base = {
      schema_version: String(CRM_SCHEMA_VERSION),
      office_ref: `office-${a.botId}`,
      viewing_ref: `view-${a._id}`,
      customer_ref: await ref("cust", `${a.botId}:${a.customer.channel}:${a.customer.chatId}`),
      external_listing_id: reference ? `stock:${reference}` : "",
      inquiry_source: inquirySource(a.customer.channel),
      agent_ref: agentId !== null ? await ref("agent", `${a.botId}:${agentId}`) : "",
    };
    for (const { revision, status } of viewingRevisions(a)) {
      const partial = { ...base, revision: String(revision), viewing_status: status };
      const consent = consentSource ? await consentSource(partial) : null;
      const row: CrmRow = { ...partial, consent_ref: consent ?? "" };
      const reasons = validateCrmRow(row).map((reason) => (reason === "no consent reference" && !consentSource ? "consent source not defined" : reason));
      if (reasons.length) await sink.blocked({ viewing_ref: row.viewing_ref, revision: row.revision, reasons });
      else await sink.row(row);
    }
  }
}

/** Removes every CRM reference keyed under a bot, so raw chat and Telegram IDs do not outlive it (#80). */
export async function deleteBotCrmRefs(store: AgentsStore, botId: ObjectId): Promise<number> {
  // Keys are `${botId}:...` for both kinds; bot IDs are ObjectId hex, so no escaping is needed.
  return (await store.crmRefs.deleteMany({ key: { $regex: `^${botId.toHexString()}:` } })).deletedCount;
}

/** UTF-8 CSV, header first. Values are validated before this, so none need quoting; quote anyway for safety. */
export const CRM_CSV_HEADER = `${CRM_COLUMNS.join(",")}\r\n`;
export function csvLine(row: CrmRow): string {
  const cell = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  return `${CRM_COLUMNS.map((column) => cell(row[column])).join(",")}\r\n`;
}
export function toCsv(rows: CrmRow[]): string {
  return CRM_CSV_HEADER + rows.map(csvLine).join("");
}

export type CrmCsvSpool = CrmExportTotals & { path: string; bytes: number; cleanup: () => Promise<void> };

/**
 * Writes the CSV to a private temporary file as the export runs, so memory stays at one batch however many rows
 * there are (#99), and the row counts are known before the download's headers are sent. The caller streams the
 * file and must call `cleanup` once it is done with it; on failure the file is already gone.
 */
export async function spoolCrmCsv(store: AgentsStore, options: CrmExportOptions = {}): Promise<CrmCsvSpool> {
  const dir = await mkdtemp(join(tmpdir(), "crm-handoff-"));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const path = join(dir, "crm-handoff-v1.csv");
  try {
    const file = await open(path, "wx", 0o600);
    let bytes = 0;
    let pending = CRM_CSV_HEADER;
    const flush = async () => {
      const chunk = Buffer.from(pending, "utf8");
      pending = "";
      bytes += chunk.length;
      await file.write(chunk);
    };
    try {
      const totals = await streamCrmExport(store, {
        row: async (row) => {
          pending += csvLine(row);
          if (pending.length >= 64 * 1024) await flush();
        },
      }, options);
      await flush();
      return { ...totals, path, bytes, cleanup };
    } finally {
      await file.close();
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}
