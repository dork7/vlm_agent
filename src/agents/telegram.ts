import { randomBytes } from "node:crypto";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import type { Api } from "grammy";
import { ObjectId } from "mongodb";
import { formatInstant } from "../time.ts";
import { decideReschedule, transitionAppointment } from "./appointments.ts";
import { existingDatasetFile } from "./dataset.ts";
import { canRetryNotice, finishDelivery, startDelivery } from "./delivery.ts";
import { CHAT_ACTION_LABELS, type ChatAction, type ChatReply, type Engine } from "./engine.ts";
import { createListingDrafts, type DownloadPhoto, type DraftStep } from "./listing-drafts.ts";
import { createTakeover, detectTakeoverTrigger, type ChatKey, type Takeover, type TakeoverTrigger } from "./takeover.ts";
import type { AgentBotDoc, AgentTakeoverDoc, AgentsStore, AppointmentDoc, DeliveryKind, Listing, TakeoverActor } from "./types.ts";

const FAILURE = "Sorry, I couldn't process that. Please try again.";
const APPOINTMENT_BUTTON = /^appt:([0-9a-f]{24}):(yes|no)$/;
const RESCHEDULE_BUTTON = /^resched:([0-9a-f]{24}):([0-9a-f]{12}):(yes|no)$/;
const LOCATION_BUTTON = /^loc:([0-9a-f]{24}):([0-9a-f]{12}):(yes|again)$/;
const CHOICE_BUTTON = /^choice:(show_another|like_this|yes_choice|no_choice)$/;
const LINK_COMMAND = /^\/link(?:@\w+)?\s+(\S+)/i;
const TAKEOVER_BUTTON = /^takeover:(-?\d{1,20}):(\d{1,9})$/;
const TAKEOVER_COMMAND = /^\/takeover(?:@\w+)?\s+(-?\d{1,20})(?:\s+(\d{1,9}))?\s*$/i;
const RESUME_COMMAND = /^\/resume(?:@\w+)?\s+(-?\d{1,20})\s+(\d{1,9})\s+(.+)$/is;
export const TELEGRAM_CHANNEL = "telegram";

export type HandlerContext = {
  store: AgentsStore;
  engine: Pick<Engine, "handleMessage">;
  botId: ObjectId;
  datasetDir: string;
  timezone: string;
  now?: () => Date;
  /** Fetches a Telegram photo's bytes; tests replace the Bot API file download. */
  downloadPhoto?: DownloadPhoto;
  /** Whether the bot is meant to be answering; a stopped bot ignores any update still in flight. */
  isActive?: () => boolean;
  /** The per-chat human takeover gate (#67); defaults to one over the same store. */
  takeover?: Takeover;
};

/** The caption of a Listing's card, straight from its Dataset row. */
export function cardCaption(listing: Listing): string {
  const lines = [`📍 ${listing.location}`, `🏠 ${listing.unitType}`, `💰 ${listing.priceText}`, `💳 ${listing.payment.trim() ? listing.payment : "Payment terms: not specified"}`];
  return lines.join("\n").slice(0, 1024);
}

/** Sends each Listing as a photo (album when it has several) with its caption; a Listing without a readable image is text only. */
export async function sendListingCards(api: Pick<Api, "sendMessage" | "sendPhoto" | "sendMediaGroup">, chatId: number, listings: Listing[], datasetDir: string, allowed: () => Promise<boolean> = async () => true): Promise<void> {
  for (const listing of listings) {
    if (!(await allowed())) return;
    const caption = cardCaption(listing);
    const files: string[] = [];
    for (const image of listing.images.slice(0, 10)) {
      const path = await existingDatasetFile(datasetDir, image);
      if (path) files.push(path);
    }
    try {
      if (files.length === 0) await api.sendMessage(chatId, caption);
      else if (files.length === 1) await api.sendPhoto(chatId, new InputFile(files[0]!), { caption });
      else await api.sendMediaGroup(chatId, files.map((f, i) => ({ type: "photo" as const, media: new InputFile(f), ...(i === 0 ? { caption } : {}) })));
    } catch {
      await api.sendMessage(chatId, caption);
    }
  }
}

const when = (a: AppointmentDoc, tz: string) => `${a.listingSummary} on ${formatInstant(a.scheduledFor, tz)}`;
/** "paused": the Customer's chat is under human takeover, so the notice stays pending for a later retry. */
type DeliveryResult = "sent" | "failed" | "needs-review" | "unavailable" | "paused";
const telegramChat = (botId: ObjectId, chatId: string | number): ChatKey => ({ botId, channel: TELEGRAM_CHANNEL, chatId: String(chatId) });

/** Thrown inside a send closure when the Customer's chat was taken over after the earlier gate check. */
class ChatPaused extends Error {}

async function deliver(
  store: AgentsStore, id: ObjectId, kind: DeliveryKind, now: () => Date,
  send: () => Promise<void | Pick<Partial<AppointmentDoc>, "agentNotifiedAt" | "locationPromptMessageId">>,
): Promise<DeliveryResult> {
  const attempt = await startDelivery(store, id, kind, now);
  if (attempt === undefined) return "unavailable";
  let evidence;
  try {
    evidence = await send();
  } catch (error) {
    if (error instanceof ChatPaused) {
      // Nothing reached Telegram. "failed" keeps the notice retryable once the chat is resumed.
      await finishDelivery(store, id, kind, attempt, "failed", now, "Not sent: the chat was taken over by a person.");
      return "paused";
    }
    const rejected = error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500;
    const status = rejected ? "failed" : "needs-review";
    await finishDelivery(store, id, kind, attempt, status, now, rejected ? "Telegram rejected the message." : "Telegram delivery could not be verified.");
    return status;
  }
  return await finishDelivery(store, id, kind, attempt, "sent", now, null, evidence ?? {}) ? "sent" : "unavailable";
}

async function tellCustomer(
  store: AgentsStore, api: Pick<Api, "sendMessage">, appointment: AppointmentDoc & { _id: ObjectId },
  kind: "decision" | "locationNotice" | "rescheduleDecision", timezone: string, now: () => Date, takeover: Takeover,
): Promise<DeliveryResult> {
  if (appointment.customer.channel !== TELEGRAM_CHANNEL) return "unavailable";
  if (await takeover.isGated(telegramChat(appointment.botId, appointment.customer.chatId))) return "paused";
  const viewing = when(appointment, timezone);
  const moved = appointment.timeHistory?.at(-1);
  const text = kind === "rescheduleDecision"
    ? moved?.accepted
      ? `Your viewing has been moved. It is now ${viewing}.`
      : `The Property Agent can't do ${moved ? formatInstant(moved.requestedAt, timezone) : "the new time"}. Your viewing of ${viewing} still stands.`
    : kind === "locationNotice" ? `That location is for your viewing of ${viewing}.`
    : appointment.state === "declined" ? `Sorry, the Property Agent can't do ${viewing}. Would another time work?`
    : `Good news: your viewing of ${viewing} is confirmed.${appointment.state === "confirmed" ? " The Property Agent will share the location shortly." : ""}`;
  return deliver(store, appointment._id, kind, now, async () => {
    await api.sendMessage(Number(appointment.customer.chatId), text);
  });
}

/** Messages the Property Agent about a new request, with Confirm and Decline buttons. */
export async function notifyPropertyAgent(store: AgentsStore, api: Pick<Api, "sendMessage">, bot: AgentBotDoc, appointment: AppointmentDoc & { _id: ObjectId }, timezone: string, now = () => new Date()): Promise<DeliveryResult> {
  const agentId = bot.propertyAgent.telegramId;
  if (agentId === null) return "unavailable";
  const who = appointment.customer.name ?? `customer ${appointment.customer.chatId}`;
  return deliver(store, appointment._id, "agent", now, async () => {
    await api.sendMessage(agentId, `New viewing request\nCustomer: ${who}\nListing: ${appointment.listingSummary}\nTime: ${formatInstant(appointment.scheduledFor, timezone)}`, {
      reply_markup: new InlineKeyboard().text("Confirm", `appt:${appointment._id}:yes`).text("Decline", `appt:${appointment._id}:no`),
    });
    return { agentNotifiedAt: now() };
  });
}

/** Shows the Property Agent both times of a reschedule request, with Confirm and Decline buttons for that request only. */
export async function notifyReschedule(store: AgentsStore, api: Pick<Api, "sendMessage">, bot: AgentBotDoc, appointment: AppointmentDoc & { _id: ObjectId }, timezone: string, now = () => new Date()): Promise<DeliveryResult> {
  const agentId = bot.propertyAgent.telegramId;
  const { previousAt, requestedAt, rescheduleToken } = appointment;
  if (agentId === null || appointment.state !== "reschedule-requested" || !previousAt || !requestedAt || !rescheduleToken) return "unavailable";
  const who = appointment.customer.name ?? `customer ${appointment.customer.chatId}`;
  const button = (answer: "yes" | "no") => `resched:${appointment._id}:${rescheduleToken}:${answer}`;
  return deliver(store, appointment._id, "reschedule", now, async () => {
    await api.sendMessage(agentId, `Reschedule request\nCustomer: ${who}\nListing: ${appointment.listingSummary}\nPrevious: ${formatInstant(previousAt, timezone)}\nNew: ${formatInstant(requestedAt, timezone)}\nThe previous time stands until you confirm.`, {
      reply_markup: new InlineKeyboard().text("Confirm", button("yes")).text("Decline", button("no")),
    });
  });
}

/** A one-tap Share location button; the Property Agent can still attach a pin of another spot (ticket 16). */
const SHARE_LOCATION_KEYBOARD = { keyboard: [[{ text: "📍 Share location", request_location: true }]], resize_keyboard: true, one_time_keyboard: true };
const locationPromptText = (appointment: AppointmentDoc, timezone: string) =>
  `Please share the apartment's location for ${when(appointment, timezone)}. Tap Share location if you are at the apartment, or attach a pin of the exact spot. I will show you the pin to check before the customer gets it.`;

async function promptPropertyAgentForLocation(store: AgentsStore, api: Pick<Api, "sendMessage">, bot: AgentBotDoc, appointment: AppointmentDoc & { _id: ObjectId }, timezone: string, now: () => Date): Promise<DeliveryResult> {
  const agentId = bot.propertyAgent.telegramId;
  if (agentId === null) return "unavailable";
  return deliver(store, appointment._id, "locationPrompt", now, async () => {
    const message = await api.sendMessage(agentId, locationPromptText(appointment, timezone), { reply_markup: SHARE_LOCATION_KEYBOARD });
    return { locationPromptMessageId: message.message_id };
  });
}

/** Confirmed Telegram viewings still waiting for a pin, oldest first; the Property Agent is prompted for one at a time. */
const awaitingLocation = (botId: ObjectId) => ({ botId, "customer.channel": TELEGRAM_CHANNEL, state: "confirmed" as const });
/**
 * Viewings holding the outstanding location prompt. A confirmed viewing keeps its prompt while it waits on a reschedule
 * decision, so the Property Agent is not prompted for a second viewing meanwhile (#76).
 */
const holdingLocationPrompt = (botId: ObjectId) => ({
  botId, "customer.channel": TELEGRAM_CHANNEL, locationPromptMessageId: { $ne: null },
  $or: [{ state: "confirmed" as const }, { state: "reschedule-requested" as const, stateBeforeReschedule: "confirmed" as const }],
});

/** Prompts for the oldest waiting location unless a prompt is already out. */
async function promptNextLocation(store: AgentsStore, api: Pick<Api, "sendMessage">, bot: AgentBotDoc & { _id: ObjectId }, timezone: string, now: () => Date): Promise<void> {
  if (await store.appointments.findOne(holdingLocationPrompt(bot._id))) return;
  const waiting = await store.appointments.find(awaitingLocation(bot._id)).sort({ createdAt: 1, _id: 1 }).limit(20).toArray();
  const next = waiting.find((a) => a.delivery?.location?.status !== "sent" && (canRetryNotice(a, "locationPrompt") || !a.delivery?.locationPrompt));
  if (next) await promptPropertyAgentForLocation(store, api, bot, next, timezone, now);
}

/** Sends an engine reply: the option card first, then the text with any suggested actions as buttons. */
async function sendReply(api: Pick<Api, "sendMessage" | "sendPhoto" | "sendMediaGroup">, chatId: number, reply: ChatReply, datasetDir: string, allowed: () => Promise<boolean>): Promise<void> {
  if (reply.suppressed) return;
  if (!reply.actions?.length) {
    if (reply.text && await allowed()) await api.sendMessage(chatId, reply.text);
    await sendListingCards(api, chatId, reply.listings, datasetDir, allowed);
    return;
  }
  await sendListingCards(api, chatId, reply.listings, datasetDir, allowed);
  if (!(await allowed())) return;
  const keyboard = new InlineKeyboard(reply.actions.map((action) => [InlineKeyboard.text(CHAT_ACTION_LABELS[action], `choice:${action}`)]));
  await api.sendMessage(chatId, reply.text || "Want to see another option?", { reply_markup: keyboard });
}

async function sendDraftStep(api: Pick<Api, "sendMessage" | "sendPhoto" | "sendMediaGroup">, chatId: number, step: DraftStep, datasetDir: string): Promise<void> {
  if ("card" in step) return sendListingCards(api, chatId, [step.card], datasetDir);
  await api.sendMessage(chatId, step.text, step.buttons
    ? { reply_markup: new InlineKeyboard().text("Save", "draft:save").text("Edit field", "draft:edit").text("Cancel", "draft:cancel") }
    : undefined);
}

const mapLink = (latitude: number, longitude: number) => `https://maps.google.com/?q=${latitude},${longitude}`;

/** Wires one grammY bot to the engine, the linking code and the Property Agent's buttons, location pins and Listing drafts. */
export function installHandlers(bot: Bot, ctx: HandlerContext): void {
  const { store, engine, botId, datasetDir, timezone, now = () => new Date() } = ctx;
  const takeover = ctx.takeover ?? createTakeover({ store, now });
  /** Checked right before each send to a Customer chat, so a claim made mid-reply stops the rest (H5). */
  const openFor = (chatId: number | string) => async () => !(await takeover.isGated(telegramChat(botId, chatId)));
  const chains = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, job: () => Promise<T>): Promise<T> => {
    const run = (chains.get(key) ?? Promise.resolve()).then(job, job);
    const tail = run.catch(() => undefined).then(() => {
      if (chains.get(key) === tail) chains.delete(key);
    });
    chains.set(key, tail);
    return run;
  };
  const freshBot = () => store.bots.findOne({ _id: botId });
  const active = () => ctx.isActive?.() ?? true;
  const drafts = createListingDrafts({ store, botId, datasetDir, ...(ctx.downloadPhoto ? { downloadPhoto: ctx.downloadPhoto } : {}) });
  const customerName = (from: { first_name?: string; last_name?: string } | undefined) => [from?.first_name, from?.last_name].filter(Boolean).join(" ") || null;
  const answerEngine = (c: Context, chatId: number, text: string, requestId: string, name: string | null) => serial(String(chatId), async () => {
    const allowed = openFor(chatId);
    try {
      // The engine registers H1/H4 triggers; no typing indicator is shown to a chat that is, or is about to be, paused.
      if (!detectTakeoverTrigger(text) && await allowed()) await c.api.sendChatAction(chatId, "typing").catch(() => undefined);
      const reply = await engine.handleMessage({ botId, channel: TELEGRAM_CHANNEL, chatId: String(chatId), text, requestId, customerName: name });
      await sendReply(c.api, chatId, reply, datasetDir, allowed);
    } catch {
      if (await allowed().catch(() => false)) await c.api.sendMessage(chatId, FAILURE).catch(() => undefined);
    }
  });

  bot.on("message:text", async (c) => {
    if (!active()) return;
    const text = c.message.text.trim();
    const from = c.from;
    const link = LINK_COMMAND.exec(text);
    const current = await freshBot();
    if (!current) return;
    const code = (link?.[1] ?? text).toUpperCase();
    const isAgent = !!from && current.propertyAgent.telegramId !== null && current.propertyAgent.telegramId === from.id;
    // #67: a Customer chat under takeover gets no automated reply of any kind, including link and draft refusals.
    const gated = !isAgent && await takeover.isGated(telegramChat(botId, c.chat.id));
    if (from && current.propertyAgent.linkCode && (link || code === current.propertyAgent.linkCode)) {
      const linked = await store.bots.findOneAndUpdate(
        { _id: botId, "propertyAgent.linkCode": code, "propertyAgent.linkCodeExpiresAt": { $gt: now() } },
        { $set: { "propertyAgent.telegramId": from.id, "propertyAgent.name": [from.first_name, from.last_name].filter(Boolean).join(" ") || null, "propertyAgent.linkCode": null, "propertyAgent.linkCodeExpiresAt": null } },
      );
      if (linked) { await c.reply("You are now the Property Agent for this bot. I will send you viewing requests here."); return; }
      if (!gated) { await c.reply("That code is invalid or has expired. Ask the operator for a new one."); return; }
    } else if (link && !gated) { await c.reply("That code is invalid or has expired. Ask the operator for a new one."); return; }
    // The engine stores the message, records any opt-out and sends nothing while the chat is gated.
    if (gated) { await answerEngine(c, c.chat.id, text, String(c.message.message_id), customerName(from)); return; }

    const takeoverCommand = TAKEOVER_COMMAND.exec(text);
    const resumeCommand = RESUME_COMMAND.exec(text);
    if (isAgent && from && (takeoverCommand || resumeCommand)) {
      const actor = propertyAgentActor(current, from.id);
      if (takeoverCommand) await c.reply(await claimText(takeoverCommand[1]!, actor, takeoverCommand[2] === undefined ? undefined : Number(takeoverCommand[2])));
      else await c.reply(await resumeText(resumeCommand![1]!, actor, Number(resumeCommand![2]), resumeCommand![3]!));
      return;
    }

    if (from && c.chat.type === "private") {
      const draftReply = await serial(`draft:${from.id}`, () => drafts.handleText(current, from.id, text));
      if (draftReply) {
        for (const step of draftReply) await sendDraftStep(c.api, from.id, step, datasetDir);
        return;
      }
    }

    await answerEngine(c, c.chat.id, text === "/start" ? "Hi" : text, String(c.message.message_id), customerName(from));
  });

  /** For a non-agent sender in a gated chat: logs the inbound message for Chat Logs and reports that nothing may be sent. */
  async function storeIfGated(current: AgentBotDoc, fromId: number, chatId: number, text: string): Promise<boolean> {
    if (current.propertyAgent.telegramId !== null && current.propertyAgent.telegramId === fromId) return false;
    const key = telegramChat(botId, chatId);
    if (!(await takeover.isGated(key))) return false;
    await store.messages.insertOne({ ...key, role: "customer", text, listingIds: [], createdAt: now() });
    return true;
  }

  function propertyAgentActor(current: AgentBotDoc, telegramId: number): TakeoverActor {
    return { kind: "property-agent", id: String(telegramId), name: current.propertyAgent.name ?? `Property Agent ${telegramId}`, admin: false };
  }
  async function claimText(chatId: string, actor: TakeoverActor, revision?: number) {
    const result = await takeover.claim(telegramChat(botId, chatId), actor, revision);
    if (result.ok) return `You now own chat ${chatId}. Automated replies are paused there. Reply to the customer yourself. When automation should continue, send /resume ${chatId} ${result.takeover.revision} <reason>.`;
    return result.reason === "owned-by-other"
      ? `Chat ${chatId} is already owned by ${result.takeover?.owner?.name ?? "someone else"}. Nothing changed.`
      : `That takeover button is no longer current for chat ${chatId}. Nothing changed.`;
  }
  async function resumeText(chatId: string, actor: TakeoverActor, revision: number, reason: string) {
    const result = await takeover.resume(telegramChat(botId, chatId), actor, { reason, revision });
    if (result.ok) return `Automation resumed for chat ${chatId}. The bot answers the customer's next message.`;
    return ({
      "reason-required": "Give a reason after the revision number.",
      "not-paused": `Chat ${chatId} is not paused.`,
      stale: `Chat ${chatId} changed since revision ${revision}. Check it and use revision ${result.takeover?.revision ?? "?"}.`,
      "not-owner": `Only ${result.takeover?.owner?.name ?? "the owner"} or an admin can resume chat ${chatId}.`,
      suppressed: `The customer in chat ${chatId} opted out. Only an admin can lift that, after recording renewed permission.`,
    } as const)[result.reason];
  }

  bot.on("message:photo", async (c) => {
    if (!active()) return;
    const current = await freshBot();
    if (!current) return;
    const photo = c.message.photo.at(-1);
    if (!photo) return;
    if (await storeIfGated(current, c.from.id, c.chat.id, `[Photo]${c.message.caption ? ` ${c.message.caption}` : ""}`)) return;
    const steps = await serial(`draft:${c.from.id}`, () => drafts.handlePhoto(current, c.from.id, photo.file_id, c.api));
    for (const step of steps) await sendDraftStep(c.api, c.from.id, step, datasetDir);
  });

  bot.on("callback_query:data", async (c) => {
    const data = c.callbackQuery.data;
    if (!active()) { await c.answerCallbackQuery().catch(() => undefined); return; }
    // #67: a button press from a gated Customer chat, including a forged draft: or takeover: one, is logged and gets no answer.
    const pressedIn = c.chat?.id ?? c.from.id;
    const pressedBy = await freshBot();
    const choiceLabel = CHOICE_BUTTON.exec(data)?.[1];
    if (pressedBy && await storeIfGated(pressedBy, c.from.id, pressedIn, `[Button] ${choiceLabel ? CHAT_ACTION_LABELS[choiceLabel as ChatAction] : data}`.slice(0, 200))) return;

    if (data.startsWith("draft:")) {
      const current = await freshBot();
      const result = current ? await serial(`draft:${c.from.id}`, () => drafts.handleButton(current, c.from.id, data.slice("draft:".length))) : { notice: "No active Listing draft.", steps: [] };
      await c.answerCallbackQuery(result.notice ? { text: result.notice } : undefined).catch(() => undefined);
      for (const step of result.steps) await sendDraftStep(c.api, c.from.id, step, datasetDir);
      return;
    }

    const choice = CHOICE_BUTTON.exec(data);
    if (choice) {
      await c.answerCallbackQuery().catch(() => undefined);
      const chatId = c.chat?.id ?? c.from.id;
      await answerEngine(c, chatId, CHAT_ACTION_LABELS[choice[1] as ChatAction], `callback:${c.callbackQuery.id}`, customerName(c.from));
      return;
    }

    const current = await freshBot();
    const isAgent = !!current && current.propertyAgent.telegramId !== null && current.propertyAgent.telegramId === c.from.id;

    const take = TAKEOVER_BUTTON.exec(data);
    if (take) {
      if (!isAgent || !current) { await c.answerCallbackQuery({ text: "Only the Property Agent can take over this chat." }).catch(() => undefined); return; }
      const text = await claimText(take[1]!, propertyAgentActor(current, c.from.id), Number(take[2]));
      await c.answerCallbackQuery({ text: text.slice(0, 200) }).catch(() => undefined);
      await c.api.sendMessage(c.from.id, text).catch(() => undefined);
      return;
    }

    const pin = LOCATION_BUTTON.exec(data);
    if (pin) {
      if (!isAgent || !current) { await c.answerCallbackQuery({ text: "Only the Property Agent can use this." }).catch(() => undefined); return; }
      await serial("location-delivery", () => confirmPin(c, current, new ObjectId(pin[1]!), pin[2]!, pin[3] === "yes"));
      return;
    }

    const rescheduled = RESCHEDULE_BUTTON.exec(data);
    if (rescheduled) {
      if (!isAgent || !current) { await c.answerCallbackQuery({ text: "Only the Property Agent can answer this request." }).catch(() => undefined); return; }
      const id = new ObjectId(rescheduled[1]!);
      const confirm = rescheduled[3] === "yes";
      if (!(await store.appointments.findOne({ _id: id, botId, "customer.channel": TELEGRAM_CHANNEL }))) {
        await c.answerCallbackQuery({ text: "That request no longer exists." }).catch(() => undefined);
        return;
      }
      const moved = await decideReschedule(store, id, rescheduled[2]!, confirm, now);
      if (!moved.ok) {
        const text = moved.reason === "slot-taken" ? "You already have a confirmed viewing at the new time. Nothing changed."
          : moved.reason === "conflict"
            ? confirm ? "The customer already has this viewing at the new time. Nothing changed." : "The customer already has another open viewing at this time. Nothing changed."
          : moved.reason === "not-found" ? "That request no longer exists." : "That button is no longer current. Nothing changed.";
        await c.answerCallbackQuery({ text }).catch(() => undefined);
        return;
      }
      const a = moved.appointment;
      await c.answerCallbackQuery({ text: confirm ? "Moved" : "Kept the original time" }).catch(() => undefined);
      await c.editMessageText(`${confirm ? "✅ Moved" : "❌ Kept the original time"}: ${when(a, timezone)}`).catch(() => undefined);
      await tellCustomer(store, c.api, a, "rescheduleDecision", timezone, now, takeover);
      return;
    }

    const match = APPOINTMENT_BUTTON.exec(data);
    if (!match) { await c.answerCallbackQuery().catch(() => undefined); return; }
    if (!isAgent || !current) {
      await c.answerCallbackQuery({ text: "Only the Property Agent can answer this request." }).catch(() => undefined);
      return;
    }
    const id = new ObjectId(match[1]!);
    const confirm = match[2] === "yes";
    if (!(await store.appointments.findOne({ _id: id, botId, "customer.channel": TELEGRAM_CHANNEL }))) {
      await c.answerCallbackQuery({ text: "That request no longer exists." }).catch(() => undefined);
      return;
    }
    const moved = await transitionAppointment(store, id, confirm ? "confirmed" : "declined", {}, now);
    if (!moved.ok) {
      const text = moved.reason === "not-found" ? "That request no longer exists."
        : moved.reason === "slot-taken" ? "You already have a confirmed viewing at this time. Nothing changed. Decline this one or ask the customer for another time."
        : `Already ${moved.current}. Nothing changed.`;
      await c.answerCallbackQuery({ text }).catch(() => undefined);
      return;
    }
    const a = moved.appointment;
    await c.answerCallbackQuery({ text: confirm ? "Confirmed" : "Declined" }).catch(() => undefined);
    await c.editMessageText(`${confirm ? "✅ Confirmed" : "❌ Declined"}: ${when(a, timezone)}`).catch(() => undefined);
    try {
      await tellCustomer(store, c.api, a, "decision", timezone, now, takeover);
    } finally {
      if (confirm) {
        const prompted = await store.appointments.findOne({ ...holdingLocationPrompt(botId), _id: { $ne: a._id } });
        if (prompted) await c.api.sendMessage(current.propertyAgent.telegramId!, `I'll ask for the location of ${when(a, timezone)} after you share the one for ${when(prompted, timezone)}.`).catch(() => undefined);
        else await promptNextLocation(store, c.api, current, timezone, now);
      }
    }
  });

  /** Relays a held pin once the Property Agent confirms it, or asks for another. */
  async function confirmPin(c: Context, current: AgentBotDoc & { _id: ObjectId }, id: ObjectId, token: string, share: boolean) {
    const agentId = current.propertyAgent.telegramId!;
    const appointment = await store.appointments.findOne({ _id: id, botId, state: "confirmed", "pendingLocation.token": token });
    const held = appointment?.pendingLocation;
    if (!appointment || !held) { await c.answerCallbackQuery({ text: "That pin is no longer waiting for review." }).catch(() => undefined); return; }
    if (!share) {
      await store.appointments.updateOne({ _id: id, "pendingLocation.token": token }, { $set: { pendingLocation: null } });
      await c.answerCallbackQuery({ text: "Send another pin." }).catch(() => undefined);
      // The new prompt is a tracked delivery like the first (#76): a rejection is recorded and stays retryable.
      // The earlier prompt stays the current one until the new prompt is sent. One already in flight is left alone.
      await store.appointments.updateOne(
        { _id: id, state: "confirmed", "delivery.locationPrompt.status": { $in: [null, "sent", "failed"] } },
        { $set: { "delivery.locationPrompt.status": "pending" } },
      );
      await promptPropertyAgentForLocation(store, c.api, current, appointment, timezone, now);
      return;
    }
    if (await takeover.isGated(telegramChat(botId, appointment.customer.chatId))) {
      // The pin stays held; the viewing state is untouched. Tap Yes again once automation resumes, or send it yourself.
      await c.answerCallbackQuery({ text: "This chat is with a person. The location was not sent." }).catch(() => undefined);
      return;
    }
    await c.answerCallbackQuery({ text: "Sharing the location" }).catch(() => undefined);
    if (appointment.delivery?.location?.status !== "sent") {
      const result = await deliver(store, appointment._id, "location", now, async () => {
        // Re-checked here: the chat may have been claimed after the check above.
        if (await takeover.isGated(telegramChat(botId, appointment.customer.chatId))) throw new ChatPaused();
        await c.api.sendLocation(Number(appointment.customer.chatId), held.latitude, held.longitude);
      }).catch(() => "needs-review" as const);
      if (result === "paused") {
        // The pin stays held for after the chat is resumed, as when the gate was closed before the tap.
        await c.api.sendMessage(agentId, "This chat is with a person. The location was not sent.");
        return;
      }
      if (result !== "sent") {
        await store.appointments.updateOne({ _id: id, "pendingLocation.token": token }, { $set: { pendingLocation: null } });
        await c.api.sendMessage(agentId, result === "failed"
          ? "Telegram rejected the location. Send the pin again to retry."
          : "Location delivery is in progress or needs operator review. Check the appointment before sending another pin.");
        return;
      }
    }
    const moved = await transitionAppointment(store, appointment._id, "location-shared", { pendingLocation: null }, now);
    if (!moved.ok) return;
    await tellCustomer(store, c.api, moved.appointment, "locationNotice", timezone, now, takeover);
    await c.api.sendMessage(agentId, `Location sent to the customer for ${when(appointment, timezone)}.`, { reply_markup: { remove_keyboard: true } });
    await promptNextLocation(store, c.api, current, timezone, now);
  }

  bot.on("message:location", async (c) => {
    if (!active()) return;
    const current = await freshBot();
    if (current && await storeIfGated(current, c.from.id, c.chat.id, "[Location]")) return;
    if (!current || current.propertyAgent.telegramId === null || current.propertyAgent.telegramId !== c.from.id) {
      await c.reply("Thanks, but I can only use locations from the Property Agent.");
      return;
    }
    await serial("location-delivery", async () => {
      const repliedTo = c.message.reply_to_message?.message_id;
      // A pin replying to a prompt belongs to that prompt. A Share location tap has no reply, so it goes to the viewing
      // holding the current prompt, or else the oldest waiting viewing. A prompted viewing waiting on a reschedule
      // decision keeps its prompt; the pin is refused rather than given to a viewing that was never prompted (#76).
      const prompted = await store.appointments.find({
        ...holdingLocationPrompt(botId),
        ...(repliedTo === undefined ? {} : { locationPromptMessageId: repliedTo }),
      }).sort({ createdAt: 1, _id: 1 }).limit(1).next();
      if (prompted?.state === "reschedule-requested") {
        await c.reply(`${when(prompted, timezone)} is waiting on your answer to a reschedule request. Answer it first, then share the location.`);
        return;
      }
      const appointment = prompted ?? (repliedTo === undefined
        ? await store.appointments.find(awaitingLocation(botId)).sort({ createdAt: 1, _id: 1 }).limit(1).next()
        : null);
      if (!appointment) {
        await c.reply(repliedTo === undefined ? "No confirmed viewing is waiting for a location." : "That location request is no longer active. Use the current Share location prompt.");
        return;
      }
      const status = appointment.delivery?.location?.status;
      if (status === "sending" || status === "needs-review") {
        await c.reply("Location delivery is in progress or needs operator review. Check the appointment before sending another pin.");
        return;
      }
      const token = randomBytes(6).toString("hex");
      const { latitude, longitude } = c.message.location;
      const held = await store.appointments.updateOne(
        { _id: appointment._id, state: "confirmed" },
        { $set: { pendingLocation: { latitude, longitude, token } } },
      );
      if (!held.modifiedCount) { await c.reply("That viewing is no longer waiting for a location."); return; }
      await c.reply(`Check this pin for ${when(appointment, timezone)}: ${mapLink(latitude, longitude)}\nShare it with the customer?`, {
        reply_markup: new InlineKeyboard().text("Yes, share", `loc:${appointment._id}:${token}:yes`).text("Send again", `loc:${appointment._id}:${token}:again`),
      });
    });
  });

  bot.catch(() => undefined);
}

export type BotStatus = { state: "stopped" | "running" | "error"; error?: string };

export type ManagerOptions = {
  store: AgentsStore;
  engine: Pick<Engine, "handleMessage">;
  datasetDir: string;
  defaultTimezone: string;
  now?: () => Date;
  downloadPhoto?: DownloadPhoto;
  createBot?: (token: string) => Bot;
  takeover?: Takeover;
  /** Checks the token and begins receiving updates; resolves once running, rejects on a bad token. */
  launch?: (bot: Bot) => Promise<void>;
  shutdown?: (bot: Bot) => Promise<void>;
};

export type BotManager = ReturnType<typeof createBotManager>;

/** Runs one grammY bot per enabled Agent Bot, started and stopped from the console. */
export function createBotManager(options: ManagerOptions) {
  const { store, defaultTimezone, now = () => new Date() } = options;
  const createBot = options.createBot ?? ((token: string) => new Bot(token));
  const launch = options.launch ?? (async (bot: Bot) => {
    await bot.init();
    void bot.start({ drop_pending_updates: false }).catch(() => undefined);
  });
  const shutdown = options.shutdown ?? (async (bot: Bot) => { if (bot.isRunning()) await bot.stop(); });
  const takeover = options.takeover ?? createTakeover({ store, now });
  const running = new Map<string, Bot>();
  const status = new Map<string, BotStatus>();

  async function stopBot(key: string) {
    const bot = running.get(key);
    running.delete(key);
    if (bot) await shutdown(bot).catch(() => undefined);
  }

  const manager = {
    status(id: ObjectId | string): BotStatus { return status.get(String(id)) ?? { state: "stopped" }; },
    isRunning(id: ObjectId | string) { return running.has(String(id)); },

    /** Starts the bot; a bad token is recorded as its error and never thrown. */
    async start(id: ObjectId): Promise<BotStatus> {
      const key = String(id);
      await stopBot(key);
      const doc = await store.bots.findOne({ _id: id });
      if (!doc) { status.set(key, { state: "error", error: "That Agent Bot does not exist." }); return status.get(key)!; }
      const bot = createBot(doc.token);
      installHandlers(bot, { store, engine: options.engine, botId: id, datasetDir: options.datasetDir, timezone: defaultTimezone, now, ...(options.downloadPhoto ? { downloadPhoto: options.downloadPhoto } : {}), isActive: () => running.get(key) === bot, takeover });
      try {
        running.set(key, bot);
        await launch(bot);
      } catch (error) {
        running.delete(key);
        const reason = error instanceof Error ? error.message : String(error);
        status.set(key, { state: "error", error: /401|unauthori[sz]ed|not found/i.test(reason) ? "Telegram rejected this token." : `Could not start: ${reason}` });
        await store.bots.updateOne({ _id: id }, { $set: { enabled: false } });
        return status.get(key)!;
      }
      status.set(key, { state: "running" });
      await store.bots.updateOne({ _id: id }, { $set: { enabled: true } });
      await manager.deliverPending(id);
      return status.get(key)!;
    },

    async stop(id: ObjectId): Promise<BotStatus> {
      await stopBot(String(id));
      status.set(String(id), { state: "stopped" });
      await store.bots.updateOne({ _id: id }, { $set: { enabled: false } });
      return status.get(String(id))!;
    },

    /** Applies an edited token to a running bot; other edits apply on the next message without a restart. */
    async reload(id: ObjectId): Promise<void> {
      if (running.has(String(id))) await manager.start(id);
    },

    async startAll(): Promise<void> {
      for (const doc of await store.bots.find({ enabled: true }).toArray()) await manager.start(doc._id);
    },

    async stopAll(): Promise<void> {
      for (const key of [...running.keys()]) await stopBot(key);
    },

    /** Tells the Property Agent of a request through the running bot; when the bot is stopped it is sent when it starts. */
    async notifyAppointment(appointment: AppointmentDoc & { _id: ObjectId }, doc: AgentBotDoc & { _id: ObjectId }): Promise<void> {
      const bot = running.get(String(doc._id));
      if (!bot || appointment.customer.channel !== TELEGRAM_CHANNEL) return;
      if (appointment.state === "reschedule-requested") await notifyReschedule(store, bot.api, doc, appointment, defaultTimezone, now);
      else await notifyPropertyAgent(store, bot.api, doc, appointment, defaultTimezone, now);
    },

    /** Sends a pending or rejected notice without changing the appointment state. */
    async retryNotification(id: ObjectId, appointmentId: ObjectId, recipient: DeliveryKind): Promise<DeliveryResult> {
      const bot = running.get(String(id));
      const doc = await store.bots.findOne({ _id: id });
      const appointment = await store.appointments.findOne({ _id: appointmentId, botId: id, "customer.channel": TELEGRAM_CHANNEL });
      if (!bot || !doc || !appointment || !canRetryNotice(appointment, recipient)) return "unavailable";
      if (recipient === "agent") return notifyPropertyAgent(store, bot.api, doc, appointment, defaultTimezone, now);
      if (recipient === "locationPrompt") return promptPropertyAgentForLocation(store, bot.api, doc, appointment, defaultTimezone, now);
      if (recipient === "reschedule") return notifyReschedule(store, bot.api, doc, appointment, defaultTimezone, now);
      if (recipient === "decision" || recipient === "locationNotice" || recipient === "rescheduleDecision") return tellCustomer(store, bot.api, appointment, recipient, defaultTimezone, now, takeover);
      return "unavailable";
    },

    /** Raises a Customer's request for a person (H1) or opt-out (H4) with the Property Agent, never with the Customer. */
    async notifyTakeover(doc: AgentTakeoverDoc, trigger: TakeoverTrigger, botDoc: AgentBotDoc & { _id: ObjectId }): Promise<void> {
      const bot = running.get(String(botDoc._id));
      const agentId = botDoc.propertyAgent.telegramId;
      if (!bot || agentId === null || doc.channel !== TELEGRAM_CHANNEL) return;
      const due = doc.ackDueAt ? ` Please take it over by ${formatInstant(doc.ackDueAt, defaultTimezone)}.` : "";
      const text = trigger === "opt-out"
        ? `Opt-out from customer ${doc.chatId}. Automated messages to this chat are suppressed. Only an admin can lift this after recording renewed permission.${due}`
        : `Customer ${doc.chatId} asked for a person. Automated replies are paused for this chat.${due}`;
      await bot.api.sendMessage(agentId, text, {
        reply_markup: new InlineKeyboard().text("Take over this chat", `takeover:${doc.chatId}:${doc.revision}`),
      }).catch(() => undefined);
    },

    /** Escalates unacknowledged requests to the Property Agent as duty owner. The chats stay paused. */
    async escalateOverdue(): Promise<AgentTakeoverDoc[]> {
      const escalated = await takeover.escalateOverdue();
      for (const doc of escalated) {
        const bot = running.get(String(doc.botId));
        const botDoc = await store.bots.findOne({ _id: doc.botId });
        const agentId = botDoc?.propertyAgent.telegramId ?? null;
        if (!bot || agentId === null || doc.channel !== TELEGRAM_CHANNEL) continue;
        await bot.api.sendMessage(agentId, `Nobody has taken over customer ${doc.chatId} yet. The chat stays paused until someone does and resumes it.`, {
          reply_markup: new InlineKeyboard().text("Take over this chat", `takeover:${doc.chatId}:${doc.revision}`),
        }).catch(() => undefined);
      }
      return escalated;
    },

    /** Sends the Property Agent every request and reschedule request made while the bot was stopped. */
    async deliverPending(id: ObjectId): Promise<void> {
      const bot = running.get(String(id));
      const doc = await store.bots.findOne({ _id: id });
      if (!bot || !doc) return;
      for (const a of await store.appointments.find({ botId: id, "customer.channel": TELEGRAM_CHANNEL, state: "requested", agentNotifiedAt: null }).toArray()) {
        if (a.delivery?.agent && !canRetryNotice(a, "agent")) continue;
        await notifyPropertyAgent(store, bot.api, doc, a as AppointmentDoc & { _id: ObjectId }, defaultTimezone, now).catch(() => undefined);
      }
      for (const a of await store.appointments.find({ botId: id, "customer.channel": TELEGRAM_CHANNEL, state: "reschedule-requested", "delivery.reschedule.status": "pending" }).toArray()) {
        await notifyReschedule(store, bot.api, doc, a, defaultTimezone, now).catch(() => undefined);
      }
    },
  };
  return manager;
}
