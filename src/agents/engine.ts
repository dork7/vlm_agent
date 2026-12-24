import { ObjectId } from "mongodb";
import type { Tool } from "../llm/openrouter.ts";
import { instantToWallClock, todayIn, formatInstant } from "../time.ts";
import { agentSlotTaken, parseViewingTime, requestReschedule, slotHolderFilter } from "./appointments.ts";
import { currentListing, getListing, listingFollowUp, listingFreshness, searchListings, toListing } from "./dataset.ts";
import { asksPaymentTerms, checkListingQuotes, formatListingRent, unlistedPaymentTerms } from "./quotes.ts";
import type { AgentChatMessage, AgentLlm } from "./llm.ts";
import { createTakeover, detectTakeoverTrigger, type Takeover, type TakeoverTrigger } from "./takeover.ts";
import { DELIVERY_KINDS, OPEN_APPOINTMENT_STATES, type AgentBotDoc, type AgentChatStateDoc, type AgentTakeoverDoc, type AgentsStore, type AppointmentDoc, type DatasetDoc, type Listing } from "./types.ts";

export type EngineOptions = {
  store: AgentsStore;
  llm: AgentLlm;
  defaultTimezone: string;
  listingMaxAgeDays?: number;
  now?: () => Date;
  /** The per-chat human takeover gate (#67); defaults to one over the same store. */
  takeover?: Takeover;
  hooks?: {
    /** Called when a Customer asks for a person (H1) or opts out (H4), so the channel can raise it with a human. */
    takeoverRaised?: (takeover: AgentTakeoverDoc, trigger: TakeoverTrigger, bot: AgentBotDoc & { _id: ObjectId }) => Promise<void>;
    /** Called once a viewing request is saved, so the channel can tell the Property Agent. Failures are the hook's to handle. */
    appointmentRequested?: (appointment: AppointmentDoc & { _id: ObjectId }, bot: AgentBotDoc & { _id: ObjectId }) => Promise<void>;
    /** Called once a reschedule request is saved, so the channel can show the Property Agent both times. */
    rescheduleRequested?: (appointment: AppointmentDoc & { _id: ObjectId }, bot: AgentBotDoc & { _id: ObjectId }) => Promise<void>;
  };
};

export type ChatInput = { botId: ObjectId; channel: string; chatId: string; text: string; customerName?: string | null; requestId?: string };
/** Suggested next steps a channel can render as buttons; each label also works as typed text. */
export type ChatAction = "show_another" | "like_this" | "yes_choice" | "no_choice";
export const CHAT_ACTION_LABELS: Record<ChatAction, string> = { show_another: "Show another", like_this: "I like this one", yes_choice: "Yes, that one", no_choice: "No, keep looking" };
/** `suppressed` means the chat is under human takeover: the inbound message was stored and nothing may be sent. */
export type ChatReply = { text: string; listings: Listing[]; actions?: ChatAction[]; suppressed?: boolean };
const SUPPRESSED: ChatReply = { text: "", listings: [], suppressed: true };

/** Most options one search offers, one at a time (ticket 15). */
const MAX_QUEUE = 5;
const SHOW_ANOTHER = /^(show another|next|more|show more|another|another one|no,? keep looking|keep looking|show others)[.!]?$/i;
const LIKE_THIS = /^(i like this one|i like this|i like it|this one)[.!]?$/i;
const CONFIRM_CHOICE = /^(yes|yes,? that one|yes please|correct|that's right|that is right)[.!]?$/i;
const ORDINALS: Record<string, number> = { first: 0, second: 1, third: 2, fourth: 3, fifth: 4, "1st": 0, "2nd": 1, "3rd": 2, "4th": 3, "5th": 4 };
const PICK_ORDINAL = /^(?:i (?:like|want|choose|pick|will take|'ll take) )?(?:the )?(first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)(?: one| option)?[.!]?$/i;

const MAX_HISTORY = 20;
const MAX_ROUNDS = 6;

export class EngineError extends Error {}

export type Engine = ReturnType<typeof createEngine>;

/** The channel-neutral conversation engine: (bot, chat, text) in, reply text plus Listings out. It knows nothing of Telegram. */
export function createEngine(options: EngineOptions) {
  const { store, llm, defaultTimezone, now = () => new Date(), hooks } = options;
  const freshness = () => listingFreshness(options.listingMaxAgeDays, now());
  const takeover = options.takeover ?? createTakeover({ store, now });
  const paused = "This chat is with a person right now, so automated actions are paused.";

  const searchTool: Tool = {
    type: "function",
    function: {
      name: "search_listings",
      description: "Search the Dataset of Listings. Only filter on what the customer said. Prices and payment options you tell the customer must come from these results.",
      parameters: {
        type: "object",
        properties: {
          location: { type: "string", description: "Area or neighbourhood the customer wants, e.g. 'marina'" },
          unit_type: { type: "string", description: "studio, 1BHK, 2BHK, ... (any spelling)" },
          min_price: { type: "number" },
          max_price: { type: "number" },
          sort: { type: "string", enum: ["price_asc", "price_desc"], description: "price_asc for 'cheaper', price_desc for 'more expensive'" },
          limit: { type: "number", description: "How many to return" },
          skip_ids: { type: "array", items: { type: "string" }, description: "Listing ids already shown, to give different ones for 'show more'" },
        },
      },
    },
  };
  const bookTool: Tool = {
    type: "function",
    function: {
      name: "book_appointment",
      description: "Request a viewing of one Listing once the customer is interested and has given a date and time. This only sends a request to the Property Agent; it is not confirmed until they accept.",
      parameters: {
        type: "object",
        properties: {
          listing_id: { type: "string" },
          date: { type: "string", description: "YYYY-MM-DD in the bot's timezone" },
          time: { type: "string", description: "HH:MM, 24-hour, in the bot's timezone" },
        },
        required: ["listing_id", "date", "time"],
      },
    },
  };

  const rescheduleTool: Tool = {
    type: "function",
    function: {
      name: "request_reschedule",
      description: "Ask the Property Agent to move one of this Customer's confirmed viewings to a new date and time. The old time stands until the Property Agent accepts.",
      parameters: {
        type: "object",
        properties: {
          appointment_id: { type: "string", description: "One of this Customer's reschedulable appointment ids" },
          date: { type: "string", description: "YYYY-MM-DD in the bot's timezone" },
          time: { type: "string", description: "HH:MM, 24-hour, in the bot's timezone" },
        },
        required: ["appointment_id", "date", "time"],
      },
    },
  };

  const systemPrompt = (bot: AgentBotDoc, dataset: DatasetDoc | null, locations: string[], unitTypes: string[]) => {
    const today = todayIn(now(), defaultTimezone);
    const clock = instantToWallClock(now(), defaultTimezone);
    return [
      `You are "${bot.name}", a chat assistant that helps customers find homes. Tone: ${bot.persona.tone}. Reply in ${bot.persona.language}.`,
      "## Conversation Guide\n" + (bot.guide.trim() || "Ask where the customer wants a home and whether they want a studio, 1BHK or 2BHK, then show matching listings."),
      dataset?.mapping
        ? `## Dataset\nDataset "${dataset.name}" has ${dataset.rowCount} listings. Fields: ${dataset.fields.join(", ")}. Locations available: ${locations.join(", ") || "none"}. Unit types available: ${unitTypes.join(", ") || "none"}.`
        : "## Dataset\nNo Dataset is connected, so you cannot show listings.",
      [
        "## Rules",
        "- Never invent listings, prices, payment options or photos. Use search_listings and quote prices and payment options exactly as the tool returns them. If a listing has no payment terms, say they are not specified. Earlier results in the conversation may have been withdrawn. Only use active earlier results included in the conversation context. A numeric price with no currency in the mapped price column is in AED.",
        "- Listing photos and a price card are attached automatically for the listings your search returns, so do not paste image links; you may refer to them briefly.",
        "- If the location or unit type is missing, ask for it before searching.",
        "- If nothing current matches, offer to have a Property Agent check availability without promising a match or a callback. Label any alternatives as such.",
        "- Search results are offered to the customer one at a time by code. Ask whether they want another option. When they choose one, the choice is confirmed with them before a viewing is offered. Do not book a listing they have not confirmed.",
        "- When the customer has confirmed a listing and gives a date and time, call book_appointment. If it fails, tell the customer why and ask again.",
        "- To move a confirmed viewing, call request_reschedule with one of this customer's appointment ids. If they have several, ask which one. The old time stands until the Property Agent accepts.",
        "- You cannot confirm, decline or share the exact location of a viewing; only the Property Agent can. After booking say the request is waiting for the Property Agent.",
        `- Today is ${today.weekday} ${today.date}, now ${clock.time}, timezone ${defaultTimezone}. Resolve words like "tomorrow" to a real date.`,
      ].join("\n"),
    ].join("\n\n");
  };

  async function history(bot: AgentBotDoc & { _id: ObjectId }, channel: string, chatId: string, dataset: DatasetDoc | null) {
    const recent = (await store.messages.find({ botId: bot._id, channel, chatId }).sort({ createdAt: -1, _id: -1 }).limit(MAX_HISTORY).toArray()).reverse();
    const ids = recent.flatMap((m) => m.listingIds);
    const rows = ids.length && dataset ? await store.rows.find({ _id: { $in: ids }, datasetId: dataset._id, ...currentListing(freshness()) }).toArray() : [];
    const listings = new Map(rows.map((row) => [String(row._id), toListing(row, dataset?.mapping ?? null)]));
    const messages = recent.map((m): AgentChatMessage => {
      if (m.role === "customer") return { role: "user", content: m.text };
      const shown = m.listingIds.flatMap((id) => {
        const l = listings.get(String(id));
        if (!l) return [];
        return [`id ${l.id}: ${l.location}, ${l.unitType}, ${formatListingRent(l.priceText)}, ${l.payment}`];
      });
      const text = shown.length === m.listingIds.length ? m.text : "[One or more Listings shown in this turn are no longer current.]";
      return { role: "assistant", content: shown.length ? `${text}\n[Listings shown with this reply: ${shown.join(" | ")}]` : text };
    });
    const lastCards = recent.findLast((message) => message.role === "bot" && message.listingIds.length)?.listingIds;
    return { messages, listings, lastCardId: lastCards?.length === 1 ? String(lastCards[0]) : undefined };
  }

  const forLlm = (l: Listing) => ({ id: l.id, location: l.location, unit_type: l.unitType, price: l.priceText, payment: l.payment, details: Object.fromEntries(Object.entries(l.data).filter(([k]) => !/image|photo|picture/i.test(k))) });

  async function runSearch(bot: AgentBotDoc & { _id: ObjectId }, args: Record<string, unknown>) {
    if (!bot.datasetId) return { exactMatch: false, listings: [] as Listing[], result: { error: "No Dataset is connected." } };
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const skip = new Set(Array.isArray(args.skip_ids) ? args.skip_ids.map(String) : []);
    // The queue offers at most this many options, one at a time.
    const limit = Math.max(1, Math.min(num(args.limit) ?? bot.persona.maxResults, bot.persona.maxResults, MAX_QUEUE));
    const filters = {
      location: str(args.location), unitType: str(args.unit_type), minPrice: num(args.min_price), maxPrice: num(args.max_price),
      sort: args.sort === "price_desc" ? ("price_desc" as const) : ("price_asc" as const),
    };
    const window = freshness();
    const find = async (f: typeof filters) => (await searchListings(store, bot.datasetId!, { ...f, limit: limit + skip.size }, window))
      .filter((l) => !skip.has(l.id))
      .slice(0, limit)
      .map((listing) => ({ ...listing, priceText: formatListingRent(listing.priceText) }));
    const exact = await find(filters);
    if (exact.length) return { exactMatch: true, listings: exact, result: { count: exact.length, listings: exact.map(forLlm) } };
    const alternatives: Listing[] = [];
    const relaxations = [{ ...filters, maxPrice: undefined, minPrice: undefined }, { ...filters, unitType: undefined }, { ...filters, location: undefined }];
    for (const relaxed of relaxations) {
      if (JSON.stringify(relaxed) === JSON.stringify(filters)) continue;
      for (const l of await find(relaxed)) if (!alternatives.some((a) => a.id === l.id)) alternatives.push(l);
      if (alternatives.length >= limit) break;
    }
    const closest = alternatives.slice(0, limit);
    return {
      exactMatch: false,
      listings: closest,
      result: { count: 0, note: listingFollowUp, closest_alternatives: closest.map(forLlm) },
    };
  }

  const slotTaken = (at: Date) => `The Property Agent already has a confirmed viewing at ${formatInstant(at, defaultTimezone)}. Ask the Customer for another time.`;

  async function book(bot: AgentBotDoc & { _id: ObjectId }, input: ChatInput, args: Record<string, unknown>) {
    const customerKey = { botId: bot._id, "customer.channel": input.channel, "customer.chatId": input.chatId };
    const id = String(args.listing_id ?? "");
    const listingId = ObjectId.isValid(id) ? new ObjectId(id) : null;
    const at = parseViewingTime(String(args.date ?? ""), String(args.time ?? ""), defaultTimezone);
    // An exact replay returns the original Appointment. The same message can request a separate time.
    const replayKey = input.requestId && listingId && at instanceof Date
      ? { ...customerKey, listingId, scheduledFor: at, requestIds: input.requestId }
      : null;
    const alreadyRequested = (appointment: AppointmentDoc) => ({ ok: true, status: appointment.state, note: "This request already exists." });
    const replay = replayKey && await store.appointments.findOne(replayKey);
    if (replay) return alreadyRequested(replay);
    if (bot.propertyAgent.telegramId === null || !bot.datasetId) return { ok: false, error: "Viewing requests are unavailable right now." };
    if (await takeover.isGated(customerKeyOf(bot, input))) return { ok: false, error: paused };
    const listing = listingId && await getListing(store, bot.datasetId, id, freshness());
    if (!listing) return { ok: false, error: listingFollowUp, unavailableListing: true };
    if (!(at instanceof Date)) return { ok: false, error: at.error };
    if (at.getTime() <= now().getTime()) return { ok: false, error: "That time is in the past. Please choose a future date and time." };
    // Ticket 15: code, not the LLM, enforces that the Customer confirmed this Listing first.
    const chat = await store.chatStates.findOne({ botId: bot._id, channel: input.channel, chatId: input.chatId });
    if (!chat?.confirmedChoices?.some((id) => id.equals(listingId))) {
      return { ok: false, error: "The Customer must choose and confirm this Listing in this chat before a viewing can be requested.", needsConfirmation: true };
    }
    // #88, #92: one confirmed viewing per Property Agent 30-minute window. This Customer's own viewing of this Listing at this
    // time is answered below as a repeat, even when a legacy double-confirmed row of another Customer shares the slot.
    const holders = await store.appointments.find(slotHolderFilter(bot._id, at), { projection: { listingId: 1, customer: 1, scheduledFor: 1 } }).toArray();
    const ownRepeat = holders.some((h) => h.listingId.equals(listingId) && h.customer.channel === input.channel
      && h.customer.chatId === input.chatId && h.scheduledFor.getTime() === at.getTime());
    if (holders.length && !ownRepeat) return { ok: false, slotTaken: true, error: slotTaken(at) };
    const customer = { channel: input.channel, chatId: input.chatId, name: input.customerName ?? null };
    // A viewing waiting on a reschedule decision still holds its current time (#76).
    const activeKey = { ...customerKey, listingId, scheduledFor: at, state: { $in: OPEN_APPOINTMENT_STATES } };
    const appointmentId = new ObjectId();
    const appointment: AppointmentDoc = {
      _id: appointmentId, botId: bot._id, listingId, listingSummary: `${listing.unitType} in ${listing.location}`, customer, scheduledFor: at,
      state: "requested", agentNotifiedAt: null, locationPromptMessageId: null, createdAt: now(), decidedAt: null, locationSharedAt: null,
      delivery: Object.fromEntries(DELIVERY_KINDS.map((kind) => [kind, {
        status: "pending", attempts: 0, lastAttemptAt: null, deliveredAt: null, error: null,
      }])),
    };
    const attachRequest = input.requestId ? { $addToSet: { requestIds: input.requestId } } : {};
    for (let attempt = 0; ; attempt++) {
      try {
        const saved = await store.appointments.findOneAndUpdate(activeKey, { $setOnInsert: appointment, ...attachRequest }, { upsert: true, returnDocument: "after" });
        if (!saved) throw new Error("Appointment upsert returned no record.");
        if (!saved._id.equals(appointmentId)) return alreadyRequested(saved);
        try { await hooks?.appointmentRequested?.(saved, bot); } catch { /* delivery is tracked by the channel */ }
        return { ok: true, status: "requested", note: `Your viewing request for ${formatInstant(at, defaultTimezone)} is waiting for the Property Agent to confirm.` };
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
        const won = replayKey && await store.appointments.findOne(replayKey);
        if (won) return alreadyRequested(won);
        if (attempt >= 2) throw error;
        // Retry the active upsert to attach this message ID to the concurrent winner, if still active.
      }
    }
  }

  async function reschedule(bot: AgentBotDoc & { _id: ObjectId }, input: ChatInput, args: Record<string, unknown>) {
    const id = String(args.appointment_id ?? "");
    if (!/^[0-9a-f]{24}$/i.test(id)) return { ok: false, error: "Choose one of this Customer's confirmed viewings." };
    const appointment = await store.appointments.findOne({ _id: new ObjectId(id), botId: bot._id, "customer.channel": input.channel, "customer.chatId": input.chatId });
    if (!appointment || (appointment.state !== "confirmed" && appointment.state !== "location-shared")) {
      return { ok: false, error: "That is not a confirmed viewing belonging to this Customer." };
    }
    const at = parseViewingTime(String(args.date ?? ""), String(args.time ?? ""), defaultTimezone);
    if (!(at instanceof Date)) return { ok: false, error: at.error };
    if (at.getTime() <= now().getTime()) return { ok: false, error: "That time is in the past. Please choose a future date and time." };
    if (await takeover.isGated(customerKeyOf(bot, input))) return { ok: false, error: paused };
    if (await agentSlotTaken(store, bot._id, at, appointment._id)) return { ok: false, slotTaken: true, error: slotTaken(at) };
    const moved = await requestReschedule(store, appointment._id, at);
    if (!moved.ok) return { ok: false, error: "That viewing cannot be moved to that time right now." };
    try { await hooks?.rescheduleRequested?.(moved.appointment, bot); } catch { /* delivery is tracked by the channel */ }
    return {
      ok: true, status: "reschedule-requested",
      note: `The current time, ${formatInstant(appointment.scheduledFor, defaultTimezone)}, stands while the Property Agent reviews ${formatInstant(at, defaultTimezone)}.`,
    };
  }

  type ChatKey = { botId: ObjectId; channel: string; chatId: string };
  function customerKeyOf(bot: AgentBotDoc & { _id: ObjectId }, input: ChatInput): ChatKey { return { botId: bot._id, channel: input.channel, chatId: input.chatId }; }
  /** Stores only the Customer's message, so Chat Logs show it while the chat is with a person. */
  async function saveInbound(key: ChatKey, text: string, at: Date) {
    await store.messages.insertOne({ ...key, role: "customer", text, listingIds: [], createdAt: at });
  }
  const emptyChat = (key: ChatKey): AgentChatStateDoc => ({ ...key, queue: [], shown: [], current: null, pendingChoice: null, confirmedChoices: [] });
  async function saveChat(key: ChatKey, previous: AgentChatStateDoc | null, changes: Partial<AgentChatStateDoc>) {
    const { _id: _ignored, ...base } = { ...emptyChat(key), ...previous } as AgentChatStateDoc & { _id?: ObjectId };
    await store.chatStates.replaceOne(key, { ...base, ...changes, ...key }, { upsert: true });
  }
  async function saveTurn(key: ChatKey, text: string, reply: string, listings: Listing[]) {
    const askedAt = now();
    await store.messages.insertMany([
      { ...key, role: "customer", text, listingIds: [], createdAt: askedAt },
      { ...key, role: "bot", text: reply, listingIds: listings.map((l) => new ObjectId(l.id)), createdAt: new Date(askedAt.getTime() + 1) },
    ]);
  }
  const currentFor = async (bot: AgentBotDoc, id: ObjectId | null | undefined) => {
    const listing = id && bot.datasetId ? await getListing(store, bot.datasetId, String(id), freshness()) : null;
    return listing ? { ...listing, priceText: formatListingRent(listing.priceText) } : null;
  };
  const describeChoice = (l: Listing) => `${l.unitType} in ${l.location}${l.priceText ? ` at ${l.priceText}` : ""}. Payment terms: ${l.payment.trim() || "not specified"}`;

  /** Show another, pick and confirm are answered in code so the LLM cannot skip the confirmation (ticket 15). */
  async function choiceStep(bot: AgentBotDoc & { _id: ObjectId }, key: ChatKey, chat: AgentChatStateDoc | null, text: string): Promise<ChatReply | null> {
    if (!chat?.shown.length) return null;
    const said = text.trim();
    if (SHOW_ANOTHER.test(said)) {
      let queue = chat.queue;
      let next: Listing | null = null;
      let nextId: ObjectId | undefined;
      while (!next && queue.length) {
        nextId = queue[0]!;
        queue = queue.slice(1);
        next = await currentFor(bot, nextId);
      }
      if (!next || !nextId) {
        await saveChat(key, chat, { queue: [], pendingChoice: null });
        return { text: "Those are all the options in this search. You can pick one you have already seen, for example \"the first one\", or tell me a new area, unit type or budget.", listings: [] };
      }
      await saveChat(key, chat, { queue, shown: [...chat.shown, nextId], current: nextId, pendingChoice: null, confirmedChoices: [] });
      return { text: "Want to see another option?", listings: [next], actions: ["show_another", "like_this"] };
    }
    const ordinal = PICK_ORDINAL.exec(said)?.[1]?.toLowerCase();
    if (LIKE_THIS.test(said) || ordinal) {
      const id = ordinal ? chat.shown[ORDINALS[ordinal]!] : chat.current;
      const listing = await currentFor(bot, id);
      if (!listing || !id) return { text: "I can only confirm an option I have shown you that is still available. Ask to see another option or start a new search.", listings: [] };
      await saveChat(key, chat, { pendingChoice: id });
      return { text: `So you would like the ${describeChoice(listing)}. Is that right?`, listings: [], actions: ["yes_choice", "no_choice"] };
    }
    if (chat.pendingChoice && CONFIRM_CHOICE.test(said)) {
      const listing = await currentFor(bot, chat.pendingChoice);
      const confirmed = chat.confirmedChoices ?? [];
      await saveChat(key, chat, { pendingChoice: null, confirmedChoices: listing && !confirmed.some((id) => id.equals(chat.pendingChoice!)) ? [...confirmed, chat.pendingChoice] : confirmed });
      return listing
        ? { text: `Great, the ${listing.unitType} in ${listing.location}. Would you like to arrange a viewing? Tell me a day and time.`, listings: [] }
        : { text: `${listingFollowUp} Tell me what you would like to search for.`, listings: [] };
    }
    return null;
  }

  return {
    async handleMessage(input: ChatInput): Promise<ChatReply> {
      const bot = await store.bots.findOne({ _id: input.botId });
      if (!bot) throw new EngineError("That Agent Bot does not exist.");
      const chatKey: ChatKey = { botId: bot._id, channel: input.channel, chatId: input.chatId };
      // #67: register any takeover trigger and close the gate before any reply work starts.
      const trigger = detectTakeoverTrigger(input.text);
      if (trigger) {
        const raised = trigger === "opt-out" ? await takeover.recordOptOut(chatKey, input.text) : await takeover.requestHandoff(chatKey, input.text);
        if (raised.created) { try { await hooks?.takeoverRaised?.(raised.takeover, trigger, bot); } catch { /* the channel tracks its own notices */ } }
      }
      if (await takeover.isGated(chatKey)) {
        await saveInbound(chatKey, input.text, now());
        return SUPPRESSED;
      }
      const chat = await store.chatStates.findOne(chatKey);
      const step = await choiceStep(bot, chatKey, chat, input.text);
      if (step) {
        if (await takeover.isGated(chatKey)) { await saveInbound(chatKey, input.text, now()); return SUPPRESSED; }
        await saveTurn(chatKey, input.text, step.text, step.listings);
        return step;
      }
      const dataset = bot.datasetId ? await store.datasets.findOne({ _id: bot.datasetId }) : null;
      const searchable = dataset?.mapping && bot.datasetId;
      const listingFilter = { datasetId: searchable || undefined, ...currentListing(freshness()) };
      const [locations, unitTypes] = searchable
        ? await Promise.all([store.rows.distinct("location", listingFilter), store.rows.distinct("unitType", listingFilter)])
        : [[], []];

      const context = await history(bot, input.channel, input.chatId, dataset);
      const messages: AgentChatMessage[] = [
        { role: "system", content: systemPrompt(bot, dataset, locations, unitTypes) },
        ...context.messages,
        { role: "user", content: input.text },
      ];
      const reschedulable = await store.appointments.find({ ...{ botId: bot._id, "customer.channel": input.channel, "customer.chatId": input.chatId }, state: { $in: ["confirmed", "location-shared"] } })
        .sort({ scheduledFor: 1 }).limit(10).toArray();
      if (reschedulable.length) {
        messages.splice(1, 0, { role: "system", content: `This customer's reschedulable viewings: ${reschedulable.map((a) => `id ${a._id}: ${a.listingSummary}, ${formatInstant(a.scheduledFor, defaultTimezone)}`).join(" | ")}. Never use an appointment id outside this list.` });
      }
      const tools = [...(searchable ? [searchTool] : []), ...(bot.datasetId ? [bookTool] : []), ...(reschedulable.length ? [rescheduleTool] : [])];
      const askedAt = now();
      let shown: Listing[] = [];
      let text: string | null = null;
      const viewingResults: string[] = [];
      let exactMatch: boolean | undefined;
      let unavailableViewing = false;
      let requestedViewing = false;
      let searched = false;
      let needsConfirmation = false;
      let rescheduleText: string | null = null;

      for (let round = 0; round < MAX_ROUNDS && text === null; round++) {
        const reply = await llm({ messages, tools, ...(bot.persona.model ? { model: bot.persona.model } : {}), temperature: bot.persona.temperature });
        if (reply.toolCalls.length === 0) { text = reply.text ?? ""; break; }
        messages.push({
          role: "assistant", content: reply.text,
          tool_calls: reply.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })),
        });
        for (const call of reply.toolCalls) {
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(call.arguments || "{}") as Record<string, unknown>; } catch { /* treated as no arguments */ }
          let result: unknown;
          if (call.name === "search_listings" && searchable) {
            const found = await runSearch(bot, args);
            exactMatch = found.exactMatch;
            shown = found.listings;
            searched = true;
            for (const listing of shown) context.listings.set(listing.id, listing);
            result = found.result;
          } else if (call.name === "book_appointment" && bot.datasetId) {
            const booking = await book(bot, input, args);
            viewingResults.push(booking.note ?? booking.error);
            unavailableViewing ||= booking.unavailableListing === true;
            requestedViewing ||= booking.ok;
            needsConfirmation ||= booking.needsConfirmation === true;
            result = booking;
          } else if (call.name === "request_reschedule" && reschedulable.length) {
            const moved = await reschedule(bot, input, args);
            rescheduleText = moved.ok ? `Your request to move the viewing was sent. ${moved.note}` : `I couldn't request that change: ${moved.error}`;
            result = moved;
          } else result = { error: `Unknown tool ${call.name}.` };
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
        }
      }
      // Listings can expire or be withdrawn while the model composes a reply.
      const candidateIds = [...context.listings.keys()].map((id) => new ObjectId(id));
      if (candidateIds.length && dataset) {
        const currentIds = await store.rows.distinct("_id", { _id: { $in: candidateIds }, datasetId: dataset._id, ...currentListing(freshness()) });
        const current = new Set(currentIds.map(String));
        for (const id of context.listings.keys()) if (!current.has(id)) context.listings.delete(id);
        const remaining = shown.filter(({ id }) => current.has(id));
        if (shown.length && !remaining.length) exactMatch = false;
        shown = remaining;
      }
      const { valid, selected } = checkListingQuotes(text ?? "", input.text, [...context.listings.values()], locations, unitTypes, context.lastCardId);
      const needsCurrentListing = !requestedViewing && (exactMatch === false || unavailableViewing);
      const usePaymentAnswer = !valid || (viewingResults.length === 0 && shown.length < 2);
      if (needsCurrentListing) {
        text = `${listingFollowUp}${shown.length ? " The cards show other current options." : ""}`;
      } else if (usePaymentAnswer && selected && asksPaymentTerms(input.text)) {
        const label = `${selected.unitType} in ${selected.location}`;
        const rent = formatListingRent(selected.priceText);
        // A term the customer asked about but the listing does not state stays explicitly unconfirmed.
        const unlisted = unlistedPaymentTerms(input.text, selected.payment);
        const unstated = unlisted.join(" or ");
        const caveat = unstated ? `\n${unstated[0]!.toUpperCase()}${unstated.slice(1)} is not specified for this listing. Please confirm this with the Property Agent.` : "";
        text = selected.payment.trim()
          ? `For this ${label}:${rent ? `\nRent: ${rent}` : ""}\nPayment terms: ${selected.payment}${caveat}`
          : `The payment terms are not specified for this ${label}. Please confirm them with the Property Agent.`;
      } else if (!valid) {
        text = "Sorry, I can only quote the price and payment terms shown for a specific listing. Tell me which listing you mean and I'll check it.";
      }
      if (!needsCurrentListing && !valid && viewingResults.length > 0) {
        text = [...new Set(viewingResults), text].join("\n\n");
      }
      let actions: ChatAction[] | undefined;
      if (searched && shown.length) {
        // One option at a time: the rest wait in the chat's queue for "Show another".
        const [first, ...rest] = shown;
        shown = [first!];
        await saveChat(chatKey, chat, {
          queue: rest.map((l) => new ObjectId(l.id)), shown: [new ObjectId(first!.id)], current: new ObjectId(first!.id), pendingChoice: null, confirmedChoices: [],
        });
        // The reply text keeps its grounded wording; the buttons offer the next option or this one.
        actions = ["show_another", "like_this"];
      } else if (needsConfirmation && !requestedViewing) {
        const current = chat?.current ? await currentFor(bot, chat.current) : null;
        text = current
          ? `Before I request a viewing, please confirm the Listing you want: is it the ${describeChoice(current)}?`
          : "Please choose a Listing and confirm it first. Then I can arrange a viewing.";
        if (current) {
          await saveChat(chatKey, chat, { pendingChoice: chat!.current });
          actions = ["yes_choice", "no_choice"];
        }
      }
      if (rescheduleText) text = rescheduleText;
      // H5: a person claimed the chat while this reply was being composed; it is dropped, not sent.
      if (await takeover.isGated(chatKey)) { await saveInbound(chatKey, input.text, askedAt); return SUPPRESSED; }
      const finalText = (text ?? "").trim() || "Sorry, I couldn't work that out. Could you say it another way?";
      await store.messages.insertMany([
        { botId: bot._id, channel: input.channel, chatId: input.chatId, role: "customer", text: input.text, listingIds: [], createdAt: askedAt },
        { botId: bot._id, channel: input.channel, chatId: input.chatId, role: "bot", text: finalText, listingIds: shown.map((l) => new ObjectId(l.id)), createdAt: new Date(askedAt.getTime() + 1) },
      ]);
      return { text: finalText, listings: shown, ...(actions ? { actions } : {}) };
    },

    /** Forgets one chat's history (the console's Reset); other chats and bots are untouched. */
    async resetChat(botId: ObjectId, channel: string, chatId: string): Promise<void> {
      await store.messages.deleteMany({ botId, channel, chatId });
      await store.chatStates.deleteOne({ botId, channel, chatId });
    },
  };
}
