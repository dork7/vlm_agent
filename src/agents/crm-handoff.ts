import { randomBytes } from "node:crypto";
import type { Filter, ObjectId } from "mongodb";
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

/**
 * The viewing's history as numbered revisions, oldest first. Numbers only grow as the Appointment moves on:
 * the request, the broker's decision, the location share, then each reschedule request and its decision.
 * `location-shared` and reschedule outcomes count as `confirmed` only when the broker's decision is recorded.
 */
export function viewingRevisions(a: Pick<AppointmentDoc, "state" | "createdAt" | "decidedAt" | "locationSharedAt" | "timeHistory">): ViewingRevision[] {
  const decided = a.decidedAt instanceof Date;
  const confirmedIfDecided: ViewingStatus = decided ? "confirmed" : "unknown";
  const events: Array<{ at: number; order: number; status: ViewingStatus }> = [{ at: a.createdAt.getTime(), order: 0, status: "requested" }];
  if (a.state !== "requested") {
    // A decision without a recorded time is not evidence of a broker action.
    events.push({ at: decided ? a.decidedAt!.getTime() : a.createdAt.getTime(), order: 1, status: !decided ? "unknown" : a.state === "declined" ? "declined" : "confirmed" });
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

/**
 * Builds the export for every Appointment, oldest first; rows that fail validation or lack consent are listed as
 * blocked, not exported. Appointments are read in batches by (createdAt, _id), so none is dropped however many
 * there are (#80). References are cached for the run, so a repeat customer costs one lookup.
 */
export async function buildCrmExport(store: AgentsStore, options: { consent?: ConsentSource; batchSize?: number } = {}): Promise<CrmExport> {
  const batchSize = Math.max(1, options.batchSize ?? 500);
  const result: CrmExport = { rows: [], blocked: [], consentDefined: options.consent !== undefined };
  const refs = new Map<string, Promise<string>>();
  const ref = (kind: "cust" | "agent", key: string) => {
    const id = `${kind}\u0000${key}`;
    let found = refs.get(id);
    if (!found) refs.set(id, (found = opaqueRef(store, kind, key)));
    return found;
  };
  let after: { createdAt: Date; _id: ObjectId } | null = null;
  for (;;) {
    const filter: Filter<AppointmentDoc> = after ? { $or: [{ createdAt: { $gt: after.createdAt } }, { createdAt: after.createdAt, _id: { $gt: after._id } }] } : {};
    const appointments: Array<AppointmentDoc & { _id: ObjectId }> = await store.appointments.find(filter).sort({ createdAt: 1, _id: 1 }).limit(batchSize).toArray();
    if (!appointments.length) break;
    const last: AppointmentDoc & { _id: ObjectId } = appointments.at(-1)!;
    after = { createdAt: last.createdAt, _id: last._id };
    await exportBatch(store, appointments, options.consent, ref, result);
    if (appointments.length < batchSize) break;
  }
  return result;
}

async function exportBatch(
  store: AgentsStore,
  appointments: Array<AppointmentDoc & { _id: ObjectId }>,
  consentSource: ConsentSource | undefined,
  ref: (kind: "cust" | "agent", key: string) => Promise<string>,
  result: CrmExport,
): Promise<void> {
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
      if (reasons.length) result.blocked.push({ viewing_ref: row.viewing_ref, revision: row.revision, reasons });
      else result.rows.push(row);
    }
  }
}

/** Removes every CRM reference keyed under a bot, so raw chat and Telegram IDs do not outlive it (#80). */
export async function deleteBotCrmRefs(store: AgentsStore, botId: ObjectId): Promise<number> {
  // Keys are `${botId}:...` for both kinds; bot IDs are ObjectId hex, so no escaping is needed.
  return (await store.crmRefs.deleteMany({ key: { $regex: `^${botId.toHexString()}:` } })).deletedCount;
}

/** UTF-8 CSV, header first. Values are validated before this, so none need quoting; quote anyway for safety. */
export function toCsv(rows: CrmRow[]): string {
  const cell = (value: string) => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
  return [CRM_COLUMNS.join(","), ...rows.map((row) => CRM_COLUMNS.map((column) => cell(row[column])).join(","))].join("\r\n") + "\r\n";
}
