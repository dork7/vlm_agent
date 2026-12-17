import { access, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Bot, InlineKeyboard, InputFile, type Context } from "grammy";
import type { Api } from "grammy";
import { ObjectId } from "mongodb";
import { formatInstant } from "../time.ts";
import { decideReschedule, transitionAppointment } from "./appointments.ts";
import { insideFolder, parsePrice } from "./dataset.ts";
import type { Engine } from "./engine.ts";
import { FIELD_ROLES, type AgentBotDoc, type AgentsStore, type AppointmentDoc, type DatasetDoc, type Listing, type ListingDraftDoc } from "./types.ts";
import { normalizeUnitType } from "./unit-type.ts";

const FAILURE = "Sorry, I couldn't process that. Please try again.";
const APPOINTMENT_BUTTON = /^(appt|resched):([0-9a-f]{24}):(?:([0-9a-f]{12}):)?(yes|no)$/;
const LOCATION_BUTTON = /^loc:([0-9a-f]{24}):([0-9a-f]{12}):(yes|again)$/;
const CHOICE_BUTTON = /^choice:(show_another|like_this|yes_choice|no_choice)$/;
const LINK_COMMAND = /^\/link(?:@\w+)?\s+(\S+)/i;
export const TELEGRAM_CHANNEL = "telegram";
const CHOICE_LABELS = { show_another: "Show another", like_this: "I like this one", yes_choice: "Yes, that one", no_choice: "No, keep looking" } as const;
type Appt = AppointmentDoc & { _id: ObjectId };

export type HandlerContext = {
  store: AgentsStore;
  engine: Pick<Engine, "handleMessage">;
  botId: ObjectId;
  datasetDir: string;
  timezone: string;
  now?: () => Date;
  downloadPhoto?: (fileId: string, token: string) => Promise<Uint8Array>;
  /** Whether the bot is meant to be answering; a stopped bot ignores any update still in flight. */
  isActive?: () => boolean;
};

/** The caption of a Listing's card, straight from its Dataset row. */
export function cardCaption(listing: Listing): string {
  const lines = [`📍 ${listing.location}`, `🏠 ${listing.unitType}`, `💰 ${listing.priceText}`];
  if (listing.payment) lines.push(`💳 ${listing.payment}`);
  return lines.join("\n").slice(0, 1024);
}

/** Sends each Listing as a photo (album when it has several) with its caption; a Listing without a readable image is text only. */
export async function sendListingCards(api: Pick<Api, "sendMessage" | "sendPhoto" | "sendMediaGroup">, chatId: number, listings: Listing[], datasetDir: string): Promise<void> {
  for (const listing of listings) {
    const caption = cardCaption(listing);
    const files: string[] = [];
    for (const image of listing.images.slice(0, 10)) {
      const path = insideFolder(datasetDir, image);
      if (path && (await access(path).then(() => true, () => false))) files.push(path);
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

/** Tells the Customer something on their channel; console test chats have no one to tell. */
async function tellCustomer(api: Pick<Api, "sendMessage">, appointment: AppointmentDoc, text: string): Promise<void> {
  if (appointment.customer.channel !== TELEGRAM_CHANNEL) return;
  await api.sendMessage(Number(appointment.customer.chatId), text).catch(() => undefined);
}

const when = (a: AppointmentDoc, tz: string) => `${a.listingSummary} on ${formatInstant(a.scheduledFor, tz)}`;

/** Messages the Property Agent about a new request, with Confirm and Decline buttons; marks it notified. False when there is no one to tell. */
export async function notifyPropertyAgent(store: AgentsStore, api: Pick<Api, "sendMessage">, bot: AgentBotDoc, appointment: AppointmentDoc & { _id: ObjectId }, timezone: string, now = () => new Date()): Promise<boolean> {
  const agentId = bot.propertyAgent.telegramId;
  if (agentId === null) return false;
  const who = appointment.customer.name ?? `customer ${appointment.customer.chatId}`;
  const reschedule = appointment.state === "reschedule-requested" && appointment.previousAt && appointment.requestedAt;
  await api.sendMessage(agentId, reschedule
    ? `Reschedule request\nCustomer: ${who}\nListing: ${appointment.listingSummary}\nPrevious: ${formatInstant(appointment.previousAt!, timezone)}\nNew: ${formatInstant(appointment.requestedAt!, timezone)}`
    : `New viewing request\nCustomer: ${who}\nListing: ${appointment.listingSummary}\nTime: ${formatInstant(appointment.scheduledFor, timezone)}`, {
    reply_markup: new InlineKeyboard().text("Confirm", `${reschedule ? `resched:${appointment._id}:${appointment.rescheduleToken}` : `appt:${appointment._id}`}:yes`).text("Decline", `${reschedule ? `resched:${appointment._id}:${appointment.rescheduleToken}` : `appt:${appointment._id}`}:no`),
  });
  await store.appointments.updateOne({ _id: appointment._id }, { $set: { agentNotifiedAt: now() } });
  return true;
}

const promptLocation = async (api: Pick<Api, "sendMessage">, agentId: number, a: Appt, timezone: string) => api.sendMessage(agentId,
  `Share the apartment's location for ${when(a, timezone)}. Tap the button if you are at the apartment, or attach a pin of the exact spot. I will ask you to check it before sharing.`,
  { reply_markup: { keyboard: [[{ text: "📍 Share location", request_location: true }]], resize_keyboard: true, one_time_keyboard: true } });

/** Wires one grammY bot to the engine, the linking code and the Property Agent's buttons and location pins. */
export function installHandlers(bot: Bot, ctx: HandlerContext): void {
  const { store, engine, botId, datasetDir, timezone, now = () => new Date() } = ctx;
  const chains = new Map<string, Promise<unknown>>();
  const serial = <T>(key: string, job: () => Promise<T>): Promise<T> => {
    const run = (chains.get(key) ?? Promise.resolve()).then(job, job);
    chains.set(key, run.catch(() => undefined));
    return run;
  };
  const freshBot = () => store.bots.findOne({ _id: botId });
  const active = () => ctx.isActive?.() ?? true;
  const draftKey = (agentId: number) => ({ botId, agentId });
  const fieldsFor = (dataset: DatasetDoc) => [...new Set([...(dataset.mapping ? FIELD_ROLES.filter((role) => role !== "images").map((role) => dataset.mapping![role]) : []), ...dataset.fields.filter((field) => field !== dataset.mapping?.images && (!dataset.mapping || !FIELD_ROLES.some((role) => dataset.mapping![role] === field)))])];
  const askField = async (c: Context, draft: ListingDraftDoc, dataset: DatasetDoc) => {
    const field = fieldsFor(dataset)[draft.fieldIndex];
    if (field) await c.api.sendMessage(draft.agentId, `Enter ${field}${dataset.mapping && !FIELD_ROLES.some((role) => dataset.mapping![role] === field) ? " (or /skip)" : ""}:`);
    else await c.api.sendMessage(draft.agentId, "Send 1 to 6 Listing photos, then type /done.");
  };
  const draftSummary = async (c: Context, draft: ListingDraftDoc, dataset: DatasetDoc) => {
    const mapping = dataset.mapping!;
    const listing: Listing = { id: "draft", location: draft.data[mapping.location] ?? "", unitType: normalizeUnitType(draft.data[mapping.unit_type] ?? ""), price: parsePrice(draft.data[mapping.price] ?? ""), priceText: draft.data[mapping.price] ?? "", payment: draft.data[mapping.payment] ?? "", images: draft.images.map((i) => `images/${i}`), data: draft.data };
    await sendListingCards(c.api, draft.agentId, [listing], datasetDir);
    await c.api.sendMessage(draft.agentId, `Review this Listing. Optional fields: ${Object.entries(draft.data).filter(([k]) => !Object.values(mapping).includes(k)).map(([k, v]) => `${k}: ${v}`).join(", ") || "none"}.`, { reply_markup: new InlineKeyboard().text("Save", "draft:save").text("Edit field", "draft:edit").text("Cancel", "draft:cancel") });
  };
  const handleDraftText = async (c: Context, current: AgentBotDoc, text: string, agentId: number): Promise<boolean> => {
    const key = draftKey(agentId);
    const existing = await store.listingDrafts.findOne(key);
    if (/^\/cancel$/i.test(text) && existing) { await store.listingDrafts.deleteOne(key); await c.api.sendMessage(agentId, "Listing draft cancelled."); return true; }
    if (/^\/addproperty$/i.test(text) || /^(i want to )?add a new (property|listing)$/i.test(text)) {
      if (current.propertyAgent.telegramId !== agentId || !current.datasetId) { await c.api.sendMessage(agentId, "Adding Listings is only available to the linked Property Agent of a bot with a Dataset."); return true; }
      const dataset = await store.datasets.findOne({ _id: current.datasetId });
      if (!dataset?.mapping) { await c.api.sendMessage(agentId, "This Dataset needs a field mapping first."); return true; }
      const draft = existing ?? { botId, agentId, datasetId: dataset._id, fieldIndex: 0, data: {}, images: [], stage: "fields" as const };
      if (!existing) await store.listingDrafts.insertOne(draft);
      await c.api.sendMessage(agentId, existing ? "Resuming your Listing draft." : "Let's add a Listing.");
      await askField(c, draft, dataset);
      return true;
    }
    if (!existing) return false;
    const dataset = await store.datasets.findOne({ _id: existing.datasetId });
    if (!dataset?.mapping || current.propertyAgent.telegramId !== agentId) { await store.listingDrafts.deleteOne(key); return true; }
    if (existing.stage === "edit") {
      const field = dataset.fields.find((f) => f.toLowerCase() === text.toLowerCase());
      if (!field) { await c.api.sendMessage(agentId, `Choose a field: ${dataset.fields.join(", ")}`); return true; }
      if (field === dataset.mapping.images) { await store.listingDrafts.updateOne(key, { $set: { images: [], stage: "photos" }, $unset: { editingField: "" } }); await c.api.sendMessage(agentId, "Send replacement photos, then /done."); return true; }
      await store.listingDrafts.updateOne(key, { $set: { editingField: field, stage: "summary" } });
      await c.api.sendMessage(agentId, `Enter a new value for ${field}:`);
      return true;
    }
    if (existing.editingField) {
      const field = existing.editingField;
      if (field === dataset.mapping.price && parsePrice(text) === null) { await c.api.sendMessage(agentId, "Enter a price containing a number."); return true; }
      if (field === dataset.mapping.unit_type && !/^(studio|[1-9]BHK)$/i.test(normalizeUnitType(text))) { await c.api.sendMessage(agentId, "Enter a unit type such as studio, 1BHK or 2BHK."); return true; }
      await store.listingDrafts.updateOne(key, { $set: { data: { ...existing.data, [field]: text.trim() } }, $unset: { editingField: "" } });
      await draftSummary(c, { ...existing, data: { ...existing.data, [field]: text.trim() }, editingField: undefined }, dataset);
      return true;
    }
    if (existing.stage === "photos") {
      if (/^\/done$/i.test(text)) {
        if (!existing.images.length) { await c.api.sendMessage(agentId, "Send at least one photo before /done."); return true; }
        await store.listingDrafts.updateOne(key, { $set: { stage: "summary" } });
        await draftSummary(c, existing, dataset);
      } else await c.api.sendMessage(agentId, "Send a photo, type /done to review, or /cancel.");
      return true;
    }
    if (existing.stage === "summary") { await c.api.sendMessage(agentId, "Use Save, Edit field or Cancel below the summary."); return true; }
    const fields = fieldsFor(dataset);
    const field = fields[existing.fieldIndex]!;
    const optional = !Object.values(dataset.mapping).includes(field);
    if (text === "/skip" && !optional) { await c.api.sendMessage(agentId, `${field} is required.`); return true; }
    if (!text.trim() && !optional) { await c.api.sendMessage(agentId, `Enter ${field}.`); return true; }
    if (field === dataset.mapping.price && (parsePrice(text) === null || parsePrice(text)! <= 0)) { await c.api.sendMessage(agentId, "Enter a valid price containing a positive number."); return true; }
    if (field === dataset.mapping.unit_type && !/^(studio|[1-9]BHK)$/i.test(normalizeUnitType(text))) { await c.api.sendMessage(agentId, "Enter a unit type such as studio, 1BHK or 2BHK."); return true; }
    const data = { ...existing.data, [field]: text === "/skip" ? "" : text.trim() };
    const fieldIndex = existing.fieldIndex + 1;
    const stage = fieldIndex >= fields.length ? "photos" : "fields";
    await store.listingDrafts.updateOne(key, { $set: { data, fieldIndex, stage } });
    await askField(c, { ...existing, data, fieldIndex, stage }, dataset);
    return true;
  };
  const sendEngineReply = async (c: Context, text: string, chatId: number, name: string | null) => {
    const reply = await engine.handleMessage({ botId, channel: TELEGRAM_CHANNEL, chatId: String(chatId), text, customerName: name });
    await sendListingCards(c.api, chatId, reply.listings, datasetDir);
    if (reply.text) await c.api.sendMessage(chatId, reply.text, reply.actions?.length ? { reply_markup: new InlineKeyboard(reply.actions.map((action) => [{ text: CHOICE_LABELS[action], callback_data: `choice:${action}` }])) } : undefined);
  };

  bot.on("message:text", async (c) => {
    if (!active()) return;
    const text = c.message.text.trim();
    const from = c.from;
    const link = LINK_COMMAND.exec(text);
    const current = await freshBot();
    if (!current) return;
    const code = (link?.[1] ?? text).toUpperCase();
    if (from && current.propertyAgent.linkCode && (link || code === current.propertyAgent.linkCode)) {
      const linked = await store.bots.findOneAndUpdate(
        { _id: botId, "propertyAgent.linkCode": code, "propertyAgent.linkCodeExpiresAt": { $gt: now() } },
        { $set: { "propertyAgent.telegramId": from.id, "propertyAgent.name": [from.first_name, from.last_name].filter(Boolean).join(" ") || null, "propertyAgent.linkCode": null, "propertyAgent.linkCodeExpiresAt": null } },
      );
      await c.reply(linked ? "You are now the Property Agent for this bot. I will send you viewing requests here." : "That code is invalid or has expired. Ask the operator for a new one.");
      return;
    }
    if (link) { await c.reply("That code is invalid or has expired. Ask the operator for a new one."); return; }

    if (from && await handleDraftText(c, current, text, from.id)) return;

    const chatId = String(c.chat.id);
    await serial(chatId, async () => {
      try {
        await c.replyWithChatAction("typing").catch(() => undefined);
        await sendEngineReply(c, text === "/start" ? "Hi" : text, c.chat.id, [from?.first_name, from?.last_name].filter(Boolean).join(" ") || null);
      } catch {
        await c.reply(FAILURE).catch(() => undefined);
      }
    });
  });

  bot.on("callback_query:data", async (c) => {
    if (c.callbackQuery.data.startsWith("draft:") && active()) {
      const current = await freshBot();
      const key = draftKey(c.from.id);
      const draft = await store.listingDrafts.findOne(key);
      if (!current || current.propertyAgent.telegramId !== c.from.id || !draft) { await c.answerCallbackQuery({ text: "No active Listing draft." }); return; }
      const action = c.callbackQuery.data.slice(6);
      if (action === "cancel") { await store.listingDrafts.deleteOne(key); await c.answerCallbackQuery({ text: "Cancelled" }); await c.api.sendMessage(c.from.id, "Listing draft cancelled."); return; }
      const dataset = await store.datasets.findOne({ _id: draft.datasetId });
      if (!dataset?.mapping) { await c.answerCallbackQuery({ text: "Dataset unavailable." }); return; }
      if (action === "edit") { await store.listingDrafts.updateOne(key, { $set: { stage: "edit" } }); await c.answerCallbackQuery(); await c.api.sendMessage(c.from.id, `Which field? ${dataset.fields.join(", ")}`); return; }
      if (action !== "save" || draft.stage !== "summary" || !draft.images.length) { await c.answerCallbackQuery({ text: "Draft is incomplete." }); return; }
      const mapping = dataset.mapping;
      const required = [mapping.location, mapping.unit_type, mapping.price, mapping.payment];
      if (required.some((field) => !draft.data[field]?.trim()) || !/^(studio|[1-9]BHK)$/i.test(normalizeUnitType(draft.data[mapping.unit_type] ?? "")) || (parsePrice(draft.data[mapping.price] ?? "") ?? 0) <= 0 || draft.images.length > 6) {
        await c.answerCallbackQuery({ text: "Draft fields need correction before Save." });
        return;
      }
      const imagePaths = draft.images.map((name) => `images/${name}`);
      const data = { ...draft.data, [mapping.images]: imagePaths.join("|") };
      const index = (await store.rows.find({ datasetId: draft.datasetId }).sort({ index: -1 }).limit(1).next())?.index ?? 0;
      await store.rows.insertOne({ datasetId: draft.datasetId, index: index + 1, data, location: data[mapping.location]!, unitType: normalizeUnitType(data[mapping.unit_type]!), price: parsePrice(data[mapping.price]!), images: imagePaths, source: "chat" });
      await store.datasets.updateOne({ _id: draft.datasetId }, { $inc: { rowCount: 1 } });
      await store.listingDrafts.deleteOne(key);
      await c.answerCallbackQuery({ text: "Saved" });
      await c.api.sendMessage(c.from.id, "Listing saved and available in Customer search.");
      return;
    }
    const choice = CHOICE_BUTTON.exec(c.callbackQuery.data);
    if (choice && active()) {
      await c.answerCallbackQuery().catch(() => undefined);
      await serial(String(c.from.id), () => sendEngineReply(c, CHOICE_LABELS[choice[1] as keyof typeof CHOICE_LABELS], c.from.id, [c.from.first_name, c.from.last_name].filter(Boolean).join(" ") || null));
      return;
    }
    const locationChoice = LOCATION_BUTTON.exec(c.callbackQuery.data);
    if (locationChoice && active()) {
      const current = await freshBot();
      if (current?.propertyAgent.telegramId !== c.from.id) { await c.answerCallbackQuery({ text: "Only the Property Agent can use this." }); return; }
      const id = new ObjectId(locationChoice[1]!);
      const appointment = await store.appointments.findOne({ _id: id, botId, state: "confirmed", pendingLocation: { $ne: null } });
      if (!appointment?.pendingLocation || appointment.pendingLocation.token !== locationChoice[2]) { await c.answerCallbackQuery({ text: "That pin is no longer waiting for review." }); return; }
      if (locationChoice[3] === "again") {
        await store.appointments.updateOne({ _id: id, state: "confirmed" }, { $set: { pendingLocation: null } });
        await c.answerCallbackQuery({ text: "Send another pin." });
        await promptLocation(c.api, c.from.id, appointment, timezone);
        return;
      }
      const moved = await transitionAppointment(store, id, "location-shared", { pendingLocation: null }, now);
      await c.answerCallbackQuery({ text: moved.ok ? "Location shared" : "Already handled" });
      if (!moved.ok) return;
      await tellCustomer(c.api, moved.appointment, `Here is the location for your viewing of ${when(moved.appointment, timezone)}:`);
      if (moved.appointment.customer.channel === TELEGRAM_CHANNEL) await c.api.sendLocation(Number(moved.appointment.customer.chatId), appointment.pendingLocation.latitude, appointment.pendingLocation.longitude).catch(() => undefined);
      const next = await store.appointments.find({ botId, state: "confirmed" }).sort({ createdAt: 1 }).limit(1).next();
      await c.api.sendMessage(c.from.id, `Location sent for ${when(moved.appointment, timezone)}.`, { reply_markup: { remove_keyboard: true } });
      if (next) {
        const prompt = await promptLocation(c.api, c.from.id, next, timezone);
        await store.appointments.updateOne({ _id: next._id }, { $set: { locationPromptMessageId: prompt.message_id } });
      }
      return;
    }
    const match = APPOINTMENT_BUTTON.exec(c.callbackQuery.data);
    if (!match || !active()) { await c.answerCallbackQuery().catch(() => undefined); return; }
    const current = await freshBot();
    if (!current || current.propertyAgent.telegramId === null || current.propertyAgent.telegramId !== c.from.id) {
      await c.answerCallbackQuery({ text: "Only the Property Agent can answer this request." }).catch(() => undefined);
      return;
    }
    const id = new ObjectId(match[2]!);
    const confirm = match[4] === "yes";
    if (!(await store.appointments.findOne({ _id: id, botId }))) {
      await c.answerCallbackQuery({ text: "That request no longer exists." }).catch(() => undefined);
      return;
    }
    const before = await store.appointments.findOne({ _id: id, botId });
    const wasReschedule = before?.state === "reschedule-requested";
    if (wasReschedule !== (match[1] === "resched") || (wasReschedule && before?.rescheduleToken !== match[3])) { await c.answerCallbackQuery({ text: "That button is no longer current." }); return; }
    const moved = wasReschedule ? await decideReschedule(store, id, confirm, now) : await transitionAppointment(store, id, confirm ? "confirmed" : "declined", {}, now);
    if (!moved.ok) {
      await c.answerCallbackQuery({ text: moved.reason === "not-found" ? "That request no longer exists." : `Already ${moved.current}. Nothing changed.` }).catch(() => undefined);
      return;
    }
    const a = moved.appointment;
    await c.answerCallbackQuery({ text: confirm ? "Confirmed" : "Declined" }).catch(() => undefined);
    await c.editMessageText(`${confirm ? "✅ Confirmed" : "❌ Declined"}: ${when(a, timezone)}`).catch(() => undefined);
    if (wasReschedule) {
      await tellCustomer(c.api, a, confirm ? `Your viewing has been moved to ${when(a, timezone)}.` : `The Property Agent declined the new time. Your original viewing of ${when(a, timezone)} still stands.`);
      return;
    }
    if (!confirm) {
      await tellCustomer(c.api, a, `Sorry, the Property Agent can't do ${when(a, timezone)}. Would another time work?`);
      return;
    }
    await tellCustomer(c.api, a, `Good news: your viewing of ${when(a, timezone)} is confirmed. The Property Agent will share the location shortly.`);
    const earlier = await store.appointments.countDocuments({ botId, state: "confirmed", _id: { $ne: a._id }, createdAt: { $lte: a.createdAt } });
    if (earlier) { await c.api.sendMessage(current.propertyAgent.telegramId, `Location for ${when(a, timezone)} is queued. I will ask for its pin after the earlier viewing.`); return; }
    const prompt = await promptLocation(c.api, current.propertyAgent.telegramId, a, timezone);
    await store.appointments.updateOne({ _id: a._id }, { $set: { locationPromptMessageId: prompt.message_id } });
  });

  bot.on("message:location", async (c) => {
    if (!active()) return;
    const current = await freshBot();
    if (!current || current.propertyAgent.telegramId === null || current.propertyAgent.telegramId !== c.from.id) {
      await c.reply("Thanks, but I can only use locations from the Property Agent.");
      return;
    }
    const repliedTo = c.message.reply_to_message?.message_id;
    let target: Appt | null = null;
    if (repliedTo !== undefined) {
      target = (await store.appointments.findOne({ botId, locationPromptMessageId: repliedTo, state: "confirmed" })) ?? null;
      if (!target) { await c.reply("That location request is no longer active. Use the current Share location button or reply to its prompt."); return; }
    } else {
      const open = await store.appointments.find({ botId, state: "confirmed" }).sort({ createdAt: 1 }).toArray();
      if (open.length === 0) { await c.reply("No confirmed viewing is waiting for a location."); return; }
      target = open[0]!;
    }
    const pinToken = randomUUID().replace(/-/g, "").slice(0, 12);
    await store.appointments.updateOne({ _id: target!._id, botId, state: "confirmed" }, { $set: { pendingLocation: { latitude: c.message.location.latitude, longitude: c.message.location.longitude, token: pinToken } } });
    await c.api.sendLocation(c.from.id, c.message.location.latitude, c.message.location.longitude);
    await c.reply(`Check this pin for ${when(target!, timezone)}. Share it with the Customer?`, { reply_markup: new InlineKeyboard().text("Yes, share", `loc:${target!._id}:${pinToken}:yes`).text("Send again", `loc:${target!._id}:${pinToken}:again`) });
  });

  bot.on("message:photo", async (c) => {
    if (!active() || !c.from) return;
    const current = await freshBot();
    const key = draftKey(c.from.id);
    const draft = await store.listingDrafts.findOne(key);
    if (!current || current.propertyAgent.telegramId !== c.from.id || !draft || draft.stage !== "photos") { await c.reply("Start /addproperty before sending a Listing photo."); return; }
    if (draft.images.length >= 6) { await c.reply("Six photos is the limit. Type /done to review."); return; }
    try {
      const photo = c.message.photo.at(-1)!;
      const bytes = ctx.downloadPhoto ? await ctx.downloadPhoto(photo.file_id, current.token) : await (async () => {
        const file = await c.api.getFile(photo.file_id);
        if (!file.file_path) throw new Error("Photo path unavailable");
        const response = await fetch(`https://api.telegram.org/file/bot${current.token}/${file.file_path}`);
        if (!response.ok) throw new Error("Photo download failed");
        return new Uint8Array(await response.arrayBuffer());
      })();
      if (bytes.length < 4 || bytes.length > 20_000_000 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("A JPEG photo under 20 MB is required");
      const name = `chat-${randomUUID()}.jpg`;
      await mkdir(join(datasetDir, "images"), { recursive: true });
      await writeFile(join(datasetDir, "images", name), bytes);
      await store.listingDrafts.updateOne(key, { $push: { images: name } });
      await c.reply(`Photo ${draft.images.length + 1} saved. Send another or type /done.`);
    } catch { await c.reply("I couldn't save that photo. Please send it again."); }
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
  downloadPhoto?: HandlerContext["downloadPhoto"];
  createBot?: (token: string) => Bot;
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
      installHandlers(bot, { store, engine: options.engine, botId: id, datasetDir: options.datasetDir, timezone: defaultTimezone, now, downloadPhoto: options.downloadPhoto, isActive: () => running.get(key) === bot });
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
      if (!bot) return;
      await notifyPropertyAgent(store, bot.api, doc, appointment, defaultTimezone, now);
    },

    /** Sends the Property Agent every request made while the bot was stopped. */
    async deliverPending(id: ObjectId): Promise<void> {
      const bot = running.get(String(id));
      const doc = await store.bots.findOne({ _id: id });
      if (!bot || !doc) return;
      for (const a of await store.appointments.find({ botId: id, state: { $in: ["requested", "reschedule-requested"] }, agentNotifiedAt: null }).toArray()) {
        await notifyPropertyAgent(store, bot.api, doc, a as AppointmentDoc & { _id: ObjectId }, defaultTimezone, now).catch(() => undefined);
      }
    },
  };
  return manager;
}
