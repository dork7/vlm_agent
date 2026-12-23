import { randomBytes } from "node:crypto";
import type { Collection, Document, Filter, ObjectId } from "mongodb";
import { DELIVERY_KINDS, RESCHEDULE_DELIVERY_KINDS, type AgentsStore, type AppointmentDoc, type CrmRefDoc } from "./types.ts";

/**
 * Removes one Customer's stored copies across every Agent Bots collection (#71, from #20).
 * The subject is a channel and chat ID; it is matched in every bot. Nothing here decides how long data is kept:
 * the optional age-based cleanup runs only when a retention period is configured.
 */
export type PurgeSubject = { channel: string; chatId: string };

/** An Appointment is a decision record, so by default it is de-identified rather than deleted. */
export type AppointmentMode = "deidentify" | "delete";
export const APPOINTMENT_MODES: AppointmentMode[] = ["deidentify", "delete"];

/** Every collection that can hold a copy of a Customer's identity or content, in the order they are purged. */
export const PURGE_COLLECTIONS = [
  "agentMessages", "agentChatStates", "agentTakeovers", "appointments", "ownerAppointments", "crmRefs",
] as const;
export type PurgeCollection = (typeof PURGE_COLLECTIONS)[number];
export type PurgeCount = { deleted: number; deidentified: number };
export type PurgeCounts = Record<PurgeCollection, PurgeCount>;

/** Channel written into a de-identified Appointment, so no delivery path, booking lookup or SIP guard matches it again. */
export const PURGED_CHANNEL = "purged";
export const AUDIT_COLLECTION = "agentAudit";
/** Collection added by the human takeover gate (#67); purged by name so this works before and after it lands. */
const TAKEOVERS = "agentTakeovers";
/** Owner-scoped appointments proposed in docs/market/appointment-compatibility.md; legacy copies live in `appointments`. */
const OWNER_APPOINTMENTS = "ownerAppointments";

export type AuditActor = { kind: "operator"; userId: string; username: string } | { kind: "system" };
/** Records what was done and how much, never whose data or what it said. */
export type AuditDoc = {
  _id?: ObjectId;
  action: "customer-purge" | "retention-cleanup";
  /** Random, so an entry can be referred to without naming the subject. */
  ref: string;
  at: Date;
  actor: AuditActor;
  appointmentMode?: AppointmentMode;
  retentionDays?: number;
  counts: Partial<Record<PurgeCollection, PurgeCount>>;
};

export class PurgeError extends Error {}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const zero = (): PurgeCount => ({ deleted: 0, deidentified: 0 });

/** Trims and checks the subject; channel names are short identifiers such as `telegram`, `sip` or `console`. */
export function parseSubject(channel: unknown, chatId: unknown): PurgeSubject {
  const c = typeof channel === "string" ? channel.trim() : "";
  const id = typeof chatId === "string" ? chatId.trim() : "";
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(c)) throw new PurgeError("Enter the channel, such as telegram, sip or console.");
  if (c === PURGED_CHANNEL) throw new PurgeError("That channel holds already de-identified records.");
  if (!id || id.length > 200) throw new PurgeError("Enter the chat ID of the Customer to purge.");
  return { channel: c, chatId: id };
}

/** Filters selecting the subject's copies in each collection, across all bots. */
function subjectFilters(subject: PurgeSubject) {
  const { channel, chatId } = subject;
  const chat = { channel, chatId };
  // Owner-shape records identify a SIP caller by room only (docs/market/appointment-compatibility.md).
  const owner = channel === "sip" ? { sourceRoom: chatId } : null;
  return {
    agentMessages: chat,
    agentChatStates: chat,
    agentTakeovers: chat,
    appointments: { "customer.channel": channel, "customer.chatId": chatId },
    ownerAppointmentsInAppointments: owner,
    ownerAppointments: owner,
    // Keys are `${botId}:${channel}:${chatId}` (crm-handoff.ts); bot IDs are ObjectId hex.
    crmRefs: <Filter<CrmRefDoc>>{ kind: "cust", key: { $regex: `^[0-9a-f]{24}:${escapeRegex(`${channel}:${chatId}`)}$` } },
  };
}

function collections(store: AgentsStore) {
  return {
    takeovers: store.db.collection(TAKEOVERS),
    owner: store.db.collection(OWNER_APPOINTMENTS),
    audit: store.db.collection<AuditDoc>(AUDIT_COLLECTION),
    appointments: store.appointments as unknown as Collection<Document>,
  };
}

/** How many stored copies of the subject remain in each collection; all zeros after a purge. */
export async function countSubjectCopies(store: AgentsStore, subject: PurgeSubject): Promise<Record<PurgeCollection, number>> {
  const f = subjectFilters(subject);
  const c = collections(store);
  const [messages, chatStates, takeovers, appointments, legacyOwner, owner, refs] = await Promise.all([
    store.messages.countDocuments(f.agentMessages),
    store.chatStates.countDocuments(f.agentChatStates),
    c.takeovers.countDocuments(f.agentTakeovers),
    store.appointments.countDocuments(f.appointments),
    f.ownerAppointmentsInAppointments ? c.appointments.countDocuments(f.ownerAppointmentsInAppointments) : 0,
    f.ownerAppointments ? c.owner.countDocuments(f.ownerAppointments) : 0,
    store.crmRefs.countDocuments(f.crmRefs),
  ]);
  return {
    agentMessages: messages, agentChatStates: chatStates, agentTakeovers: takeovers,
    appointments: appointments + legacyOwner, ownerAppointments: owner, crmRefs: refs,
  };
}

/** De-identifies Bot Appointments: keeps listing, times, state and delivery outcomes; drops who, the pin and inbound IDs. */
async function deidentifyAppointments(store: AgentsStore, filter: Filter<AppointmentDoc>, at: Date): Promise<number> {
  const docs = await store.appointments.find(filter, { projection: { _id: 1, delivery: 1 } }).toArray();
  let count = 0;
  for (const doc of docs) {
    const set: Record<string, unknown> = {
      customer: { channel: PURGED_CHANNEL, chatId: `${PURGED_CHANNEL}:${doc._id}`, name: null },
      pendingLocation: null,
      purgedAt: at,
    };
    // Delivery outcomes stay as evidence; error text can quote the chat, so it goes.
    for (const kind of [...DELIVERY_KINDS, ...RESCHEDULE_DELIVERY_KINDS]) {
      if (doc.delivery?.[kind]) set[`delivery.${kind}.error`] = null;
    }
    const result = await store.appointments.updateOne({ _id: doc._id }, { $set: set, $unset: { requestIds: "" } });
    count += result.modifiedCount;
  }
  return count;
}

/** De-identifies owner-shape records, which hold a display name and the SIP room. */
async function deidentifyOwnerRecords(collection: Collection<Document>, filter: Filter<Document>, at: Date): Promise<number> {
  const docs = await collection.find(filter, { projection: { _id: 1 } }).toArray();
  let count = 0;
  for (const doc of docs) {
    const result = await collection.updateOne({ _id: doc._id }, { $set: { customer: "", sourceRoom: `${PURGED_CHANNEL}:${doc._id}`, purgedAt: at } });
    count += result.modifiedCount;
  }
  return count;
}

async function writeAudit(store: AgentsStore, entry: Omit<AuditDoc, "_id" | "ref">): Promise<string> {
  const ref = `audit-${randomBytes(6).toString("hex")}`;
  await collections(store).audit.insertOne({ ...entry, ref });
  return ref;
}

export type PurgeResult = { counts: PurgeCounts; auditRef: string };

/**
 * Deletes, or de-identifies where an Appointment is kept as a decision record, every stored copy of one Customer
 * in every bot, then writes an audit entry holding only counts. Fails closed: callers must check admin rights.
 */
export async function purgeCustomer(
  store: AgentsStore, subject: PurgeSubject,
  options: { actor: AuditActor; appointments?: AppointmentMode; now?: () => Date },
): Promise<PurgeResult> {
  const mode = options.appointments ?? "deidentify";
  const at = (options.now ?? (() => new Date()))();
  const f = subjectFilters(subject);
  const c = collections(store);
  const counts = Object.fromEntries(PURGE_COLLECTIONS.map((name) => [name, zero()])) as PurgeCounts;

  // Chat state first, so a message arriving mid-purge starts a fresh chat rather than resuming the old one.
  counts.agentChatStates.deleted = (await store.chatStates.deleteMany(f.agentChatStates)).deletedCount;
  counts.agentMessages.deleted = (await store.messages.deleteMany(f.agentMessages)).deletedCount;
  counts.agentTakeovers.deleted = (await c.takeovers.deleteMany(f.agentTakeovers)).deletedCount;
  if (mode === "delete") {
    counts.appointments.deleted = (await store.appointments.deleteMany(f.appointments)).deletedCount;
    if (f.ownerAppointmentsInAppointments) counts.appointments.deleted += (await c.appointments.deleteMany(f.ownerAppointmentsInAppointments)).deletedCount;
    if (f.ownerAppointments) counts.ownerAppointments.deleted = (await c.owner.deleteMany(f.ownerAppointments)).deletedCount;
  } else {
    counts.appointments.deidentified = await deidentifyAppointments(store, f.appointments, at);
    if (f.ownerAppointmentsInAppointments) counts.appointments.deidentified += await deidentifyOwnerRecords(c.appointments, f.ownerAppointmentsInAppointments, at);
    if (f.ownerAppointments) counts.ownerAppointments.deidentified = await deidentifyOwnerRecords(c.owner, f.ownerAppointments, at);
  }
  // The opaque CRM reference links exported rows back to the chat; dropping it makes later exports unlinkable.
  counts.crmRefs.deleted = (await store.crmRefs.deleteMany(f.crmRefs)).deletedCount;

  const auditRef = await writeAudit(store, { action: "customer-purge", at, actor: options.actor, appointmentMode: mode, counts });
  return { counts, auditRef };
}

/**
 * Age-based cleanup, run only when a retention period is configured: deletes chat messages and takeover records
 * older than the cutoff and de-identifies Appointments whose viewing time is older than it.
 */
export async function cleanupExpiredCustomerData(
  store: AgentsStore, options: { retentionDays: number; now?: () => Date },
): Promise<{ counts: Partial<PurgeCounts>; auditRef: string }> {
  const at = (options.now ?? (() => new Date()))();
  const cutoff = new Date(at.getTime() - options.retentionDays * 24 * 60 * 60_000);
  const c = collections(store);
  const counts: Partial<PurgeCounts> = {
    agentMessages: { deleted: (await store.messages.deleteMany({ createdAt: { $lt: cutoff } })).deletedCount, deidentified: 0 },
    agentTakeovers: { deleted: (await c.takeovers.deleteMany({ updatedAt: { $lt: cutoff } })).deletedCount, deidentified: 0 },
    appointments: {
      deleted: 0,
      deidentified: await deidentifyAppointments(store, { scheduledFor: { $lt: cutoff }, "customer.channel": { $ne: PURGED_CHANNEL } }, at),
    },
  };
  const auditRef = await writeAudit(store, { action: "retention-cleanup", at, actor: { kind: "system" }, retentionDays: options.retentionDays, counts });
  return { counts, auditRef };
}

/** Runs the cleanup now and then daily while the app runs. Returns a stop function. */
export function scheduleRetentionCleanup(
  store: AgentsStore, retentionDays: number, onError: (error: unknown) => void = (error) => console.error("Customer data cleanup failed:", error),
): () => void {
  const run = () => void cleanupExpiredCustomerData(store, { retentionDays }).catch(onError);
  run();
  const timer = setInterval(run, 24 * 60 * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
