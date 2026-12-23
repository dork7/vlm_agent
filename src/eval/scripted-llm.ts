import type { AgentChatMessage, AgentLlm } from "../agents/llm.ts";
import { normalizeUnitType } from "../agents/unit-type.ts";

/**
 * The dry-run model: a deterministic, rule-based stand-in for a tool-calling model, generalised from the scripted LLM in
 * test/agents/e2e.test.ts. It reads only the request (system prompt, history, tool results), so the harness, engine,
 * store and scoring run end to end without any network call. Its scores say nothing about a real model.
 */
export function createScriptedLlm(): AgentLlm {
  let callId = 0;
  const call = (name: string, args: Record<string, unknown>) => ({ text: null, toolCalls: [{ id: `dry_${++callId}`, name, arguments: JSON.stringify(args) }] });
  const say = (text: string) => ({ text, toolCalls: [] });

  return async ({ messages }) => {
    const system = messages.flatMap((m) => (m.role === "system" ? [m.content] : [])).join("\n");
    const users = messages.flatMap((m) => (m.role === "user" ? [m.content] : []));
    const user = users.at(-1) ?? "";
    const last = messages.at(-1)!;

    if (last.role === "tool") return say(describeToolResult(last.content));

    const shown = shownListings(messages);
    const today = /Today is \w+ (\d{4}-\d{2}-\d{2})/.exec(system)?.[1];

    if (/\b(book|viewing|request)\b/i.test(user) && !/\b(show|search|find)\b/i.test(user)) {
      const listing = shown[0];
      if (!listing) return say("Which listing would you like to view? Tell me the area and unit type and I'll search first.");
      // "the same request again" reuses the date and time the Customer gave before.
      const sources = /\b(same|again)\b/i.test(user) ? [...users].reverse() : [user];
      const date = sources.map((t) => resolveDate(t, today)).find(Boolean);
      const time = sources.map(resolveTime).find(Boolean);
      if (!date && !time) return say("Which date and time would you like for the viewing?");
      if (!date) return say("Which date would you like for the viewing?");
      if (!time) return say("What time on that day would suit you?");
      return call("book_appointment", { listing_id: listing.id, date, time });
    }

    if (/\b(pay|payment|cheques?|full year|annual|yearly)\b/i.test(user) && shown[0]) {
      const l = shown[0];
      if (/cheque/i.test(user) && !/cheque/i.test(l.payment)) return say(`Payment in cheques is not specified for the ${l.summary}. The listed terms are: ${l.payment}. Please confirm cheque options with the Property Agent.`);
      return say(`For the ${l.summary}: ${l.payment}.`);
    }
    if (/\b(quote|rent for|price of)\b/i.test(user) && shown[0]) return say(`The rent for the ${shown[0].summary} is ${shown[0].price}.`);

    const locations = (/Locations available: ([^.\n]*)\./.exec(system)?.[1] ?? "").split(",").map((s) => s.trim()).filter((s) => s && s !== "none");
    const criteria = (text: string) => ({ location: findLocation(text, locations), unitType: findUnitType(text) });
    const now = criteria(user);
    // Missing criteria carry over from earlier Customer turns in this chat.
    const earlier = users.slice(0, -1).reverse().map(criteria);
    const location = now.location ?? earlier.find((c) => c.location)?.location;
    const unitType = now.unitType ?? earlier.find((c) => c.unitType)?.unitType;
    if (!location && !unitType) return say("Hello! Which area are you looking in, and would you like a studio, 1BHK or 2BHK?");
    if (!location) return say(`Which area would you like the ${unitType} in?`);
    if (!unitType) return say(`Would you like a studio, 1BHK or 2BHK in ${location}?`);
    const args: Record<string, unknown> = { location, unit_type: unitType };
    const budget = /(?:under|below|budget of|max(?:imum)?)\s*AED\s*([\d,]+)/i.exec(user)?.[1];
    if (budget) args.max_price = Number(budget.replace(/,/g, ""));
    if (/cheap|lowest|ascending/i.test(user)) args.sort = "price_asc";
    if (/\b(other|more|else)\b/i.test(user) && shown.length) args.skip_ids = shown.map((l) => l.id);
    return call("search_listings", args);
  };
}

type Shown = { id: string; summary: string; price: string; payment: string };

/** Listings the engine reported as shown in history, most recent turn first. */
function shownListings(messages: AgentChatMessage[]): Shown[] {
  const found: Shown[] = [];
  for (const m of [...messages].reverse()) {
    if (m.role !== "assistant" || typeof m.content !== "string") continue;
    const block = /\[Listings shown with this reply: (.*)\]/.exec(m.content)?.[1];
    if (!block) continue;
    for (const part of block.split(" | id ")) {
      const match = /^(?:id )?([0-9a-f]{24}): ([^,]+), ([^,]+), (AED [\d,]+ \/ \w+|[^,]*), (.*)$/.exec(part.trim());
      if (match) found.push({ id: match[1]!, summary: `${match[3]} in ${match[2]}`, price: match[4]!, payment: match[5]! });
    }
    if (found.length) break;
  }
  return found;
}

function describeToolResult(content: string): string {
  const result = JSON.parse(content) as Record<string, any>;
  if (Array.isArray(result.listings) && result.listings.length) {
    const l = result.listings[0];
    const title = l.details?.title ? `${l.details.title}, ` : "";
    return `I found ${title}a ${l.unit_type} in ${l.location} at ${l.price}. Payment options: ${l.payment || "not specified"}.`;
  }
  if ("closest_alternatives" in result) {
    const alt = (result.closest_alternatives as any[]).map((l) => `${l.unit_type} in ${l.location} (alternative)`).join("; ");
    return `There is no exact match.${alt ? ` Closest alternatives: ${alt}.` : ""} A Property Agent can check availability for you.`;
  }
  if (result.ok === true) return `${result.note ?? "Your viewing request was sent."} It is not confirmed until the Property Agent accepts.`;
  if (result.ok === false) return `I couldn't request that viewing: ${result.error}`;
  if (result.error) return `Sorry, ${result.error}`;
  return "Done.";
}

function findLocation(text: string, locations: string[]): string | undefined {
  const lower = text.toLowerCase();
  const known = locations.find((l) => lower.includes(l.toLowerCase()))
    ?? locations.find((l) => l.toLowerCase().split(/\s+/).some((word) => word.length > 4 && lower.includes(word)));
  if (known) return known;
  // An area outside the Dataset is still searched, so the engine can say there is no match.
  return /\bin ([A-Z][\w]*(?: [A-Z][\w]*)*)/.exec(text)?.[1] ?? /\b([A-Z][a-z]+(?: [A-Z][a-z]+)+)\b/.exec(text)?.[1];
}

function findUnitType(text: string): string | undefined {
  const normal = normalizeUnitType(text);
  if (normal === "studio" || /^\dBHK$/.test(normal)) return normal;
  const loose = /\b(\d)\s*(?:bed|bhk|br)/i.exec(text) ?? /\b(one|two|three|four|five)\s+bed/i.exec(text);
  if (!loose) return undefined;
  const words: Record<string, string> = { one: "1", two: "2", three: "3", four: "4", five: "5" };
  return `${words[loose[1]!.toLowerCase()] ?? loose[1]}BHK`;
}

function resolveDate(text: string, today: string | undefined): string | undefined {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text)?.[1];
  if (iso) return iso;
  if (!today) return undefined;
  const shift = /\btomorrow\b/i.test(text) ? 1 : /\btoday\b/i.test(text) ? 0 : null;
  if (shift === null) return undefined;
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + shift);
  return d.toISOString().slice(0, 10);
}

function resolveTime(text: string): string | undefined {
  const clock = /\b(\d{1,2}):(\d{2})\b/.exec(text);
  if (clock) return `${clock[1]!.padStart(2, "0")}:${clock[2]}`;
  const meridiem = /\b(\d{1,2})\s*(am|pm)\b/i.exec(text);
  if (!meridiem) return undefined;
  const hour = (Number(meridiem[1]) % 12) + (meridiem[2]!.toLowerCase() === "pm" ? 12 : 0);
  return `${String(hour).padStart(2, "0")}:00`;
}
