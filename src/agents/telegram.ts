import { access } from "node:fs/promises";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import type { Api } from "grammy";
import { ObjectId } from "mongodb";
import { formatInstant } from "../time.ts";
import { transitionAppointment } from "./appointments.ts";
import { insideFolder } from "./dataset.ts";
import { canRetryNotice, finishDelivery, startDelivery } from "./delivery.ts";
import type { Engine } from "./engine.ts";
import type { AgentBotDoc, AgentsStore, AppointmentDoc, DeliveryKind, Listing } from "./types.ts";

const FAILURE = "Sorry, I couldn't process that. Please try again.";
const APPOINTMENT_BUTTON = /^appt:([0-9a-f]{24}):(yes|no)$/;
const LINK_COMMAND = /^\/link(?:@\w+)?\s+(\S+)/i;
export const TELEGRAM_CHANNEL = "telegram";

export type HandlerContext = {
  store: AgentsStore;
  engine: Pick<Engine, "handleMessage">;
  botId: ObjectId;
  datasetDir: string;
  timezone: string;
  now?: () => Date;
  /** Whether the bot is meant to be answering; a stopped bot ignores any update still in flight. */
  isActive?: () => boolean;
};

/** The caption of a Listing's card, straight from its Dataset row. */
export function cardCaption(listing: Listing): string {
  const lines = [`📍 ${listing.location}`, `🏠 ${listing.unitType}`, `💰 ${listing.priceText}`, `💳 ${listing.payment.trim() ? listing.payment : "Payment terms: not specified"}`];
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

const when = (a: AppointmentDoc, tz: string) => `${a.listingSummary} on ${formatInstant(a.scheduledFor, tz)}`;
type DeliveryResult = "sent" | "failed" | "needs-review" | "unavailable";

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
    const rejected = error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500;
    const status = rejected ? "failed" : "needs-review";
    await finishDelivery(store, id, kind, attempt, status, now, rejected ? "Telegram rejected the message." : "Telegram delivery could not be verified.");
    return status;
  }
  return await finishDelivery(store, id, kind, attempt, "sent", now, null, evidence ?? {}) ? "sent" : "unavailable";
}

function tellCustomer(
  store: AgentsStore, api: Pick<Api, "sendMessage">, appointment: AppointmentDoc & { _id: ObjectId },
  kind: "decision" | "locationNotice", timezone: string, now: () => Date,
): Promise<DeliveryResult> {
  if (appointment.customer.channel !== TELEGRAM_CHANNEL) return Promise.resolve("unavailable");
  const viewing = when(appointment, timezone);
  const text = kind === "locationNotice" ? `That location is for your viewing of ${viewing}.`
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

async function promptPropertyAgentForLocation(store: AgentsStore, api: Pick<Api, "sendMessage">, bot: AgentBotDoc, appointment: AppointmentDoc & { _id: ObjectId }, timezone: string, now: () => Date): Promise<DeliveryResult> {
  const agentId = bot.propertyAgent.telegramId;
  if (agentId === null) return "unavailable";
  return deliver(store, appointment._id, "locationPrompt", now, async () => {
    const message = await api.sendMessage(agentId, `Please share the apartment's location for ${when(appointment, timezone)}: reply to this message with a Telegram location pin.`, { reply_markup: { force_reply: true } });
    return { locationPromptMessageId: message.message_id };
  });
}

/** Wires one grammY bot to the engine, the linking code and the Property Agent's buttons and location pins. */
export function installHandlers(bot: Bot, ctx: HandlerContext): void {
  const { store, engine, botId, datasetDir, timezone, now = () => new Date() } = ctx;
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

    const chatId = String(c.chat.id);
    await serial(chatId, async () => {
      try {
        await c.replyWithChatAction("typing").catch(() => undefined);
        const reply = await engine.handleMessage({
          botId, channel: TELEGRAM_CHANNEL, chatId, text: text === "/start" ? "Hi" : text,
          requestId: String(c.message.message_id),
          customerName: [from?.first_name, from?.last_name].filter(Boolean).join(" ") || null,
        });
        if (reply.text) await c.reply(reply.text);
        await sendListingCards(c.api, c.chat.id, reply.listings, datasetDir);
      } catch {
        await c.reply(FAILURE).catch(() => undefined);
      }
    });
  });

  bot.on("callback_query:data", async (c) => {
    const match = APPOINTMENT_BUTTON.exec(c.callbackQuery.data);
    if (!match || !active()) { await c.answerCallbackQuery().catch(() => undefined); return; }
    const current = await freshBot();
    if (!current || current.propertyAgent.telegramId === null || current.propertyAgent.telegramId !== c.from.id) {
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
      await c.answerCallbackQuery({ text: moved.reason === "not-found" ? "That request no longer exists." : `Already ${moved.current}. Nothing changed.` }).catch(() => undefined);
      return;
    }
    const a = moved.appointment;
    await c.answerCallbackQuery({ text: confirm ? "Confirmed" : "Declined" }).catch(() => undefined);
    await c.editMessageText(`${confirm ? "✅ Confirmed" : "❌ Declined"}: ${when(a, timezone)}`).catch(() => undefined);
    try {
      await tellCustomer(store, c.api, a, "decision", timezone, now);
    } finally {
      if (confirm) await promptPropertyAgentForLocation(store, c.api, current, a, timezone, now);
    }
  });

  bot.on("message:location", async (c) => {
    if (!active()) return;
    const current = await freshBot();
    if (!current || current.propertyAgent.telegramId === null || current.propertyAgent.telegramId !== c.from.id) {
      await c.reply("Thanks, but I can only use locations from the Property Agent.");
      return;
    }
    await serial("location-delivery", async () => {
      const repliedTo = c.message.reply_to_message?.message_id;
      const open = await store.appointments.find({
        botId, "customer.channel": TELEGRAM_CHANNEL, state: "confirmed",
        ...(repliedTo === undefined ? {} : { locationPromptMessageId: repliedTo }),
      }).sort({ createdAt: 1 }).limit(10).toArray();
      if (open.length === 0) { await c.reply("No confirmed viewing is waiting for a location."); return; }
      if (open.length > 1) {
        await c.reply(`Several viewings are waiting for a location:\n${open.map((a) => `• ${when(a, timezone)}`).join("\n")}\nReply to the prompt of the one you mean with the pin.`);
        return;
      }
      const appointment = open[0]!;
      if (appointment.delivery?.location?.status !== "sent") {
        const result = await deliver(store, appointment._id, "location", now, async () => {
          await c.api.sendLocation(Number(appointment.customer.chatId), c.message.location.latitude, c.message.location.longitude);
        }).catch(() => "needs-review" as const);
        if (result !== "sent") {
          await c.reply(result === "failed"
            ? "Telegram rejected the location. Reply to the original prompt with the pin to retry."
            : "Location delivery is in progress or needs operator review. Check the appointment before sending another pin.");
          return;
        }
      }
      const moved = await transitionAppointment(store, appointment._id, "location-shared", {}, now);
      if (!moved.ok) return;
      await tellCustomer(store, c.api, moved.appointment, "locationNotice", timezone, now);
      await c.reply(`Location sent to the customer for ${when(appointment, timezone)}.`);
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
      installHandlers(bot, { store, engine: options.engine, botId: id, datasetDir: options.datasetDir, timezone: defaultTimezone, now, isActive: () => running.get(key) === bot });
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
      await notifyPropertyAgent(store, bot.api, doc, appointment, defaultTimezone, now);
    },

    /** Sends a pending or rejected notice without changing the appointment state. */
    async retryNotification(id: ObjectId, appointmentId: ObjectId, recipient: DeliveryKind): Promise<DeliveryResult> {
      const bot = running.get(String(id));
      const doc = await store.bots.findOne({ _id: id });
      const appointment = await store.appointments.findOne({ _id: appointmentId, botId: id, "customer.channel": TELEGRAM_CHANNEL });
      if (!bot || !doc || !appointment || !canRetryNotice(appointment, recipient)) return "unavailable";
      if (recipient === "agent") return notifyPropertyAgent(store, bot.api, doc, appointment, defaultTimezone, now);
      if (recipient === "locationPrompt") return promptPropertyAgentForLocation(store, bot.api, doc, appointment, defaultTimezone, now);
      if (recipient === "decision" || recipient === "locationNotice") return tellCustomer(store, bot.api, appointment, recipient, defaultTimezone, now);
      return "unavailable";
    },

    /** Sends the Property Agent every request made while the bot was stopped. */
    async deliverPending(id: ObjectId): Promise<void> {
      const bot = running.get(String(id));
      const doc = await store.bots.findOne({ _id: id });
      if (!bot || !doc) return;
      for (const a of await store.appointments.find({ botId: id, "customer.channel": TELEGRAM_CHANNEL, state: "requested", agentNotifiedAt: null }).toArray()) {
        if (a.delivery?.agent && !canRetryNotice(a, "agent")) continue;
        await notifyPropertyAgent(store, bot.api, doc, a as AppointmentDoc & { _id: ObjectId }, defaultTimezone, now).catch(() => undefined);
      }
    },
  };
  return manager;
}
