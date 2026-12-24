import { MongoServerError, type Collection, type Db, type ObjectId } from "mongodb";

/** The Dataset fields an Agent Bot needs to know the role of. */
export const FIELD_ROLES = ["location", "unit_type", "price", "images", "payment"] as const;
export type FieldRole = (typeof FIELD_ROLES)[number];
export type FieldMapping = Record<FieldRole, string>;

export type MissingImage = { row: number; path: string };

/** Why an imported row is kept out of customer search, cards and booking until an operator resolves it. */
export const HOLD_REASONS = ["missing_photo", "missing_terms", "unparseable_price"] as const;
export type HoldReason = (typeof HOLD_REASONS)[number];
export type HeldRow = { row: number; reference?: string; reasons: HoldReason[] };

/** Counts from the last committed import of the source file. */
export type ImportReport = {
  /** Rows of the source file stored by the import. */
  persisted: number;
  /** Persisted rows customers can find at import time: current, fresh and not held. */
  eligible: number;
  held: HeldRow[];
  /** Persisted rows excluded as withdrawn or stale (and not held). */
  excluded: number;
  /** Rows of the file the importer refused to store. Structural errors reject the whole file, so a stored import has none. */
  rejected: number;
};

export type DatasetDoc = {
  _id?: ObjectId;
  name: string;
  /** File name inside the dataset folder this Dataset was imported from. */
  sourceFile: string;
  fields: string[];
  mapping: FieldMapping | null;
  /** Column containing the brokerage's durable Listing identifier. */
  referenceField?: string;
  rowCount: number;
  missingImages: MissingImage[];
  /** Absent on Datasets imported before import holds existed. */
  report?: ImportReport;
  importedAt: Date;
  /** Identifies the committed inventory independently of the wall clock. */
  publicationId?: ObjectId;
  /** Workspace writes update this field so a racing refresh retries with the new rows. */
  workspaceWriteId?: ObjectId;
};

/** One Listing: a Dataset row, with the mapped fields read out. */
export type DatasetRowDoc = {
  _id?: ObjectId;
  datasetId: ObjectId;
  /** 1-based position in the source file. */
  index: number;
  data: Record<string, string>;
  location: string;
  /** Normalised: "studio", "1BHK", "2BHK"... or the original text when it is not recognised. */
  unitType: string;
  price: number | null;
  images: string[];
  archived?: boolean;
  /** Workspace-authored rows survive subsequent imports of the same Dataset. */
  workspaceManaged?: boolean;
  /** Fingerprint of the original import row, before a workspace edit or archive. */
  sourceKey?: string;
  sourceReference?: string;
  sourceRetired?: boolean;
  /** Set by import when the row needs operator review; held rows never reach customers. Absent when there is nothing to hold. */
  holds?: HoldReason[];
  /** "chat" marks a Listing the Property Agent added through the bot. */
  source?: "import" | "chat";
};

export type Persona = {
  tone: string;
  language: string;
  /** Tried before the configured fallback list; empty means the list alone. */
  model: string;
  temperature: number;
  maxResults: number;
};

export type AgentBotDoc = {
  _id?: ObjectId;
  name: string;
  token: string;
  datasetId: ObjectId | null;
  persona: Persona;
  /** The Conversation Guide, Markdown. */
  guide: string;
  /** Whether the operator wants it running, so it comes back after an app restart. */
  enabled: boolean;
  propertyAgent: {
    telegramId: number | null;
    name: string | null;
    linkCode: string | null;
    linkCodeExpiresAt: Date | null;
  };
  createdAt: Date;
  updatedAt: Date;
};

export type AgentMessageDoc = {
  _id?: ObjectId;
  botId: ObjectId;
  channel: string;
  chatId: string;
  role: "customer" | "bot";
  text: string;
  listingIds: ObjectId[];
  createdAt: Date;
};

/** One Customer chat's one-at-a-time Listing queue and choice (ticket 15). */
export type AgentChatStateDoc = {
  botId: ObjectId;
  channel: string;
  chatId: string;
  /** Matched Listings not shown yet, in order. */
  queue: ObjectId[];
  /** Listings already shown from the current search, in order. */
  shown: ObjectId[];
  current: ObjectId | null;
  /** Listing the Customer picked and is being asked to confirm. */
  pendingChoice: ObjectId | null;
  /** Listings the Customer confirmed since the last search; book_appointment accepts only these. */
  confirmedChoices: ObjectId[];
};

/** Who acts on a chat's takeover: a named console operator or the bot's linked Property Agent (#67). */
export type TakeoverActor = { kind: "operator" | "property-agent"; id: string; name: string; admin: boolean };

/** One chat's human takeover gate (#67). Anything other than "automated", or any suppression, blocks automated sends. */
export type AgentTakeoverDoc = {
  _id?: ObjectId;
  botId: ObjectId;
  channel: string;
  chatId: string;
  /** "requested": paused, waiting for a person to claim it. "claimed": a person owns the chat. */
  state: "automated" | "requested" | "claimed";
  owner: TakeoverActor | null;
  /** Bumped on every change; actions carry the revision they were offered at so a stale one is rejected. */
  revision: number;
  requestedAt: Date | null;
  /** When the request must be acknowledged (claimed) by; null once claimed. */
  ackDueAt: Date | null;
  escalatedAt: Date | null;
  claimedAt: Date | null;
  /** Opt-out (H4). While set, resume is refused until an admin records renewed permission. */
  suppression: { at: Date; text: string } | null;
  events: Array<{
    type: "requested" | "opt-out" | "claimed" | "claim-rejected" | "escalated" | "resumed" | "resume-rejected" | "suppression-cleared";
    at: Date; actor?: string; actorName?: string; note?: string;
  }>;
  updatedAt: Date;
};

/** A Listing the Property Agent is adding in chat; nothing reaches the Dataset before Save (ticket 14). */
export type ListingDraftDoc = {
  _id?: ObjectId;
  botId: ObjectId;
  agentId: number;
  datasetId: ObjectId;
  fieldIndex: number;
  data: Record<string, string>;
  /** File names inside the dataset folder's images/ directory. */
  images: string[];
  stage: "fields" | "photos" | "summary" | "edit";
  editingField?: string;
};

export const APPOINTMENT_STATES = ["requested", "confirmed", "declined", "location-shared", "reschedule-requested"] as const;
export type AppointmentState = (typeof APPOINTMENT_STATES)[number];
/** States covered by the active-booking unique index; unchanged so existing indexes stay compatible (#62). */
export const ACTIVE_APPOINTMENT_STATES: AppointmentState[] = ["requested", "confirmed", "location-shared"];
/** States in which a Customer still holds a viewing, including one waiting on a reschedule decision. */
export const OPEN_APPOINTMENT_STATES: AppointmentState[] = [...ACTIVE_APPOINTMENT_STATES, "reschedule-requested"];
/** States in which a viewing holds its Property Agent's slot at `scheduledFor`; a pending reschedule still holds the current time (#88). */
export const SLOT_HOLDING_STATES: AppointmentState[] = ["confirmed", "location-shared", "reschedule-requested"];
export type DeliveryStatus = { status: "pending" | "sending" | "sent" | "failed" | "needs-review"; attempts: number; lastAttemptAt: Date | null; deliveredAt: Date | null; error: string | null };
export const DELIVERY_KINDS = ["agent", "decision", "locationPrompt", "location", "locationNotice"] as const;
/** Reschedule notices, tracked only once a reschedule has been requested. */
export const RESCHEDULE_DELIVERY_KINDS = ["reschedule", "rescheduleDecision"] as const;
export type DeliveryKind = (typeof DELIVERY_KINDS)[number] | (typeof RESCHEDULE_DELIVERY_KINDS)[number];

export type AppointmentDoc = {
  _id?: ObjectId;
  botId: ObjectId;
  listingId: ObjectId;
  /** What the Listing was called when booked, so the record outlives a re-import. */
  listingSummary: string;
  customer: { channel: string; chatId: string; name: string | null };
  /** Inbound message IDs that requested this viewing, including duplicates received while it was active. */
  requestIds?: string[];
  scheduledFor: Date;
  state: AppointmentState;
  /** Set once the Property Agent has been messaged about the request. */
  agentNotifiedAt: Date | null;
  /** The message asking the Property Agent for the location; a pin replying to it is matched to this Appointment. */
  locationPromptMessageId: number | null;
  createdAt: Date;
  decidedAt: Date | null;
  locationSharedAt: Date | null;
  /** External message delivery is tracked separately from the appointment decision state. */
  delivery?: Partial<Record<DeliveryKind, DeliveryStatus>>;
  /** Time in force when the latest reschedule was requested. */
  previousAt?: Date | null;
  /** Time the Customer asked to move to; set only while a reschedule is pending. */
  requestedAt?: Date | null;
  /** Identifies one reschedule request so a button from an earlier request cannot decide it. */
  rescheduleToken?: string | null;
  stateBeforeReschedule?: "confirmed" | "location-shared" | null;
  /** Every reschedule decision, oldest first. */
  timeHistory?: Array<{ previousAt: Date; requestedAt: Date; decidedAt: Date; accepted: boolean }>;
  /** A pin the Property Agent sent, held until they confirm it (ticket 16). */
  pendingLocation?: { latitude: number; longitude: number; token: string } | null;
  /** The agent slot this viewing holds once confirmed; unique per bot, so only one viewing is confirmed per slot (#88). */
  heldSlot?: Date | null;
  /** Every minute of the 30-minute viewing window this confirmed viewing holds; unique per bot, so overlapping viewings cannot both be confirmed (#92). */
  heldMinutes?: Date[] | null;
  /** Set when the Customer's identity was removed (#71); the record stays as a decision record. */
  purgedAt?: Date;
};

/** Opaque CRM handoff references for a customer or agent, so their raw IDs never leave the app (#69). */
export type CrmRefDoc = { kind: "cust" | "agent"; key: string; ref: string; createdAt: Date };

export type AgentsStore = {
  db: Db;
  datasets: Collection<DatasetDoc>;
  rows: Collection<DatasetRowDoc>;
  bots: Collection<AgentBotDoc>;
  messages: Collection<AgentMessageDoc>;
  chatStates: Collection<AgentChatStateDoc>;
  listingDrafts: Collection<ListingDraftDoc>;
  appointments: Collection<AppointmentDoc>;
  takeovers: Collection<AgentTakeoverDoc>;
  crmRefs: Collection<CrmRefDoc>;
};

export function createAgentsStore(db: Db): AgentsStore {
  return {
    db,
    datasets: db.collection<DatasetDoc>("datasets"),
    rows: db.collection<DatasetRowDoc>("datasetRows"),
    bots: db.collection<AgentBotDoc>("agentBots"),
    messages: db.collection<AgentMessageDoc>("agentMessages"),
    chatStates: db.collection<AgentChatStateDoc>("agentChatStates"),
    listingDrafts: db.collection<ListingDraftDoc>("agentListingDrafts"),
    appointments: db.collection<AppointmentDoc>("appointments"),
    takeovers: db.collection<AgentTakeoverDoc>("agentTakeovers"),
    crmRefs: db.collection<CrmRefDoc>("crmRefs"),
  };
}

export async function ensureAgentsIndexes(store: AgentsStore): Promise<void> {
  await store.rows.createIndex({ datasetId: 1, index: 1 });
  await store.messages.createIndex({ botId: 1, chatId: 1, createdAt: -1 });
  await store.messages.createIndex({ botId: 1, createdAt: -1 });
  await store.chatStates.createIndex({ botId: 1, channel: 1, chatId: 1 }, { unique: true });
  await store.listingDrafts.createIndex({ botId: 1, agentId: 1 }, { unique: true });
  await store.takeovers.createIndex({ botId: 1, channel: 1, chatId: 1 }, { unique: true });
  await store.takeovers.createIndex({ state: 1, ackDueAt: 1 });
  await store.appointments.createIndex({ botId: 1, state: 1, createdAt: -1 });
  await store.appointments.createIndex({ scheduledFor: 1 });
  await store.crmRefs.createIndex({ kind: 1, key: 1 }, { unique: true });
  // #92: purge unsets the hold since #94, but a viewing purged while #90 was live kept heldSlot, so the unique index
  // below refused a confirm at that instant with no visible holder. Idempotent; once cleaned it matches nothing.
  await store.appointments.updateMany(
    { purgedAt: { $exists: true }, $or: [{ heldSlot: { $exists: true } }, { heldMinutes: { $exists: true } }] },
    { $unset: { heldSlot: "", heldMinutes: "" } },
  );
  // One confirmed viewing per Property Agent slot (#88). Keyed on heldSlot, which only confirmations made from now on set,
  // so older double-confirmed rows never block startup; the confirm path also checks state for those.
  await store.appointments.createIndex(
    { botId: 1, heldSlot: 1 },
    { unique: true, name: "agent_slot_hold_unique", partialFilterExpression: { heldSlot: { $type: "date" } } },
  );
  // #92: the whole 30-minute window, one entry per minute, so overlapping (not only identical) confirmations clash.
  await store.appointments.createIndex(
    { botId: 1, heldMinutes: 1 },
    { unique: true, name: "agent_slot_window_unique", partialFilterExpression: { heldMinutes: { $type: "date" } } },
  );
  const active = { "customer.channel": { $type: "string" }, state: { $in: ACTIVE_APPOINTMENT_STATES } } as const;
  const legacyDuplicate = await store.appointments.aggregate([
    { $match: active },
    { $group: { _id: { botId: "$botId", listingId: "$listingId", channel: "$customer.channel", chatId: "$customer.chatId", scheduledFor: "$scheduledFor" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).hasNext();
  if (legacyDuplicate) {
    throw new Error("Cannot enable appointment replay protection: duplicate legacy viewing requests exist in active states. Run the duplicate scan in the #31 worklog before restarting.");
  }
  await store.appointments.createIndex(
    { botId: 1, listingId: 1, "customer.channel": 1, "customer.chatId": 1, scheduledFor: 1 },
    { unique: true, partialFilterExpression: { "customer.channel": "sip" } },
  );
  await store.appointments.createIndex(
    { botId: 1, "customer.channel": 1, "customer.chatId": 1, listingId: 1, scheduledFor: 1 },
    { unique: true, name: "active_appointment_unique", partialFilterExpression: active },
  );
  await ensureOpenAppointmentIndex(store);
  await store.appointments.createIndex(
    { botId: 1, "customer.channel": 1, "customer.chatId": 1, listingId: 1, scheduledFor: 1, requestIds: 1 },
    { unique: true, name: "appointment_inbound_booking_unique", partialFilterExpression: { requestIds: { $type: "string" } } },
  );
  // Create the replacement first so existing replay identities stay protected during upgrades.
  const legacyReplayIndex = "appointment_inbound_request_unique";
  if (await store.appointments.indexExists(legacyReplayIndex)) {
    try {
      await store.appointments.dropIndex(legacyReplayIndex);
    } catch (error) {
      if (!(error instanceof MongoServerError && error.codeName === "IndexNotFound")) throw error;
    }
  }
}

/**
 * The same uniqueness as active_appointment_unique, also covering a viewing that waits on a reschedule decision (#76),
 * so a Customer cannot book that viewing's current time again. A new index name keeps existing indexes compatible.
 * Duplicates left by the earlier gap skip it with a warning rather than stop the server; booking still checks open states.
 */
export const OPEN_APPOINTMENT_INDEX = "open_appointment_unique";
async function ensureOpenAppointmentIndex(store: AgentsStore): Promise<void> {
  const open = { "customer.channel": { $type: "string" }, state: { $in: OPEN_APPOINTMENT_STATES } } as const;
  const key = { botId: 1, "customer.channel": 1, "customer.chatId": 1, listingId: 1, scheduledFor: 1 } as const;
  const duplicate = await store.appointments.aggregate([
    { $match: open },
    { $group: { _id: { botId: "$botId", listingId: "$listingId", channel: "$customer.channel", chatId: "$customer.chatId", scheduledFor: "$scheduledFor" }, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 1 },
  ]).hasNext();
  if (duplicate) {
    console.warn(`Skipping ${OPEN_APPOINTMENT_INDEX}: a Customer has the same viewing open twice, one of them waiting on a reschedule. Resolve it and restart (#76).`);
    return;
  }
  await store.appointments.createIndex(key, { unique: true, name: OPEN_APPOINTMENT_INDEX, partialFilterExpression: open });
}

/** A Listing as shown to customers: everything comes straight from the Dataset row. */
export type Listing = {
  id: string;
  location: string;
  unitType: string;
  price: number | null;
  priceText: string;
  payment: string;
  images: string[];
  data: Record<string, string>;
};

export const DEFAULT_PERSONA: Persona = { tone: "friendly and concise", language: "English", model: "", temperature: 0.3, maxResults: 3 };
