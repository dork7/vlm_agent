import { ObjectId } from "mongodb";
import type { Tool } from "../llm/openrouter.ts";
import { instantToWallClock, todayIn, formatInstant } from "../time.ts";
import { parseViewingTime } from "./appointments.ts";
import { currentListing, getListing, listingFollowUp, listingFreshness, searchListings, toListing } from "./dataset.ts";
import { asksPaymentTerms, checkListingQuotes, formatListingRent } from "./quotes.ts";
import type { AgentChatMessage, AgentLlm } from "./llm.ts";
import { ACTIVE_APPOINTMENT_STATES, DELIVERY_KINDS, type AgentBotDoc, type AgentsStore, type AppointmentDoc, type DatasetDoc, type Listing } from "./types.ts";

export type EngineOptions = {
  store: AgentsStore;
  llm: AgentLlm;
  defaultTimezone: string;
  listingMaxAgeDays?: number;
  now?: () => Date;
  hooks?: {
    /** Called once a viewing request is saved, so the channel can tell the Property Agent. Failures are the hook's to handle. */
    appointmentRequested?: (appointment: AppointmentDoc & { _id: ObjectId }, bot: AgentBotDoc & { _id: ObjectId }) => Promise<void>;
  };
};

export type ChatInput = { botId: ObjectId; channel: string; chatId: string; text: string; customerName?: string | null; requestId?: string };
export type ChatReply = { text: string; listings: Listing[] };

const MAX_HISTORY = 20;
const MAX_ROUNDS = 6;

export class EngineError extends Error {}

export type Engine = ReturnType<typeof createEngine>;

/** The channel-neutral conversation engine: (bot, chat, text) in, reply text plus Listings out. It knows nothing of Telegram. */
export function createEngine(options: EngineOptions) {
  const { store, llm, defaultTimezone, now = () => new Date(), hooks } = options;
  const freshness = () => listingFreshness(options.listingMaxAgeDays, now());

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
        "- When the customer likes a listing, offer to schedule a viewing. Collect a date and time, then call book_appointment. If it fails, tell the customer why and ask again.",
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
    const limit = Math.min(num(args.limit) ?? bot.persona.maxResults, bot.persona.maxResults);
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
    const listing = listingId && await getListing(store, bot.datasetId, id, freshness());
    if (!listing) return { ok: false, error: listingFollowUp, unavailableListing: true };
    if (!(at instanceof Date)) return { ok: false, error: at.error };
    if (at.getTime() <= now().getTime()) return { ok: false, error: "That time is in the past. Please choose a future date and time." };
    const customer = { channel: input.channel, chatId: input.chatId, name: input.customerName ?? null };
    const activeKey = { ...customerKey, listingId, scheduledFor: at, state: { $in: ACTIVE_APPOINTMENT_STATES } };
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

  return {
    async handleMessage(input: ChatInput): Promise<ChatReply> {
      const bot = await store.bots.findOne({ _id: input.botId });
      if (!bot) throw new EngineError("That Agent Bot does not exist.");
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
      const tools = [...(searchable ? [searchTool] : []), ...(bot.datasetId ? [bookTool] : [])];
      const askedAt = now();
      let shown: Listing[] = [];
      let text: string | null = null;
      const viewingResults: string[] = [];
      let exactMatch: boolean | undefined;
      let unavailableViewing = false;
      let requestedViewing = false;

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
            for (const listing of shown) context.listings.set(listing.id, listing);
            result = found.result;
          } else if (call.name === "book_appointment" && bot.datasetId) {
            const booking = await book(bot, input, args);
            viewingResults.push(booking.note ?? booking.error);
            unavailableViewing ||= booking.unavailableListing === true;
            requestedViewing ||= booking.ok;
            result = booking;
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
        text = selected.payment.trim()
          ? `For this ${label}:${rent ? `\nRent: ${rent}` : ""}\nPayment terms: ${selected.payment}`
          : `The payment terms are not specified for this ${label}. Please confirm them with the Property Agent.`;
      } else if (!valid) {
        text = "Sorry, I can only quote the price and payment terms shown for a specific listing. Tell me which listing you mean and I'll check it.";
      }
      if (!needsCurrentListing && !valid && viewingResults.length > 0) {
        text = [...new Set(viewingResults), text].join("\n\n");
      }
      const finalText = (text ?? "").trim() || "Sorry, I couldn't work that out. Could you say it another way?";
      await store.messages.insertMany([
        { botId: bot._id, channel: input.channel, chatId: input.chatId, role: "customer", text: input.text, listingIds: [], createdAt: askedAt },
        { botId: bot._id, channel: input.channel, chatId: input.chatId, role: "bot", text: finalText, listingIds: shown.map((l) => new ObjectId(l.id)), createdAt: new Date(askedAt.getTime() + 1) },
      ]);
      return { text: finalText, listings: shown };
    },

    /** Forgets one chat's history (the console's Reset); other chats and bots are untouched. */
    async resetChat(botId: ObjectId, channel: string, chatId: string): Promise<void> {
      await store.messages.deleteMany({ botId, channel, chatId });
    },
  };
}
