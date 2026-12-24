import { createReadStream } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomInt } from "node:crypto";
import ejs from "ejs";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { ObjectId } from "mongodb";
import { authenticate, challenge, crossOrigin } from "../dashboard/auth.ts";
import { badRequest, field, notFound, parseId, type Form } from "../dashboard/http.ts";
import type { Database, UserDoc } from "../db.ts";
import { formatInstant } from "../time.ts";
import { DatasetError, HOLD_LABELS, existingDatasetFile, guessMapping, importDataset, parseDatasetText, saveUpload } from "./dataset.ts";
import { currentListingIds } from "./appointments.ts";
import type { Engine } from "./engine.ts";
import type { BotManager } from "./telegram.ts";
import { canRetryNotice, deliveryStatus, reconcileDelivery } from "./delivery.ts";
import { isPilotOperator, type Pilot } from "./pilot.ts";
import { APPOINTMENT_MODES, PURGE_COLLECTIONS, PurgeError, countSubjectCopies, parseSubject, purgeCustomer, type AppointmentMode } from "./purge.ts";
import { createTakeover, type Takeover } from "./takeover.ts";
import { CONSENT_UNDEFINED, deleteBotCrmRefs, spoolCrmCsv, streamCrmExport, type BlockedRow, type ConsentSource } from "./crm-handoff.ts";
import { APPOINTMENT_STATES, DEFAULT_PERSONA, DELIVERY_KINDS, FIELD_ROLES, RESCHEDULE_DELIVERY_KINDS, type AgentBotDoc, type AgentsStore, type DeliveryKind, type FieldMapping } from "./types.ts";

const VIEWS = fileURLToPath(new URL("./views/", import.meta.url));
const IMAGE_TYPES: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".gif": "image/gif" };
const PAGE_SIZE = 20;
const LINK_CODE_MINUTES = 15;

export type AgentsOptions = {
  database: Database;
  store: AgentsStore;
  engine: Pick<Engine, "handleMessage" | "resetChat">;
  /** Runs the bots on Telegram; without it the console can still define bots and test chat. */
  manager?: BotManager;
  datasetDir: string;
  defaultTimezone: string;
  listingMaxAgeDays?: number;
  voicePage?: boolean;
  pilot?: Pilot;
  /** Current consent reference per CRM handoff row; unset until the owner defines consent, which blocks every row (#69). */
  crmConsent?: ConsentSource;
  now?: () => Date;
  /** The per-chat human takeover gate (#67); defaults to one over the same store. */
  takeover?: Takeover;
};

declare module "fastify" {
  interface FastifyInstance {
    /** Whether the Agents console exists, for the dashboard nav. */
    agentsPage: boolean;
  }
}

const TAKEOVER_MESSAGES: Record<string, string> = {
  claimed: "You own this chat. Automated replies, cards and notices are paused.",
  resumed: "Automation resumed. The bot answers the customer's next message.",
  cleared: "Opt-out cleared. Automation stays paused until someone resumes it.",
  "owned-by-other": "Someone else owns this chat. Nothing changed.",
  stale: "This chat changed since the page loaded. Nothing changed; check it and try again.",
  "reason-required": "Give a reason for resuming automation.",
  "not-paused": "This chat is not paused.",
  "not-owner": "Only the chat's owner or an admin can resume it.",
  suppressed: "The customer opted out. Clear the opt-out with renewed permission before resuming.",
  "admin-only": "Only an admin can clear an opt-out.",
  "note-required": "Record the customer's renewed permission to clear the opt-out.",
  "not-suppressed": "This chat has no opt-out to clear.",
};

/** The token with all but its last four characters hidden. */
export function maskToken(token: string): string {
  return token ? `••••••••${token.slice(-4)}` : "";
}

export const agentsRoutes: FastifyPluginAsync<AgentsOptions> = async (app, options) => {
  const { database, store, engine, manager, datasetDir, defaultTimezone, listingMaxAgeDays, now = () => new Date() } = options;
  const takeover = options.takeover ?? createTakeover({ store, now });

  app.decorateRequest("user", null as unknown as UserDoc);
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  // The console manages a single shared agency's listings, credentials and customer records.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("cache-control", "private, no-store");
    if (request.method === "POST" && crossOrigin(request)) return reply.code(403).send("Open the console to submit this request.");
    const user = await authenticate(database, request.headers.authorization);
    if (!user) return challenge(reply);
    if (options.pilot ? !isPilotOperator(user, options.pilot) : !user.isAdmin) {
      return reply.code(403).send("Only property workspace operators can access this page.");
    }
    request.user = user;
  });

  const page = async (reply: FastifyReply, view: string, data: Record<string, unknown>, code = 200) => {
    const html = await ejs.renderFile(`${VIEWS}${view}.ejs`, {
      activeSection: "agents", viewer: reply.request.user, voicePage: options.voicePage === true, agentsPage: true, pilot: options.pilot !== undefined,
      shown: (d: Date) => formatInstant(d, defaultTimezone), mask: maskToken, errors: [] as string[], ...data,
    });
    return reply.code(code).type("text/html; charset=utf-8").send(html);
  };

  const ownBot = async (id: string) => {
    const _id = parseId(id);
    return _id ? ((await store.bots.findOne({ _id })) as (AgentBotDoc & { _id: ObjectId }) | null) : null;
  };
  const statusOf = (bot: AgentBotDoc & { _id: ObjectId }) => manager?.status(bot._id) ?? { state: bot.enabled ? "running" : "stopped" as const };

  async function datasetFiles() {
    try {
      const names = (await readdir(datasetDir)).filter((name) => [".csv", ".json"].includes(extname(name).toLowerCase()));
      const files = await Promise.all(names.map((name) => existingDatasetFile(datasetDir, name)));
      return names.filter((_name, index) => files[index]).sort();
    } catch {
      return [];
    }
  }

  // ---- Bots ----
  app.get("/", async (_request, reply) => {
    const [bots, datasets] = await Promise.all([store.bots.find().sort({ createdAt: -1 }).toArray(), store.datasets.find().sort({ importedAt: -1 }).toArray()]);
    return page(reply, "index", { bots, datasets, statusOf, datasetName: (id: ObjectId | null) => datasets.find((d) => id && d._id.equals(id))?.name ?? "–" });
  });

  const botForm = async (reply: FastifyReply, bot: Partial<AgentBotDoc> & { token?: string }, extra: { isNew: boolean; errors?: string[]; id?: string }, code = 200) => {
    const datasets = await store.datasets.find().sort({ name: 1 }).toArray();
    return page(reply, "bot", { bot, datasets, ...extra, status: extra.id ? statusOf(bot as AgentBotDoc & { _id: ObjectId }) : { state: "stopped" }, manager: manager !== undefined }, code);
  };

  app.get("/bots/new", async (_request, reply) => botForm(reply, { name: "", guide: "", persona: DEFAULT_PERSONA, datasetId: null }, { isNew: true }));

  /** Reads and checks the bot form; the bot to save, or the problems to show with the input kept. */
  function readBotForm(body: Form, existing: AgentBotDoc | null) {
    const errors: string[] = [];
    const name = field(body, "name");
    if (!name) errors.push("Give the bot a name.");
    const token = field(body, "token") || existing?.token || "";
    if (!token) errors.push("Enter the Telegram token from BotFather.");
    else if (!/^\d+:[\w-]{10,}$/.test(token)) errors.push("That does not look like a Telegram bot token (expected 123456:ABC...).");
    const temperature = Number(field(body, "temperature") || DEFAULT_PERSONA.temperature);
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) errors.push("Temperature must be between 0 and 2.");
    const maxResults = Number(field(body, "maxResults") || DEFAULT_PERSONA.maxResults);
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 10) errors.push("Max results per reply must be a whole number from 1 to 10.");
    const datasetRaw = field(body, "datasetId");
    const datasetId = datasetRaw ? parseId(datasetRaw) : null;
    if (datasetRaw && !datasetId) errors.push("Choose a Dataset from the list.");
    return {
      errors,
      values: {
        name, token, datasetId, guide: (body?.guide ?? "").replace(/\r\n/g, "\n"),
        persona: {
          tone: field(body, "tone") || DEFAULT_PERSONA.tone, language: field(body, "language") || DEFAULT_PERSONA.language,
          model: field(body, "model"), temperature, maxResults,
        },
      },
    };
  }

  app.post<{ Body: Form }>("/bots", async (request, reply) => {
    const { errors, values } = readBotForm(request.body, null);
    if (values.datasetId && !(await store.datasets.findOne({ _id: values.datasetId }))) errors.push("That Dataset does not exist.");
    if (errors.length) return botForm(reply, { ...values, token: "" }, { isNew: true, errors }, 400);
    const at = now();
    const { insertedId } = await store.bots.insertOne({
      ...values, enabled: false, createdAt: at, updatedAt: at,
      propertyAgent: { telegramId: null, name: null, linkCode: null, linkCodeExpiresAt: null },
    });
    return reply.redirect(`/agents/bots/${insertedId}`, 303);
  });

  app.get<{ Params: { id: string }; Querystring: { saved?: string } }>("/bots/:id", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    const linkLive = bot.propertyAgent.linkCode !== null && (bot.propertyAgent.linkCodeExpiresAt?.getTime() ?? 0) > now().getTime();
    return page(reply, "bot", {
      bot, datasets: await store.datasets.find().sort({ name: 1 }).toArray(), isNew: false, id: String(bot._id), status: statusOf(bot),
      manager: manager !== undefined, linkLive, saved: request.query.saved === "1",
    });
  });

  app.post<{ Params: { id: string }; Body: Form }>("/bots/:id", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    const { errors, values } = readBotForm(request.body, bot);
    if (values.datasetId && !(await store.datasets.findOne({ _id: values.datasetId }))) errors.push("That Dataset does not exist.");
    if (errors.length) return botForm(reply, { ...bot, ...values, token: bot.token }, { isNew: false, errors, id: String(bot._id) }, 400);
    await store.bots.updateOne({ _id: bot._id }, { $set: { ...values, updatedAt: now() } });
    // Only the token needs the Telegram connection rebuilt; the rest is read fresh on each message.
    if (values.token !== bot.token) await manager?.reload(bot._id);
    return reply.redirect(`/agents/bots/${bot._id}?saved=1`, 303);
  });

  app.post<{ Params: { id: string } }>("/bots/:id/delete", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    await manager?.stop(bot._id);
    await Promise.all([store.bots.deleteOne({ _id: bot._id }), store.messages.deleteMany({ botId: bot._id }), store.chatStates.deleteMany({ botId: bot._id }), store.listingDrafts.deleteMany({ botId: bot._id }), store.appointments.deleteMany({ botId: bot._id }), store.takeovers.deleteMany({ botId: bot._id }), deleteBotCrmRefs(store, bot._id)]);
    return reply.redirect("/agents", 303);
  });

  for (const action of ["start", "stop"] as const) {
    app.post<{ Params: { id: string } }>(`/bots/:id/${action}`, async (request, reply) => {
      const bot = await ownBot(request.params.id);
      if (!bot) return notFound(reply);
      if (!manager) return badRequest(reply, "Telegram bots are not enabled in this app.");
      if (action === "start") await manager.start(bot._id); else await manager.stop(bot._id);
      return reply.redirect(`/agents/bots/${bot._id}`, 303);
    });
  }

  app.post<{ Params: { id: string } }>("/bots/:id/link-code", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    const code = Array.from({ length: 6 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[randomInt(32)]).join("");
    await store.bots.updateOne({ _id: bot._id }, { $set: { "propertyAgent.linkCode": code, "propertyAgent.linkCodeExpiresAt": new Date(now().getTime() + LINK_CODE_MINUTES * 60_000) } });
    return reply.redirect(`/agents/bots/${bot._id}`, 303);
  });

  app.post<{ Params: { id: string } }>("/bots/:id/unlink", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    await store.bots.updateOne({ _id: bot._id }, { $set: { "propertyAgent": { telegramId: null, name: null, linkCode: null, linkCodeExpiresAt: null } } });
    return reply.redirect(`/agents/bots/${bot._id}`, 303);
  });

  // ---- Test chat (no Telegram) ----
  app.post<{ Params: { id: string }; Body: { text?: unknown; requestId?: unknown } }>("/bots/:id/test-chat", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    const text = typeof request.body?.text === "string" ? request.body.text.trim() : "";
    if (!text) return badRequest(reply, "Type a message first.");
    const requestId = request.body.requestId;
    if (requestId !== undefined && (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(requestId))) {
      return badRequest(reply, "Choose a valid request ID.");
    }
    try {
      const result = await engine.handleMessage({ botId: bot._id, channel: "console", chatId: String(request.user._id), text, customerName: request.user.username, ...(requestId ? { requestId } : {}) });
      return { text: result.text, listings: result.listings };
    } catch (error) {
      app.log.error(error, "Test chat failed");
      return reply.code(502).send({ error: "The model could not answer. Check the OpenRouter key and models, then try again." });
    }
  });

  app.post<{ Params: { id: string } }>("/bots/:id/test-chat/reset", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    await engine.resetChat(bot._id, "console", String(request.user._id));
    return { ok: true };
  });

  // ---- Chat logs ----
  app.get<{ Params: { id: string }; Querystring: { page?: string; chat?: string; channel?: string; takeover?: string } }>("/bots/:id/logs", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    const pageNumber = Math.max(1, Math.floor(Number(request.query.page)) || 1);
    const chat = request.query.chat?.trim() ?? "";
    const channel = request.query.channel?.trim() ?? "";
    const filter = { botId: bot._id, ...(chat ? { chatId: chat } : {}), ...(chat && channel ? { channel } : {}) };
    // #96: after a purge the opt-out lives on in a marker, not the takeover record; show it either way.
    const status = chat && channel ? await takeover.status({ botId: bot._id, channel, chatId: chat }) : { takeover: null, fromMarker: false };
    const chatTakeover = status.takeover;
    const optOutFromMarker = status.fromMarker;
    const takeoverMessage = TAKEOVER_MESSAGES[request.query.takeover ?? ""];
    const [total, messages, chats] = await Promise.all([
      store.messages.countDocuments(filter),
      store.messages.find(filter).sort({ createdAt: -1, _id: -1 }).skip((pageNumber - 1) * PAGE_SIZE).limit(PAGE_SIZE).toArray(),
      store.messages.aggregate<{ _id: { channel: string; chatId: string }; count: number; last: Date }>([
        { $match: { botId: bot._id } }, { $group: { _id: { channel: "$channel", chatId: "$chatId" }, count: { $sum: 1 }, last: { $max: "$createdAt" } } }, { $sort: { last: -1 } }, { $limit: 50 },
      ]).toArray(),
    ]);
    const ids = messages.flatMap((m) => m.listingIds);
    const rows = ids.length ? await store.rows.find({ _id: { $in: ids } }).toArray() : [];
    const dataset = bot.datasetId ? await store.datasets.findOne({ _id: bot.datasetId }) : null;
    const listingLabel = (id: ObjectId) => {
      const row = rows.find((r) => r._id.equals(id));
      return row ? `${row.location} · ${row.unitType} · ${dataset?.mapping ? row.data[dataset.mapping.price] : row.price}${row.sourceRetired ? " · Withdrawn" : row.archived ? " · Archived" : ""}` : "(listing unavailable)";
    };
    return page(reply, "logs", { bot, messages, chats, chat, channel, chatTakeover, optOutFromMarker, takeoverMessage, total, pageNumber, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), listingLabel });
  });

  // ---- Human takeover (#67) ----
  app.post<{ Params: { id: string }; Body: Form }>("/bots/:id/takeover", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    const channel = field(request.body, "channel");
    const chatId = field(request.body, "chatId");
    const action = field(request.body, "action");
    const revision = Number(field(request.body, "revision"));
    if (!channel || !chatId || !["claim", "resume", "clear"].includes(action) || !Number.isSafeInteger(revision) || revision < 0) {
      return badRequest(reply, "Choose a chat and a valid takeover action.");
    }
    const key = { botId: bot._id, channel, chatId };
    const actor = { kind: "operator" as const, id: String(request.user._id), name: request.user.username, admin: request.user.isAdmin === true };
    const result = action === "claim" ? await takeover.claim(key, actor, revision)
      : action === "resume" ? await takeover.resume(key, actor, { reason: field(request.body, "reason"), revision })
      : await takeover.clearSuppression(key, actor, { note: field(request.body, "note"), revision });
    const outcome = result.ok ? ({ claim: "claimed", resume: "resumed", clear: "cleared" } as Record<string, string>)[action] : result.reason;
    return reply.redirect(`/agents/bots/${bot._id}/logs?channel=${encodeURIComponent(channel)}&chat=${encodeURIComponent(chatId)}&takeover=${outcome}`, 303);
  });

  // ---- Appointments ----
  app.post<{ Params: { id: string; appointmentId: string }; Body: Form }>("/bots/:id/appointments/:appointmentId/retry", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    const appointmentId = parseId(request.params.appointmentId);
    const recipient = field(request.body, "recipient");
    if (!bot || !appointmentId) return notFound(reply);
    if (!["agent", "decision", "locationNotice", "locationPrompt", "reschedule", "rescheduleDecision"].includes(recipient)) return badRequest(reply, "Choose a valid delivery notice.");
    if (!manager) return badRequest(reply, "Telegram delivery retry is unavailable while the bot is stopped.");
    const result = await manager.retryNotification(bot._id, appointmentId, recipient as DeliveryKind);
    return reply.redirect(`/agents/bots/${bot._id}/appointments?delivery=${result}`, 303);
  });

  app.post<{ Params: { id: string; appointmentId: string }; Body: Form }>("/bots/:id/appointments/:appointmentId/reconcile", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    const appointmentId = parseId(request.params.appointmentId);
    if (!bot || !appointmentId) return notFound(reply);
    const recipient = field(request.body, "recipient");
    const outcome = field(request.body, "outcome");
    const attempt = Number(field(request.body, "attempt"));
    const messageId = Number(field(request.body, "messageId")) || null;
    if (![...DELIVERY_KINDS, ...RESCHEDULE_DELIVERY_KINDS].includes(recipient as DeliveryKind) || (outcome !== "sent" && outcome !== "failed") || !Number.isSafeInteger(attempt) || attempt < 1) {
      return badRequest(reply, "Choose a valid delivery attempt and verified outcome.");
    }
    if (recipient === "locationPrompt" && outcome === "sent" && (!messageId || !Number.isSafeInteger(messageId) || messageId < 1)) {
      return badRequest(reply, "Enter the Telegram message ID of the delivered location prompt.");
    }
    const updated = await reconcileDelivery(store, bot._id, appointmentId, recipient as DeliveryKind, outcome, attempt, messageId);
    return reply.redirect(`/agents/bots/${bot._id}/appointments?delivery=${updated ? "reconciled" : "unavailable"}`, 303);
  });

  app.get<{ Params: { id: string }; Querystring: { state?: string; delivery?: string } }>("/bots/:id/appointments", async (request, reply) => {
    const bot = await ownBot(request.params.id);
    if (!bot) return notFound(reply);
    const state = (APPOINTMENT_STATES as readonly string[]).includes(request.query.state ?? "") ? request.query.state! : "";
    const appointments = await store.appointments.find({ botId: bot._id, ...(state ? { state: state as never } : {}) }).sort({ createdAt: -1, _id: -1 }).limit(200).toArray();
    const deliveryMessage = ({
      sent: "Notification sent.",
      failed: "Telegram rejected the notification. You can retry it below.",
      "needs-review": "Check Telegram and record the verified delivery outcome below.",
      reconciled: "Verified delivery outcome recorded.",
      unavailable: "This delivery attempt is unavailable for the requested action.",
    } as Record<string, string>)[request.query.delivery ?? ""];
    return page(reply, "appointments", {
      bot, appointments, state, states: APPOINTMENT_STATES, deliveryMessage, kinds: [...DELIVERY_KINDS, ...RESCHEDULE_DELIVERY_KINDS], deliveryStatus, canRetryNotice,
      managerRunning: manager?.isRunning(bot._id) === true,
      availableListings: await currentListingIds(store, appointments, listingMaxAgeDays, now()),
    });
  });

  // ---- CRM handoff (#69): admin-only download, no CRM is called ----
  const CRM_BLOCKED_SHOWN = 200;
  const crmAdminOnly = async (request: { user: UserDoc }, reply: FastifyReply) => {
    if (!request.user.isAdmin) return reply.code(403).type("text/plain").send("Only admins can export the CRM handoff.");
  };

  app.get("/crm-handoff", { onRequest: crmAdminOnly }, async (_request, reply) => {
    // Counts every row but keeps only the blocked rows the page shows (#99).
    const blocked: BlockedRow[] = [];
    const totals = await streamCrmExport(store, { blocked: (row) => { if (blocked.length < CRM_BLOCKED_SHOWN) blocked.push(row); } }, options.crmConsent ? { consent: options.crmConsent } : {});
    return page(reply, "crm-handoff", { result: { ...totals, blockedShown: blocked }, consentNotice: totals.consentDefined ? "" : CONSENT_UNDEFINED });
  });

  app.get("/crm-handoff.csv", { onRequest: crmAdminOnly }, async (_request, reply) => {
    // Spooled to a private temp file and streamed from it, so memory stays bounded and the count headers stay (#99).
    const spool = await spoolCrmCsv(store, options.crmConsent ? { consent: options.crmConsent } : {});
    const body = createReadStream(spool.path);
    body.once("close", () => void spool.cleanup());
    return reply
      .type("text/csv; charset=utf-8")
      .header("content-disposition", 'attachment; filename="crm-handoff-v1.csv"')
      .header("content-length", String(spool.bytes))
      .header("x-crm-exported-rows", String(spool.exported))
      .header("x-crm-blocked-rows", String(spool.blocked))
      .header("x-crm-blocked-reason", spool.consentDefined ? "see console" : "consent source not defined")
      .send(body);
  });

  // ---- Customer data purge (#71): admin-only, every bot, audit holds counts only ----
  const purgeAdminOnly = async (request: { user: UserDoc }, reply: FastifyReply) => {
    if (!request.user.isAdmin) return reply.code(403).type("text/plain").send("Only admins can purge customer data.");
  };
  const purgePage = (reply: FastifyReply, data: Record<string, unknown>, code = 200) =>
    page(reply, "purge", { collections: PURGE_COLLECTIONS, values: { channel: "", chatId: "" }, found: null, result: null, ...data }, code);

  app.get("/purge", { onRequest: purgeAdminOnly }, async (_request, reply) => purgePage(reply, {}));

  // Shows how many copies would be affected, without changing anything.
  app.post<{ Body: Form }>("/purge/preview", { onRequest: purgeAdminOnly }, async (request, reply) => {
    const values = { channel: field(request.body, "channel"), chatId: field(request.body, "chatId") };
    try {
      const subject = parseSubject(values.channel, values.chatId);
      return purgePage(reply, { values: subject, found: await countSubjectCopies(store, subject) });
    } catch (error) {
      if (!(error instanceof PurgeError)) throw error;
      return purgePage(reply, { values, errors: [error.message] }, 400);
    }
  });

  app.post<{ Body: Form }>("/purge", { onRequest: purgeAdminOnly }, async (request, reply) => {
    const values = { channel: field(request.body, "channel"), chatId: field(request.body, "chatId") };
    const mode = field(request.body, "appointments") as AppointmentMode;
    try {
      const subject = parseSubject(values.channel, values.chatId);
      if (!APPOINTMENT_MODES.includes(mode)) throw new PurgeError("Choose whether to de-identify or delete Appointments.");
      if (field(request.body, "confirm") !== "PURGE") throw new PurgeError("Type PURGE to confirm.");
      const result = await purgeCustomer(store, subject, {
        appointments: mode, now, actor: { kind: "operator", userId: String(request.user._id), username: request.user.username },
      });
      return purgePage(reply, { result });
    } catch (error) {
      if (!(error instanceof PurgeError)) throw error;
      return purgePage(reply, { values, errors: [error.message] }, 400);
    }
  });

  // ---- Datasets ----
  app.get("/datasets/new", async (_request, reply) => page(reply, "dataset-new", { files: await datasetFiles(), values: { name: "" } }));

  app.post<{ Body: Form }>("/datasets", { bodyLimit: 10 * 1024 * 1024 }, async (request, reply) => {
    const name = field(request.body, "name");
    const existing = field(request.body, "existing");
    const filename = field(request.body, "filename");
    const content = request.body?.content ?? "";
    const fail = async (message: string, status = 400) => page(reply, "dataset-new", { files: await datasetFiles(), values: { name }, errors: [message] }, status);
    try {
      let sourceFile = existing;
      if (!sourceFile) {
        if (!content.trim()) return fail("Choose a file in the dataset folder, or upload a CSV or JSON file.");
        sourceFile = await saveUpload(datasetDir, filename || "dataset.csv", content);
      }
      const dataset = await importDataset({ store, datasetDir, sourceFile, ...(name ? { name } : {}), listingMaxAgeDays, now });
      return reply.redirect(`/agents/datasets/${dataset._id}`, 303);
    } catch (error) {
      if (error instanceof DatasetError) return fail(error.message, error.status);
      request.log.error({ err: error }, "Dataset publication failed");
      return fail("The import could not be completed. Check the current Dataset before retrying.", 503);
    }
  });

  async function datasetPage(reply: FastifyReply, id: string, extra: { errors?: string[]; selected?: Partial<FieldMapping>; referenceField?: string; code?: number; imported?: boolean } = {}) {
    const _id = parseId(id);
    const dataset = _id ? await store.datasets.findOne({ _id }) : null;
    if (!dataset) return notFound(reply);
    let preview: Record<string, string>[] = [];
    let fields = dataset.fields;
    let fileError = "";
    try {
      const path = await existingDatasetFile(datasetDir, dataset.sourceFile);
      if (!path) throw new DatasetError("The source file could not be read.");
      const parsed = parseDatasetText(await readFile(path, "utf8"), dataset.sourceFile);
      preview = parsed.records.slice(0, 10);
      fields = parsed.fields;
    } catch (error) {
      fileError = error instanceof Error ? error.message : "The source file could not be read.";
    }
    const bots = await store.bots.find({ datasetId: dataset._id }).toArray();
    const chatListings = await store.rows.find({ datasetId: dataset._id, source: "chat" }).sort({ _id: -1 }).limit(50).toArray();
    return page(reply, "dataset", {
      dataset, preview, fields, chatListings, fileError, roles: FIELD_ROLES, holdLabels: HOLD_LABELS, bots, imported: extra.imported === true,
      selected: extra.selected ?? dataset.mapping ?? guessMapping(fields), errors: extra.errors ?? [],
      referenceField: extra.referenceField ?? dataset.referenceField ?? "",
    }, extra.code ?? 200);
  }

  app.get<{ Params: { id: string }; Querystring: { imported?: string } }>("/datasets/:id", async (request, reply) => datasetPage(reply, request.params.id, { imported: request.query.imported === "1" }));

  app.post<{ Params: { id: string }; Body: Form }>("/datasets/:id/mapping", async (request, reply) => {
    const _id = parseId(request.params.id);
    const dataset = _id ? await store.datasets.findOne({ _id }) : null;
    if (!dataset || !_id) return notFound(reply);
    const selected = Object.fromEntries(FIELD_ROLES.map((role) => [role, field(request.body, role)])) as Partial<FieldMapping>;
    const referenceField = typeof request.body?.reference_field === "string" ? field(request.body, "reference_field") : dataset.referenceField;
    try {
      await importDataset({ store, datasetDir, sourceFile: dataset.sourceFile, mapping: selected, ...(referenceField !== undefined ? { referenceField } : {}), datasetId: _id, listingMaxAgeDays, now });
    } catch (error) {
      if (error instanceof DatasetError) return datasetPage(reply, request.params.id, { errors: [error.message], selected, referenceField, code: error.status });
      request.log.error({ err: error }, "Dataset publication failed");
      return datasetPage(reply, request.params.id, { errors: ["The import could not be completed. Check the current Dataset before retrying."], selected, referenceField, code: 503 });
    }
    return reply.redirect(`/agents/datasets/${_id}?imported=1`, 303);
  });

  app.post<{ Params: { id: string } }>("/datasets/:id/reimport", async (request, reply) => {
    const _id = parseId(request.params.id);
    const dataset = _id ? await store.datasets.findOne({ _id }) : null;
    if (!dataset || !_id) return notFound(reply);
    try {
      await importDataset({ store, datasetDir, sourceFile: dataset.sourceFile, datasetId: _id, listingMaxAgeDays, now });
    } catch (error) {
      if (error instanceof DatasetError) return datasetPage(reply, request.params.id, { errors: [error.message], code: error.status });
      request.log.error({ err: error }, "Dataset publication failed");
      return datasetPage(reply, request.params.id, { errors: ["The import could not be completed. Check the current Dataset before retrying."], code: 503 });
    }
    return reply.redirect(`/agents/datasets/${_id}?imported=1`, 303);
  });

  app.post<{ Params: { id: string } }>("/datasets/:id/delete", async (request, reply) => {
    const _id = parseId(request.params.id);
    const dataset = _id ? await store.datasets.findOne({ _id }) : null;
    if (!dataset || !_id) return notFound(reply);
    if (await store.bots.countDocuments({ datasetId: _id })) return datasetPage(reply, request.params.id, { errors: ["A bot still uses this Dataset. Change the bot's Dataset first."], code: 400 });
    await Promise.all([store.datasets.deleteOne({ _id }), store.rows.deleteMany({ datasetId: _id })]);
    return reply.redirect("/agents", 303);
  });

  // ---- Listing images, from the dataset folder only ----
  app.get<{ Params: { "*": string } }>("/files/*", async (request, reply) => {
    const relative = request.params["*"];
    const type = IMAGE_TYPES[extname(relative).toLowerCase()];
    if (!type || !relative.startsWith("images/")) return notFound(reply);
    const path = await existingDatasetFile(datasetDir, relative);
    if (!path) return notFound(reply);
    try {
      // Pilot access can be revoked at any time, so pilot image responses are never cached.
      const cacheControl = options.pilot ? "private, no-store" : "private, max-age=300";
      return reply.type(type).header("cache-control", cacheControl).send(await readFile(path));
    } catch {
      return notFound(reply);
    }
  });
};
