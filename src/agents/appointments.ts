import { randomBytes } from "node:crypto";
import { ObjectId, type Filter } from "mongodb";
import { instantToWallClock, wallClockToInstant } from "../time.ts";
import { currentListing, listingFreshness } from "./dataset.ts";
import { DEFAULT_VIEWING_MINUTES } from "./ics.ts";
import { SLOT_HOLDING_STATES, type AgentsStore, type AppointmentDoc, type AppointmentState, type DeliveryStatus } from "./types.ts";

/** The only moves an Appointment can make; nothing else, and nobody but the Property Agent, advances it past "requested". */
const TRANSITIONS: Record<AppointmentState, AppointmentState[]> = {
  requested: ["confirmed", "declined"],
  confirmed: ["location-shared"],
  declined: [],
  "location-shared": [],
  // Entered and left only through requestReschedule and decideReschedule.
  "reschedule-requested": [],
};

export type Transition = { ok: true; appointment: AppointmentDoc & { _id: ObjectId } } | { ok: false; reason: "not-found" | "invalid" | "conflict" | "slot-taken"; current?: AppointmentState };

const RESCHEDULABLE = ["confirmed", "location-shared"] as const;
const pendingDelivery = (): DeliveryStatus => ({ status: "pending", attempts: 0, lastAttemptAt: null, deliveredAt: null, error: null });
const isDuplicateKey = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === 11000;
/** A duplicate key on the agent slot index rather than the Customer's own active-viewing index. */
const isSlotClash = (error: unknown) => isDuplicateKey(error) && typeof error === "object" && error !== null && "keyPattern" in error
  && !!error.keyPattern && typeof error.keyPattern === "object" && ("heldSlot" in error.keyPattern || "heldMinutes" in error.keyPattern);

const MINUTE = 60_000;
const WINDOW = DEFAULT_VIEWING_MINUTES * MINUTE;

/**
 * Every minute a viewing starting at `at` occupies, as instants (#92). Two overlapping viewings always share one,
 * so a unique index on these settles races between overlapping times, not only identical ones.
 */
export function heldMinutes(at: Date): Date[] {
  const first = Math.floor(at.getTime() / MINUTE);
  const last = Math.ceil((at.getTime() + WINDOW) / MINUTE) - 1;
  return Array.from({ length: last - first + 1 }, (_, i) => new Date((first + i) * MINUTE));
}

/** The hold fields a viewing confirmed at `at` carries. */
const holdAt = (at: Date) => ({ heldSlot: at, heldMinutes: heldMinutes(at) });

/**
 * Viewings of this bot's Property Agent whose 30-minute window overlaps one starting at `at` (#88, #92).
 * Counts rows by state, so viewings confirmed before #88 without a hold still count; purged viewings do not.
 */
export function slotHolderFilter(botId: ObjectId, at: Date, except?: ObjectId): Filter<AppointmentDoc> {
  return {
    botId,
    scheduledFor: { $gt: new Date(at.getTime() - WINDOW), $lt: new Date(at.getTime() + WINDOW) },
    state: { $in: SLOT_HOLDING_STATES },
    purgedAt: { $exists: false },
    ...(except ? { _id: { $ne: except } } : {}),
  };
}

/** True when another viewing of this bot's Property Agent already holds time overlapping a viewing at `at`. */
export async function agentSlotTaken(store: AgentsStore, botId: ObjectId, at: Date, except?: ObjectId): Promise<boolean> {
  return await store.appointments.findOne(slotHolderFilter(botId, at, except), { projection: { _id: 1 } }) !== null;
}

export async function currentListingIds(
  store: AgentsStore,
  appointments: Pick<AppointmentDoc, "listingId">[],
  listingMaxAgeDays: number | undefined,
  at: Date,
) {
  const ids = [...new Map(appointments.map(({ listingId }) => [String(listingId), listingId])).values()];
  const rows = ids.length ? await store.rows.find(
    { _id: { $in: ids }, ...currentListing(listingFreshness(listingMaxAgeDays, at)) },
    { projection: { _id: 1 } },
  ).toArray() : [];
  return new Set(rows.map(({ _id }) => String(_id)));
}

/** Moves an Appointment to `to` if the state machine allows it from its current state; a repeat or invalid move changes nothing. */
export async function transitionAppointment(
  store: AgentsStore,
  id: ObjectId,
  to: AppointmentState,
  extra: Partial<AppointmentDoc> = {},
  now: () => Date = () => new Date(),
): Promise<Transition> {
  const from = (Object.keys(TRANSITIONS) as AppointmentState[]).filter((s) => TRANSITIONS[s].includes(to));
  // Confirming takes the Property Agent's slot: refuse while another viewing holds it (#88).
  let hold: { scheduledFor: Date; heldSlot: Date; heldMinutes: Date[] } | Record<string, never> = {};
  if (to === "confirmed") {
    const current = await store.appointments.findOne({ _id: id });
    if (!current) return { ok: false, reason: "not-found" };
    if (!from.includes(current.state)) return { ok: false, reason: "invalid", current: current.state };
    if (await agentSlotTaken(store, current.botId, current.scheduledFor, id)) return { ok: false, reason: "slot-taken", current: current.state };
    hold = { scheduledFor: current.scheduledFor, ...holdAt(current.scheduledFor) };
  }
  let moved;
  try {
    moved = await store.appointments.findOneAndUpdate(
      {
        _id: id, state: { $in: from },
        ...("scheduledFor" in hold ? { scheduledFor: hold.scheduledFor } : {}),
        ...(to === "location-shared" ? {
          $or: [{ "customer.channel": { $ne: "telegram" } }, { "delivery.location.status": "sent" }],
        } : {}),
      },
      { $set: { state: to, ...(to === "location-shared" ? { locationSharedAt: now() } : { decidedAt: now() }), ...("heldSlot" in hold ? { heldSlot: hold.heldSlot, heldMinutes: hold.heldMinutes } : {}), ...extra } },
      { returnDocument: "after" },
    );
  } catch (error) {
    // A concurrent confirmation took the same slot first.
    if (!isSlotClash(error)) throw error;
    const current = await store.appointments.findOne({ _id: id });
    return { ok: false, reason: "slot-taken", current: current?.state };
  }
  if (moved) return { ok: true, appointment: moved as AppointmentDoc & { _id: ObjectId } };
  const current = await store.appointments.findOne({ _id: id });
  return current ? { ok: false, reason: "invalid", current: current.state } : { ok: false, reason: "not-found" };
}

/**
 * Asks to move a confirmed viewing. The Appointment keeps its identity, listing and current time; it only
 * records the requested time until the Property Agent decides, so it never shows as confirmed at the new time early.
 */
export async function requestReschedule(store: AgentsStore, id: ObjectId, at: Date): Promise<Transition> {
  const current = await store.appointments.findOne({ _id: id });
  if (!current) return { ok: false, reason: "not-found" };
  if (current.state !== "confirmed" && current.state !== "location-shared") return { ok: false, reason: "invalid", current: current.state };
  if (current.scheduledFor.getTime() === at.getTime()) return { ok: false, reason: "invalid", current: current.state };
  const moved = await store.appointments.findOneAndUpdate(
    { _id: id, state: current.state },
    { $set: {
      state: "reschedule-requested", previousAt: current.scheduledFor, requestedAt: at,
      rescheduleToken: randomBytes(6).toString("hex"), stateBeforeReschedule: current.state,
      "delivery.reschedule": pendingDelivery(), "delivery.rescheduleDecision": pendingDelivery(),
    } },
    { returnDocument: "after" },
  );
  return moved ? { ok: true, appointment: moved } : { ok: false, reason: "invalid", current: current.state };
}

/** The Property Agent's answer to a reschedule: accept moves to the requested time, decline keeps the old one. Either way the earlier state returns. */
export async function decideReschedule(store: AgentsStore, id: ObjectId, token: string, accept: boolean, now: () => Date = () => new Date()): Promise<Transition> {
  const current = await store.appointments.findOne({ _id: id });
  if (!current) return { ok: false, reason: "not-found" };
  if (current.state !== "reschedule-requested" || current.rescheduleToken !== token || !current.previousAt || !current.requestedAt) {
    return { ok: false, reason: "invalid", current: current.state };
  }
  if (accept && await agentSlotTaken(store, current.botId, current.requestedAt, id)) return { ok: false, reason: "slot-taken", current: current.state };
  const decidedAt = now();
  const restored = RESCHEDULABLE.find((state) => state === current.stateBeforeReschedule) ?? "confirmed";
  try {
    const moved = await store.appointments.findOneAndUpdate(
      { _id: id, state: "reschedule-requested", rescheduleToken: token },
      {
        $set: {
          state: restored, scheduledFor: accept ? current.requestedAt : current.scheduledFor, requestedAt: null, rescheduleToken: null, stateBeforeReschedule: null,
          ...(accept ? holdAt(current.requestedAt) : {}),
        },
        $push: { timeHistory: { previousAt: current.previousAt, requestedAt: current.requestedAt, decidedAt, accepted: accept } },
      },
      { returnDocument: "after" },
    );
    if (moved) return { ok: true, appointment: moved };
  } catch (error) {
    if (isSlotClash(error)) return { ok: false, reason: "slot-taken", current: current.state };
    // Another open viewing of the same Listing for this Customer already holds the requested time.
    if (isDuplicateKey(error)) return { ok: false, reason: "conflict", current: current.state };
    throw error;
  }
  const after = await store.appointments.findOne({ _id: id });
  return after ? { ok: false, reason: "invalid", current: after.state } : { ok: false, reason: "not-found" };
}

/** Resolves a date and time on the bot's wall clock so past Appointments can also be looked up. */
export function parseViewingTime(date: string, time: string, timezone: string): Date | { error: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return { error: "date must be YYYY-MM-DD and time must be HH:MM (24-hour)." };
  }
  const [h, m] = time.split(":").map(Number) as [number, number];
  const [y, mo, d] = date.split("-").map(Number) as [number, number, number];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (h > 23 || m > 59 || check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return { error: "That is not a real date or time." };
  }
  const at = wallClockToInstant(date, time, timezone);
  if (Number.isNaN(at.getTime())) return { error: "That is not a real date or time." };
  const displayed = instantToWallClock(at, timezone);
  if (displayed.date !== date || displayed.time !== time) return { error: "The clocks skip that time. Ask for a different time." };
  return at;
}

export function describeAppointment(a: Pick<AppointmentDoc, "listingSummary" | "scheduledFor" | "customer">, timezone: string, format: (d: Date, tz: string) => string): string {
  return `${a.listingSummary} on ${format(a.scheduledFor, timezone)}`;
}
