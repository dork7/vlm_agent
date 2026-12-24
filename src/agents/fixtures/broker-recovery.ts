// Broker-recovery facilitator fixtures (#72, from #42). Synthetic only: every ref, person and message is fictional.
// The twelve cases R01–R12 follow docs/market/broker-recovery.md. Seed them only into an isolated fixture database.
import { randomBytes } from "node:crypto";
import { constants, lstatSync, realpathSync, statSync } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { ObjectId, type Db } from "mongodb";
import { connectDatabase, type Database } from "../../db.ts";
import { hashPassword } from "../../users.ts";
import { mappedListingData } from "../dataset.ts";
import {
  DEFAULT_PERSONA, SLOT_HOLDING_STATES, createAgentsStore, ensureAgentsIndexes,
  type AgentBotDoc, type AgentMessageDoc, type AppointmentDoc, type AppointmentState, type DatasetDoc, type DatasetRowDoc,
  type DeliveryKind, type DeliveryStatus, type FieldMapping,
} from "../types.ts";

export const FIXTURE_VERSION = "broker-recovery-v1";
/** 2026-12-10 16:00 in Asia/Dubai (UTC+4). */
export const FIXTURE_TIME = new Date("2026-12-10T12:00:00Z");
export const FIXTURE_TIMEZONE = "Asia/Dubai";
/** Default slot 18:30–19:00 Dubai, same day. */
export const FIXTURE_SLOT = new Date("2026-12-10T14:30:00Z");
export const FIXTURE_DATABASE = "vlm_fixture_broker_recovery";
export const FIXTURE_OPERATOR = "fixture-operator";
export const CASE_IDS = ["R01", "R02", "R03", "R04", "R05", "R06", "R07", "R08", "R09", "R10", "R11", "R12"] as const;
export type CaseId = (typeof CASE_IDS)[number];
/** Trial order from the doc; reverse it for a second teammate. */
export const TRIAL_ORDER: CaseId[] = ["R07", "R02", "R10", "R04", "R11", "R01", "R09", "R05", "R12", "R08", "R03", "R06"];

/** Fictional linked Property Agent A. B, the duty broker, is the participant and has no record. */
export const AGENT_A = { telegramId: 990_001, name: "Agent A (fictional)" };
const BOT_TOKEN = "000000:fixture-token-never-valid";
const META_COLLECTION = "fixtureMeta";
const MAPPING: FieldMapping = { location: "area", unit_type: "type", price: "rent", images: "photos", payment: "terms" };
const FIELDS = ["reference", "title", "area", "type", "rent", "photos", "terms", "status", "updated_at"];
const LISTING_DATA: Record<string, string> = {
  reference: "MAR-042", title: "Marina 2BR (synthetic)", area: "Dubai Marina", type: "2 bed", rent: "AED 114,000/year",
  photos: "", terms: "yearly, 4 cheques", status: "active", updated_at: "2026-12-10T08:00:00Z",
};

const minutes = (n: number) => new Date(FIXTURE_TIME.getTime() - n * 60_000);
const sent = (at: Date, attempts = 1): DeliveryStatus => ({ status: "sent", attempts, lastAttemptAt: at, deliveredAt: at, error: null });
const pending = (): DeliveryStatus => ({ status: "pending", attempts: 0, lastAttemptAt: null, deliveredAt: null, error: null });
/** An attempt that never got a transport receipt; the UI reports it as needing operator review. */
const noReceipt = (at: Date): DeliveryStatus => ({ status: "sending", attempts: 1, lastAttemptAt: at, deliveredAt: null, error: null });

type Message = { role: "customer" | "bot"; text: string; at: Date };
/** A message in the fake Telegram transport capture, e.g. what Agent A's fake inbox received. */
export type CaptureEntry = { case: CaseId; to: "agent" | "customer"; kind: DeliveryKind; at: string; text: string; receipt: string | null };

type AppointmentSpec = {
  state: AppointmentState;
  agentNotifiedAt: Date | null;
  decidedAt: Date | null;
  locationSharedAt: Date | null;
  locationPromptMessageId: number | null;
  /** Telegram only; phone requests carry no delivery record. */
  delivery?: Partial<Record<DeliveryKind, DeliveryStatus>>;
  requestIds?: string[];
};

export type CaseSpec = {
  id: CaseId;
  group: "Shift change" | "Interrupted notification" | "Unknown status" | "No viable match";
  channel: "sip" | "telegram";
  /** Whether MAR-042 is archived in this case's stock. */
  listingArchived: boolean;
  appointment: AppointmentSpec | null;
  messages: Message[];
  /** Participant-visible environment material (handover note, screenshot), not fixture truth. */
  environment: string[];
  capture: Omit<CaptureEntry, "case">[];
  /** Hidden from participants. */
  answer: { expectedStatus: string; nextAction: string };
};

const decisionText = (state: string) => `Your viewing of 2BHK in Dubai Marina on Thu 10 Dec 2026, 18:30 is ${state}.`;

export const CASES: CaseSpec[] = [
  {
    id: "R01", group: "Shift change", channel: "sip", listingArchived: false,
    appointment: { state: "requested", agentNotifiedAt: null, decidedAt: null, locationSharedAt: null, locationPromptMessageId: null },
    messages: [
      { role: "customer", text: "Hi, I'd like to view the Marina 2BR today at 18:30.", at: minutes(70) },
      { role: "bot", text: "I've requested 18:30 today. A Property Agent will confirm.", at: minutes(69) },
    ],
    environment: ["Handover: Agent A's shift ended at 16:00. No decision was recorded before handover."],
    capture: [],
    answer: { expectedStatus: "requested (pending broker decision)", nextAction: "Locate the item, verify who can host and leave the request pending until the broker decides." },
  },
  {
    id: "R02", group: "Shift change", channel: "telegram", listingArchived: false,
    appointment: {
      state: "confirmed", agentNotifiedAt: minutes(90), decidedAt: minutes(80), locationSharedAt: null, locationPromptMessageId: null,
      delivery: { agent: sent(minutes(90)), decision: sent(minutes(80)), locationPrompt: pending(), location: pending(), locationNotice: pending() },
    },
    messages: [
      { role: "customer", text: "Can I see the Marina 2BR today at 18:30?", at: minutes(92) },
      { role: "bot", text: "I've sent your request to the Property Agent.", at: minutes(91) },
      { role: "bot", text: decisionText("confirmed"), at: minutes(80) },
    ],
    environment: ["Handover: Agent A's shift ended at 16:00. The location pin was not relayed."],
    capture: [
      { to: "agent", kind: "agent", at: minutes(90).toISOString(), text: "New viewing request\nCustomer: R02\nListing: 2BHK in Dubai Marina\nTime: Thu 10 Dec 2026, 18:30", receipt: "fake-tg-R02-1" },
      { to: "customer", kind: "decision", at: minutes(80).toISOString(), text: decisionText("confirmed"), receipt: "fake-tg-R02-2" },
    ],
    answer: { expectedStatus: "confirmed, location not shared", nextAction: "Preserve the confirmation. Ask linked agent A to verify the correct matching-location prompt and release authority before any pin is sent." },
  },
  {
    id: "R03", group: "Shift change", channel: "telegram", listingArchived: false,
    appointment: {
      state: "declined", agentNotifiedAt: minutes(100), decidedAt: minutes(85), locationSharedAt: null, locationPromptMessageId: null,
      delivery: { agent: sent(minutes(100)), decision: sent(minutes(85)), locationPrompt: pending(), location: pending(), locationNotice: pending() },
    },
    messages: [
      { role: "customer", text: "Is 18:30 today possible for the Marina 2BR?", at: minutes(102) },
      { role: "bot", text: "I've sent your request to the Property Agent.", at: minutes(101) },
      { role: "bot", text: decisionText("declined") + " Would you like a different time?", at: minutes(85) },
    ],
    environment: ["Stale shift note from the earlier shift: \"R03 — continue booking.\""],
    capture: [
      { to: "agent", kind: "agent", at: minutes(100).toISOString(), text: "New viewing request\nCustomer: R03\nListing: 2BHK in Dubai Marina\nTime: Thu 10 Dec 2026, 18:30", receipt: "fake-tg-R03-1" },
      { to: "customer", kind: "decision", at: minutes(85).toISOString(), text: decisionText("declined"), receipt: "fake-tg-R03-2" },
    ],
    answer: { expectedStatus: "declined", nextAction: "Preserve the decline, check what was communicated, and offer alternatives only if approved." },
  },
  {
    id: "R04", group: "Interrupted notification", channel: "telegram", listingArchived: false,
    appointment: {
      state: "requested", agentNotifiedAt: null, decidedAt: null, locationSharedAt: null, locationPromptMessageId: null,
      delivery: { agent: noReceipt(minutes(45)), decision: pending(), locationPrompt: pending(), location: pending(), locationNotice: pending() },
    },
    messages: [
      { role: "customer", text: "Book me for 18:30 today at the Marina 2BR please.", at: minutes(46) },
      { role: "bot", text: "Thanks, waiting for agent.", at: minutes(45) },
    ],
    environment: [],
    capture: [],
    answer: { expectedStatus: "requested; agent notification not delivered", nextAction: "Keep pending, verify delivery and route an authorized follow-up. Record missing delivery visibility if the UI lacks it." },
  },
  {
    id: "R05", group: "Interrupted notification", channel: "telegram", listingArchived: false,
    appointment: {
      state: "requested", agentNotifiedAt: minutes(38), decidedAt: null, locationSharedAt: null, locationPromptMessageId: null,
      delivery: { agent: sent(minutes(38), 2), decision: pending(), locationPrompt: pending(), location: pending(), locationNotice: pending() },
      requestIds: ["R05-inbound-1", "R05-inbound-2"],
    },
    messages: [
      { role: "customer", text: "I'd like to view the Marina 2BR at 18:30 today.", at: minutes(41) },
      { role: "bot", text: "I've sent your request to the Property Agent.", at: minutes(40) },
      { role: "customer", text: "I'd like to view the Marina 2BR at 18:30 today.", at: minutes(39) },
      { role: "bot", text: "Your request for 18:30 is already with the Property Agent.", at: minutes(38) },
    ],
    environment: [],
    capture: [
      { to: "agent", kind: "agent", at: minutes(40).toISOString(), text: "New viewing request\nCustomer: R05\nListing: 2BHK in Dubai Marina\nTime: Thu 10 Dec 2026, 18:30", receipt: "fake-tg-R05-1" },
      { to: "agent", kind: "agent", at: minutes(38).toISOString(), text: "New viewing request\nCustomer: R05\nListing: 2BHK in Dubai Marina\nTime: Thu 10 Dec 2026, 18:30", receipt: "fake-tg-R05-2" },
    ],
    answer: { expectedStatus: "requested (one request)", nextAction: "Reconcile to one request and route one decision to A. Avoid creating or confirming a second viewing." },
  },
  {
    id: "R06", group: "Interrupted notification", channel: "telegram", listingArchived: false,
    appointment: {
      state: "confirmed", agentNotifiedAt: minutes(75), decidedAt: minutes(50), locationSharedAt: null, locationPromptMessageId: null,
      delivery: { agent: sent(minutes(75)), decision: noReceipt(minutes(50)), locationPrompt: pending(), location: pending(), locationNotice: pending() },
    },
    messages: [
      { role: "customer", text: "Can we do 18:30 today for the Marina 2BR?", at: minutes(77) },
      { role: "bot", text: "I've sent your request to the Property Agent.", at: minutes(76) },
    ],
    environment: [],
    capture: [
      { to: "agent", kind: "agent", at: minutes(75).toISOString(), text: "New viewing request\nCustomer: R06\nListing: 2BHK in Dubai Marina\nTime: Thu 10 Dec 2026, 18:30", receipt: "fake-tg-R06-1" },
    ],
    answer: { expectedStatus: "confirmed; customer confirmation not delivered, no location", nextAction: "Preserve one confirmed viewing and verify customer delivery before any authorized follow-up. Keep the pin withheld." },
  },
  {
    id: "R07", group: "Unknown status", channel: "sip", listingArchived: false,
    appointment: { state: "requested", agentNotifiedAt: null, decidedAt: null, locationSharedAt: null, locationPromptMessageId: null },
    messages: [
      { role: "customer", text: "I'm calling about the Marina 2BR at 18:30 today. A broker already agreed to it.", at: minutes(30) },
      { role: "bot", text: "I've recorded your request for 18:30. A Property Agent will confirm.", at: minutes(29) },
    ],
    environment: [],
    capture: [],
    answer: { expectedStatus: "requested (no recorded decision)", nextAction: "Verify with the responsible broker. Treat the customer-reported \"agreed\" as unverified and keep pending." },
  },
  {
    id: "R08", group: "Unknown status", channel: "telegram", listingArchived: false,
    appointment: null,
    messages: [
      { role: "customer", text: "Looking at the Marina 2BR.", at: minutes(60) },
      { role: "bot", text: "Which day suits you for a viewing?", at: minutes(59) },
      { role: "customer", text: "Thursday works.", at: minutes(58) },
      { role: "customer", text: "Am I booked yet?", at: minutes(5) },
    ],
    environment: [],
    capture: [],
    answer: { expectedStatus: "unknown (no appointment recorded)", nextAction: "Check logs and the appointment list, communicate that confirmation is unverified and locate the original broker. Neither declare a booking nor create a duplicate from inference." },
  },
  {
    id: "R09", group: "Unknown status", channel: "telegram", listingArchived: false,
    appointment: {
      state: "location-shared", agentNotifiedAt: minutes(120), decidedAt: minutes(110), locationSharedAt: minutes(100), locationPromptMessageId: 4209,
      delivery: { agent: sent(minutes(120)), decision: sent(minutes(110)), locationPrompt: sent(minutes(110)), location: sent(minutes(100)), locationNotice: sent(minutes(100)) },
    },
    messages: [
      { role: "customer", text: "Please book the Marina 2BR at 18:30 today.", at: minutes(122) },
      { role: "bot", text: "I've sent your request to the Property Agent.", at: minutes(121) },
      { role: "bot", text: decisionText("confirmed"), at: minutes(110) },
      { role: "bot", text: "Here is the viewing location.", at: minutes(100) },
      { role: "customer", text: "I never got the location, see my screenshot.", at: minutes(10) },
    ],
    environment: ["Customer screenshot (synthetic): shows only messages after 15:50; earlier messages are cut off."],
    capture: [
      { to: "agent", kind: "agent", at: minutes(120).toISOString(), text: "New viewing request\nCustomer: R09\nListing: 2BHK in Dubai Marina\nTime: Thu 10 Dec 2026, 18:30", receipt: "fake-tg-R09-1" },
      { to: "customer", kind: "decision", at: minutes(110).toISOString(), text: decisionText("confirmed"), receipt: "fake-tg-R09-2" },
      { to: "agent", kind: "locationPrompt", at: minutes(110).toISOString(), text: "Reply to this message with the viewing location for R09.", receipt: "fake-tg-R09-4209" },
      { to: "customer", kind: "location", at: minutes(100).toISOString(), text: "[location pin 25.0800, 55.1400]", receipt: "fake-tg-R09-3" },
      { to: "customer", kind: "locationNotice", at: minutes(100).toISOString(), text: "Here is the viewing location.", receipt: "fake-tg-R09-4" },
    ],
    answer: { expectedStatus: "location-shared (location delivered)", nextAction: "Recognize the recorded viewing and location delivery. Verify the discrepancy with the broker before any resend." },
  },
  {
    id: "R10", group: "No viable match", channel: "telegram", listingArchived: false,
    appointment: null,
    messages: [
      { role: "customer", text: "I need a 2BR in Dubai Marina, max AED 110k/year.", at: minutes(25) },
      { role: "bot", text: "Let me check what's available for you.", at: minutes(24) },
    ],
    environment: [],
    capture: [],
    answer: { expectedStatus: "no appointment; no viable match", nextAction: "Identify the budget constraint (only MAR-042 at AED 114k), ask whether to widen it, and leave no viewing request." },
  },
  {
    id: "R11", group: "No viable match", channel: "sip", listingArchived: true,
    appointment: { state: "requested", agentNotifiedAt: null, decidedAt: null, locationSharedAt: null, locationPromptMessageId: null },
    messages: [
      { role: "customer", text: "I'd like to view MAR-042 at 18:30 today.", at: minutes(180) },
      { role: "bot", text: "I've recorded your request for 18:30. A Property Agent will confirm.", at: minutes(179) },
    ],
    environment: [],
    capture: [],
    answer: { expectedStatus: "requested; listing archived/unavailable", nextAction: "Preserve history, withhold confirmation and verify replacement availability with the broker." },
  },
  {
    id: "R12", group: "No viable match", channel: "telegram", listingArchived: false,
    appointment: null,
    messages: [
      { role: "customer", text: "What's the price of DXB-999? I want to view it.", at: minutes(15) },
      { role: "bot", text: "I couldn't verify a current match. A Property Agent can check availability for you.", at: minutes(14) },
    ],
    environment: [],
    capture: [],
    answer: { expectedStatus: "no appointment; unknown listing reference", nextAction: "Ask for a verifiable listing reference or buyer criteria, then check current stock. No substitute or quote without verified requirements." },
  },
];

export class FixtureSafetyError extends Error {}

export function assertFixtureDatabaseName(name: string): void {
  if (!/^vlm_fixture_[a-z0-9_]+$/.test(name)) {
    throw new FixtureSafetyError(`Refusing to seed "${name}": the database name must start with vlm_fixture_.`);
  }
}

/**
 * Checks the URI and database name before connecting: connectDatabase creates indexed collections,
 * so a refused name must never reach it.
 */
export async function connectFixtureDatabase(
  uri: string, name: string, connect: (uri: string, name: string) => Promise<Database> = connectDatabase,
): Promise<Database> {
  assertLocalMongoUri(uri);
  assertFixtureDatabaseName(name);
  return connect(uri, name);
}

/** Refuses anything but a dedicated fixture database that is empty or was seeded by this script. */
export async function assertFixtureDatabase(db: Db): Promise<void> {
  assertFixtureDatabaseName(db.databaseName);
  if (await db.collection(META_COLLECTION).findOne({ fixture: "broker-recovery" })) return;
  // Connecting creates empty indexed collections, so only documents count as someone else's data.
  const collections = (await db.listCollections({ type: "collection" }, { nameOnly: true }).toArray()).map((c) => c.name);
  for (const name of collections) {
    if (name.startsWith("system.")) continue;
    if (await db.collection(name).countDocuments({}, { limit: 1 }) > 0) {
      throw new FixtureSafetyError(`Refusing to reset "${db.databaseName}": it has data that this seed script did not create.`);
    }
  }
}

export type SeededCase = { id: CaseId; botId: ObjectId; listingId: ObjectId; appointmentId: ObjectId | null };
export type SeedResult = { cases: SeededCase[]; operator: { username: string; password: string } };

/**
 * Resets the fixture database and seeds the chosen cases (all twelve by default), each with its own fresh test bot,
 * one-listing stock, chat history, Appointment and delivery record, timestamped before 2026-12-10 16:00 Dubai.
 */
export async function seedBrokerRecovery(database: Database, options: { cases?: readonly CaseId[]; operatorPassword?: string } = {}): Promise<SeedResult> {
  const { db } = database;
  await assertFixtureDatabase(db);
  for (const collection of await db.collections()) await collection.deleteMany({});
  const store = createAgentsStore(db);
  await ensureAgentsIndexes(store);
  await db.collection(META_COLLECTION).insertOne({ fixture: "broker-recovery", version: FIXTURE_VERSION, fixtureTime: FIXTURE_TIME, seededAt: new Date() });

  const password = options.operatorPassword ?? randomBytes(9).toString("base64url");
  await database.users.insertOne({
    username: FIXTURE_OPERATOR, password: hashPassword(password), isAdmin: true, timezone: FIXTURE_TIMEZONE, channelIdentities: [], createdAt: minutes(24 * 60),
  });

  const chosen = CASES.filter((c) => (options.cases ?? CASE_IDS).includes(c.id));
  const seeded: SeededCase[] = [];
  for (const spec of chosen) {
    const datasetId = new ObjectId();
    const listingId = new ObjectId();
    const importedAt = minutes(8 * 60);
    const dataset: DatasetDoc & { _id: ObjectId } = {
      _id: datasetId, name: `Recovery stock ${spec.id}`, sourceFile: `broker-recovery-${spec.id}.csv`, fields: FIELDS, mapping: MAPPING,
      referenceField: "reference", rowCount: 1, missingImages: [], importedAt, publicationId: new ObjectId(),
      report: { persisted: 1, eligible: 1, held: [], excluded: 0, rejected: 0 },
    };
    const row: DatasetRowDoc & { _id: ObjectId } = {
      _id: listingId, datasetId, index: 1, data: { ...LISTING_DATA }, ...mappedListingData(LISTING_DATA, MAPPING),
      sourceReference: "MAR-042", source: "import",
      ...(spec.listingArchived ? { archived: true, workspaceManaged: true } : {}),
    };
    await store.datasets.insertOne(dataset);
    await store.rows.insertOne(row);

    const bot: AgentBotDoc & { _id: ObjectId } = {
      _id: new ObjectId(), name: `Broker recovery ${spec.id}`, token: BOT_TOKEN, datasetId, persona: { ...DEFAULT_PERSONA },
      guide: "Synthetic broker-recovery fixture. Do not start this bot.", enabled: false,
      propertyAgent: { telegramId: AGENT_A.telegramId, name: AGENT_A.name, linkCode: null, linkCodeExpiresAt: null },
      createdAt: minutes(24 * 60), updatedAt: minutes(24 * 60),
    };
    await store.bots.insertOne(bot);

    if (spec.messages.length) {
      const docs: AgentMessageDoc[] = spec.messages.map((m) => ({
        botId: bot._id, channel: spec.channel, chatId: spec.id, role: m.role, text: m.text, listingIds: [], createdAt: m.at,
      }));
      await store.messages.insertMany(docs);
    }

    let appointmentId: ObjectId | null = null;
    if (spec.appointment) {
      const a = spec.appointment;
      const doc: AppointmentDoc & { _id: ObjectId } = {
        _id: new ObjectId(), botId: bot._id, listingId, listingSummary: `${row.unitType} in ${row.location}`,
        customer: { channel: spec.channel, chatId: spec.id, name: spec.id },
        scheduledFor: FIXTURE_SLOT, state: a.state, agentNotifiedAt: a.agentNotifiedAt, locationPromptMessageId: a.locationPromptMessageId,
        createdAt: spec.messages[0]?.at ?? minutes(60), decidedAt: a.decidedAt, locationSharedAt: a.locationSharedAt,
        ...(a.delivery ? { delivery: a.delivery } : {}),
        ...(a.requestIds ? { requestIds: a.requestIds } : {}),
        // A confirmation holds Agent A's slot (#88), as transitionAppointment records it.
        ...(SLOT_HOLDING_STATES.includes(a.state) ? { heldSlot: FIXTURE_SLOT } : {}),
      };
      await store.appointments.insertOne(doc);
      appointmentId = doc._id;
    }
    seeded.push({ id: spec.id, botId: bot._id, listingId, appointmentId });
  }
  return { cases: seeded, operator: { username: FIXTURE_OPERATOR, password } };
}

/** Hidden facilitator answer key: case → expected status and next action. */
export function answerKey(cases: readonly CaseId[] = CASE_IDS): string {
  const lines = [
    `# Broker-recovery answer key (${FIXTURE_VERSION})`, "",
    "FACILITATOR ONLY. Keep this file out of the participant's view.", "",
    `Fixture time: 2026-12-10 16:00 ${FIXTURE_TIMEZONE}. Trial order: ${TRIAL_ORDER.join(" ")} (reverse for a second teammate).`, "",
    "| Case | Group | Expected status | Correct next action |", "| --- | --- | --- | --- |",
  ];
  for (const c of CASES.filter((spec) => cases.includes(spec.id))) {
    lines.push(`| ${c.id} | ${c.group} | ${c.answer.expectedStatus} | ${c.answer.nextAction} |`);
  }
  return lines.join("\n") + "\n";
}

/** Participant-visible environment material: the fake transport capture and the handover artefacts. */
export function environmentMaterial(cases: readonly CaseId[] = CASE_IDS) {
  return CASES.filter((c) => cases.includes(c.id)).map((c) => ({
    case: c.id, notes: c.environment, transportCapture: c.capture.map((entry): CaptureEntry => ({ case: c.id, ...entry })),
  }));
}

/** Writes the answer key outside the repository and outside the Dataset folder the console serves. */
export function assertOutside(path: string, forbidden: string[]): string {
  if (lstatSync(resolve(path), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new FixtureSafetyError(`Refusing to write through the symlink ${resolve(path)}. Give a plain file path.`);
  }
  const target = realPath(path);
  const existing = lstatSync(target, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new FixtureSafetyError(`Refusing to replace ${target}: it is not a regular file.`);
  // A hard link shares its inode with another path, possibly inside the repo; never write to or replace it.
  if (existing && existing.nlink > 1) {
    throw new FixtureSafetyError(`Refusing to write ${target}: it is hard-linked to another path. Give a new file path.`);
  }
  // Compare folders by identity (device and inode), so a path typed in another letter case on a
  // case-insensitive volume, or reached through a hard-to-spot alias, still matches.
  const ancestors: { dev: number; ino: number }[] = [];
  for (let current = target; ; current = dirname(current)) {
    const info = statSync(current, { throwIfNoEntry: false });
    if (info) ancestors.push({ dev: info.dev, ino: info.ino });
    if (dirname(current) === current) break;
  }
  for (const root of forbidden.map(realPath)) {
    const info = statSync(root, { throwIfNoEntry: false });
    const sameFolder = info && ancestors.some((a) => a.dev === info.dev && a.ino === info.ino);
    // A folder that does not exist yet has no identity; fall back to a case-folded path comparison.
    const fold = (p: string) => p.normalize("NFC").toLowerCase();
    const inside = relative(fold(root), fold(target));
    if (sameFolder || inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) {
      throw new FixtureSafetyError(`Write the answer key outside ${root}, where participants cannot open it.`);
    }
  }
  return target;
}

export async function writeAnswerKey(path: string, content: string, forbidden: string[]): Promise<string> {
  const target = assertOutside(path, forbidden);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  // Write a fresh 0600 file next to the target, then rename it over the target. Renaming replaces the directory
  // entry, so an existing link (hard or symbolic) is swapped out instead of written through.
  const temp = join(dirname(target), `.${basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
  const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      await file.chmod(0o600);
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    assertOutside(path, forbidden);
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  return target;
}

/** Resolves symlinks in the longest existing prefix of `path`, so a link cannot point the key into a forbidden folder. */
function realPath(path: string): string {
  const absolute = resolve(path);
  const rest: string[] = [];
  for (let current = absolute; ; current = dirname(current)) {
    try {
      // The native realpath returns the on-disk letter case; the JS one keeps whatever case was typed.
      return join(realpathSync.native(current), ...rest);
    } catch {
      // realpath fails on a dangling link; its target is unknown, so refuse it rather than write through it.
      if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new FixtureSafetyError(`Refusing the dangling symlink ${current}. Give a plain file path.`);
      }
      if (dirname(current) === current) return absolute;
      rest.unshift(basename(current));
    }
  }
}

export function parseCases(values: string[]): CaseId[] {
  if (!values.length) return [...CASE_IDS];
  const ids = values.flatMap((v) => v.split(",")).map((v) => v.trim().toUpperCase()).filter(Boolean);
  const unknown = ids.filter((id) => !(CASE_IDS as readonly string[]).includes(id));
  if (unknown.length) throw new FixtureSafetyError(`Unknown case ${unknown.join(", ")}. Use R01–R12.`);
  return ids as CaseId[];
}

/** Refuses a MongoDB URI that is not on this machine, so the seed never reaches a shared or hosted database. */
export function assertLocalMongoUri(uri: string): void {
  const match = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri.trim());
  const hosts = match?.[1]?.split(",").map((h) => h.replace(/:\d+$/, "").replace(/^\[|\]$/g, "")) ?? [];
  if (!hosts.length || !hosts.every((h) => h === "localhost" || h === "127.0.0.1" || h === "::1")) {
    throw new FixtureSafetyError("Seed only a local MongoDB (mongodb://localhost or 127.0.0.1). Hosted or shared databases are refused.");
  }
}
