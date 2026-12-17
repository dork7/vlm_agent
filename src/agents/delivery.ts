import type { Filter, ObjectId } from "mongodb";
import type { AgentsStore, AppointmentDoc, AppointmentState, DeliveryKind, DeliveryStatus } from "./types.ts";

// grammY's default API timeout is 500 seconds. Give the response and final DB write time to finish.
const REVIEW_AFTER_MS = 15 * 60_000;
const reviewCutoff = (at: Date) => new Date(at.getTime() - REVIEW_AFTER_MS);

const DELIVERY_STATES: Record<DeliveryKind, AppointmentState[]> = {
  agent: ["requested"],
  decision: ["confirmed", "declined", "location-shared"],
  locationPrompt: ["confirmed"],
  location: ["confirmed"],
  locationNotice: ["location-shared"],
  reschedule: ["reschedule-requested"],
  rescheduleDecision: ["confirmed", "location-shared"],
};

export function deliveryStatus(delivery: DeliveryStatus | undefined, at: Date = new Date()): DeliveryStatus["status"] | undefined {
  return delivery?.status === "sending" && (!delivery.lastAttemptAt || delivery.lastAttemptAt <= reviewCutoff(at))
    ? "needs-review"
    : delivery?.status;
}

export async function startDelivery(store: AgentsStore, id: ObjectId, kind: DeliveryKind, now: () => Date): Promise<number | undefined> {
  const path = "delivery." + kind;
  const result = await store.appointments.findOneAndUpdate({
    _id: id, "customer.channel": "telegram", state: { $in: DELIVERY_STATES[kind] },
    ...(kind === "agent" ? { agentNotifiedAt: null } : {}),
    [path + ".status"]: { $in: [null, "pending", "failed"] },
  }, {
    $set: { [path + ".status"]: "sending", [path + ".lastAttemptAt"]: now(), [path + ".deliveredAt"]: null, [path + ".error"]: null },
    $inc: { [path + ".attempts"]: 1 },
  }, { returnDocument: "after" });
  return result?.delivery?.[kind]?.attempts;
}

type Outcome = "sent" | "failed" | "needs-review";
type DeliveryEvidence = Pick<Partial<AppointmentDoc>, "agentNotifiedAt" | "locationPromptMessageId">;

function resultFields(kind: DeliveryKind, status: Outcome, at: Date, error: string | null, evidence: DeliveryEvidence) {
  const path = "delivery." + kind;
  return { [path + ".status"]: status, [path + ".deliveredAt"]: status === "sent" ? at : null, [path + ".error"]: error, ...evidence };
}

export async function finishDelivery(
  store: AgentsStore, id: ObjectId, kind: DeliveryKind, attempt: number, status: Outcome, now: () => Date,
  error: string | null = null, evidence: DeliveryEvidence = {},
): Promise<boolean> {
  const path = "delivery." + kind;
  const result = await store.appointments.updateOne({ _id: id, [path + ".status"]: "sending", [path + ".attempts"]: attempt }, {
    $set: resultFields(kind, status, now(), error, evidence),
  });
  return result.modifiedCount === 1;
}

export function canRetryNotice(appointment: AppointmentDoc, kind: DeliveryKind): boolean {
  const status = appointment.delivery?.[kind]?.status;
  if (status !== "failed" && status !== "pending") return false;
  // The Property Agent supplies the pin again.
  return kind !== "location" && DELIVERY_STATES[kind].includes(appointment.state)
    && (kind !== "agent" || !appointment.agentNotifiedAt);
}

/** Records an operator's verified outcome without contacting Telegram. */
export async function reconcileDelivery(
  store: AgentsStore, botId: ObjectId, id: ObjectId, kind: DeliveryKind, outcome: "sent" | "failed",
  attempt: number, promptMessageId: number | null, now: () => Date = () => new Date(),
): Promise<boolean> {
  const at = now();
  const evidence: DeliveryEvidence = {};
  if (outcome === "sent" && kind === "agent") evidence.agentNotifiedAt = at;
  if (outcome === "sent" && kind === "locationPrompt") {
    if (!promptMessageId || !Number.isSafeInteger(promptMessageId) || promptMessageId < 1) return false;
    evidence.locationPromptMessageId = promptMessageId;
  }
  const path = "delivery." + kind;
  const filter: Filter<AppointmentDoc> = {
    _id: id, botId, "customer.channel": "telegram", [path + ".attempts"]: attempt,
    $or: [
      { [path + ".status"]: "needs-review" },
      { [path + ".status"]: "sending", [path + ".lastAttemptAt"]: { $lte: reviewCutoff(at) } },
      { [path + ".status"]: "sending", [path + ".lastAttemptAt"]: null },
    ],
  };
  const result = await store.appointments.updateOne(filter, {
    $set: resultFields(kind, outcome, at, outcome === "failed" ? "Operator verified that Telegram did not deliver this message." : null, evidence),
  });
  return result.modifiedCount === 1;
}
