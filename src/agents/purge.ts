import { randomBytes } from "node:crypto";
import { ObjectId, type Collection, type Document, type Filter } from "mongodb";
import { purgeSubjectRef, rememberOptOut } from "./opt-out-marker.ts";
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
  /**
   * A purge's entry is written "incomplete" before anything is removed and marked "complete" at the end (#86), so a run
   * that stops part-way is still on record with what it had done; rerunning the purge finishes the job.
   */
  status?: "incomplete" | "complete";
  /**
   * Keyed hash of the subject (opt-out-marker.ts), held only while a purge's entry is "incomplete" so a rerun can find
   * it (#96). Removed when the purge completes, so a complete entry cannot be tied to anyone.
   */
  subjectRef?: string;
  /** On a rerun's entry: the earlier incomplete entries this run finished (#96). */
  completes?: string[];
  /** On an entry a later rerun finished: that rerun's reference and when it completed (#96). */
  completedBy?: string;
  completedAt?: Date;
  /** Opted-out chats whose opt-out was kept as a marker holding no chat ID or text (#86). */
  optOutsKept?: number;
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
    store.takeovers.countDocuments(f.agentTakeovers),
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
    // A purged viewing no longer holds its Property Agent's slot (#92).
    const result = await store.appointments.updateOne({ _id: doc._id }, { $set: set, $unset: { requestIds: "", heldSlot: "", heldMinutes: "" } });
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

/** `completes` lists earlier incomplete purge entries for the same subject that this run finished (#96). */
export type PurgeResult = { counts: PurgeCounts; auditRef: string; completes: string[] };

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
  let optOutsKept = 0;

  // #96: a rerun links to, and on success completes, entries left "incomplete" by earlier runs for the same subject.
  const subjectRef = await purgeSubjectRef(store.db, subject);
  const pending = await c.audit.find({ action: "customer-purge", status: "incomplete", subjectRef }, { projection: { ref: 1 } }).sort({ at: 1, _id: 1 }).toArray();
  const completes = pending.map((doc) => doc.ref);
  // #86: on record before anything is removed, so a run that stops part-way still leaves an audit entry.
  const auditRef = await writeAudit(store, {
    action: "customer-purge", at, actor: options.actor, appointmentMode: mode, status: "incomplete", subjectRef, optOutsKept, counts,
    ...(completes.length ? { completes } : {}),
  });
  const progress = () => c.audit.updateOne({ ref: auditRef }, { $set: { counts, optOutsKept } });
  try {
    // #86: an opt-out must outlive its takeover record, so its marker is written before the record goes.
    for (const doc of await store.takeovers.find({ ...f.agentTakeovers, suppression: { $ne: null } }, { projection: { botId: 1, suppression: 1 } }).toArray()) {
      await rememberOptOut(store.db, { botId: doc.botId, ...subject }, doc.suppression?.at ?? at);
      optOutsKept++;
    }
    // Chat state first, so a message arriving mid-purge starts a fresh chat rather than resuming the old one.
    counts.agentChatStates.deleted = (await store.chatStates.deleteMany(f.agentChatStates)).deletedCount;
    counts.agentMessages.deleted = (await store.messages.deleteMany(f.agentMessages)).deletedCount;
    counts.agentTakeovers.deleted = (await store.takeovers.deleteMany(f.agentTakeovers)).deletedCount;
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
  } catch (error) {
    // Best effort: record how far it got. The entry stays "incomplete" either way; the error text is not stored.
    await progress().catch(() => {});
    throw error;
  }
  await c.audit.updateOne({ ref: auditRef }, { $set: { counts, optOutsKept, status: "complete" }, $unset: { subjectRef: "" } });
  if (completes.length) {
    await c.audit.updateMany({ ref: { $in: completes }, status: "incomplete" }, { $set: { status: "complete", completedBy: auditRef, completedAt: at }, $unset: { subjectRef: "" } });
  }
  return { counts, auditRef, completes };
}

/** Customer CRM references older than the cutoff whose chat has no message or Appointment left (#86). */
async function expiredCrmRefs(store: AgentsStore, cutoff: Date): Promise<ObjectId[]> {
  const expired: ObjectId[] = [];
  for (const ref of await store.crmRefs.find({ kind: "cust", createdAt: { $lt: cutoff } }).toArray()) {
    // Keys are `${botId}:${channel}:${chatId}` (crm-handoff.ts); the chat ID may itself contain colons.
    const match = /^([0-9a-f]{24}):([^:]+):(.+)$/.exec(ref.key);
    if (!match) continue;
    const [, botHex, channel, chatId] = match as unknown as [string, string, string, string];
    const botId = new ObjectId(botHex);
    const live = await store.messages.countDocuments({ botId, channel, chatId }, { limit: 1 })
      || await store.appointments.countDocuments({ botId, "customer.channel": channel, "customer.chatId": chatId }, { limit: 1 });
    if (!live) expired.push((ref as CrmRefDoc & { _id: ObjectId })._id);
  }
  return expired;
}

/**
 * Age-based cleanup, run only when a retention period is configured. Against the cutoff it: deletes chat messages, and
 * takeover records back in automation without an opt-out; strips Customer text from older takeover records it must keep
 * (an opt-out stays in force); deletes chat states and customer CRM references whose chat has no message left; and
 * de-identifies Bot Appointments by viewing time and owner records by start time (#71, #86).
 */
export async function cleanupExpiredCustomerData(
  store: AgentsStore, options: { retentionDays: number; now?: () => Date },
): Promise<{ counts: PurgeCounts; auditRef: string }> {
  const at = (options.now ?? (() => new Date()))();
  const cutoff = new Date(at.getTime() - options.retentionDays * 24 * 60 * 60_000);
  const c = collections(store);
  const counts = Object.fromEntries(PURGE_COLLECTIONS.map((name) => [name, zero()])) as PurgeCounts;

  counts.agentMessages.deleted = (await store.messages.deleteMany({ createdAt: { $lt: cutoff } })).deletedCount;
  counts.agentTakeovers.deleted = (await store.takeovers.deleteMany({ updatedAt: { $lt: cutoff }, state: "automated", suppression: null })).deletedCount;
  // Kept takeovers lose the Customer's words (opt-out text and event notes) but keep their state and suppression.
  counts.agentTakeovers.deidentified = (await store.takeovers.updateMany({
    updatedAt: { $lt: cutoff }, $or: [{ "suppression.text": { $type: "string", $ne: "" } }, { "events.note": { $exists: true } }],
  }, [{
    $set: {
      suppression: { $cond: [{ $eq: [{ $ifNull: ["$suppression", null] }, null] }, null, { at: "$suppression.at", text: "" }] },
      events: { $map: { input: "$events", as: "e", in: { $arrayToObject: { $filter: { input: { $objectToArray: "$$e" }, cond: { $ne: ["$$this.k", "note"] } } } } } },
    },
  }])).modifiedCount;
  // Chat states carry no time of their own; one whose chat has no message left after the cleanup above has aged out.
  const orphanStates = await store.chatStates.aggregate<{ _id: ObjectId }>([
    { $lookup: {
      from: store.messages.collectionName, let: { b: "$botId", c: "$channel", i: "$chatId" }, as: "recent",
      pipeline: [{ $match: { $expr: { $and: [{ $eq: ["$botId", "$$b"] }, { $eq: ["$channel", "$$c"] }, { $eq: ["$chatId", "$$i"] }] } } }, { $limit: 1 }, { $project: { _id: 1 } }],
    } },
    { $match: { recent: { $size: 0 } } },
    { $project: { _id: 1 } },
  ]).toArray();
  if (orphanStates.length) counts.agentChatStates.deleted = (await store.chatStates.deleteMany({ _id: { $in: orphanStates.map((d) => d._id) } } as Filter<Document>)).deletedCount;
  counts.appointments.deidentified = await deidentifyAppointments(store, { scheduledFor: { $lt: cutoff }, "customer.channel": { $ne: PURGED_CHANNEL } }, at);
  const oldOwner = { $or: [{ startsAt: { $lt: cutoff } }, { startsAt: { $exists: false }, createdAt: { $lt: cutoff } }], purgedAt: { $exists: false } };
  counts.appointments.deidentified += await deidentifyOwnerRecords(c.appointments, { ...oldOwner, sourceRoom: { $exists: true } }, at);
  counts.ownerAppointments.deidentified = await deidentifyOwnerRecords(c.owner, oldOwner, at);
  // After Appointments, so a reference whose only link was a now de-identified viewing goes too.
  const refs = await expiredCrmRefs(store, cutoff);
  if (refs.length) counts.crmRefs.deleted = (await store.crmRefs.deleteMany({ _id: { $in: refs } } as Filter<CrmRefDoc>)).deletedCount;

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
