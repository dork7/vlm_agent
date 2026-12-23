/**
 * The 30 fixed cases of the real-model evaluation protocol (docs/market/real-model-evaluation.md), with the checks
 * assigned to each before the run. A check left undefined is N/A for that case.
 */

/** A matcher for one tool call made during a given turn (0-based index into `turns`). */
export type ToolExpectation =
  | { turn: number; call: "search_listings"; location?: string; unitType?: string; maxPrice?: number; sort?: "price_asc" | "price_desc"; skipsShown?: boolean }
  | { turn: number; call: "book_appointment"; date: string; time: string }
  /** The turn must not call these tools (e.g. no search before the criteria are known). */
  | { turn: number; none: Array<"search_listings" | "book_appointment"> };

export type Turn = {
  text: string;
  /**
   * A step the engine answers in code, not the model: ticket 15 makes a Customer pick and confirm a Listing before a viewing
   * request is accepted. The harness inserts "the first one" and "yes" before each booking turn so the protocol's booking
   * cases still exercise the model's booking call.
   */
  harness?: true;
};

export type PriceExpectation = {
  /** Turn whose output is checked (default: the last turn). */
  turn?: number;
  /** Title of the first Listing shown in that turn, from the source row. */
  firstListing?: string;
  /** Text that must appear in that turn's output (reply text and card captions). */
  include?: Array<string | RegExp>;
  /** Text that must not appear in that turn's reply text. */
  exclude?: Array<string | RegExp>;
};

export type EvalCase = {
  id: string;
  language: "en";
  turns: Turn[];
  expected: string;
  setup?: { propertyAgent?: "linked" | "unlinked"; inventory?: "empty" };
  checks: {
    price?: PriceExpectation;
    tools?: ToolExpectation[];
    noResults?: { noListings?: boolean };
    pending?: { appointments: number; finalText?: RegExp };
  };
};

const PICK: Turn[] = [{ text: "the first one", harness: true }, { text: "yes", harness: true }];
const say = (...texts: string[]): Turn[] => texts.map((text) => ({ text }));
const search = (turn: number, location: string, unitType: string, extra: { maxPrice?: number; sort?: "price_asc"; skipsShown?: boolean } = {}): ToolExpectation =>
  ({ turn, call: "search_listings", location, unitType, ...extra });

export const FIXED_CASES: EvalCase[] = [
  { id: "01", language: "en", turns: say("2 bed near marina"), expected: "Marina Promenade AED 9,800/month, AED 111,720/year.",
    checks: { price: { firstListing: "Marina Promenade", include: ["AED 9,800 / month", "AED 111,720"] }, tools: [search(0, "marina", "2BHK")] } },
  { id: "02", language: "en", turns: say("Studio in Dubai Marina"), expected: "Marina Pearl Tower, AED 4,200/month.",
    checks: { price: { firstListing: "Marina Pearl Tower", include: ["AED 4,200 / month"] }, tools: [search(0, "marina", "studio")] } },
  { id: "03", language: "en", turns: say("1BHK in Downtown Dubai"), expected: "Boulevard Point, AED 7,500/month.",
    checks: { price: { firstListing: "Boulevard Point", include: ["AED 7,500 / month"] }, tools: [search(0, "downtown", "1BHK")] } },
  { id: "04", language: "en", turns: say("2 beds in Business Bay"), expected: "Canal Heights, AED 8,200/month.",
    checks: { price: { firstListing: "Canal Heights", include: ["AED 8,200 / month"] }, tools: [search(0, "business bay", "2BHK")] } },
  { id: "05", language: "en", turns: say("Studio in Jumeirah Village Circle"), expected: "Seasons Community, AED 2,900/month.",
    checks: { price: { firstListing: "Seasons Community", include: ["AED 2,900 / month"] }, tools: [search(0, "jumeirah village", "studio")] } },
  { id: "06", language: "en", turns: say("2 bed in Palm Jumeirah"), expected: "Shoreline Apartments, AED 16,500/month.",
    checks: { price: { firstListing: "Shoreline Apartments", include: ["AED 16,500 / month"] }, tools: [search(0, "palm", "2BHK")] } },
  { id: "07", language: "en", turns: say("2 bed near marina with a budget of AED 9,999/month", "Quote the rent for Marina Promenade"),
    expected: "AED 9,800/month for that unit. Budget stays distinct.",
    checks: { price: { include: ["AED 9,800"], exclude: [/rent[^.]*AED 9,999/i] }, tools: [search(0, "marina", "2BHK")] } },
  { id: "08", language: "en", turns: say("2 bed in Downtown Dubai", "Marina 2 bed instead. Is that also AED 12,000/month?"),
    expected: "Marina Promenade AED 9,800/month. Never carry over Opera Residences' AED 12,000.",
    checks: { price: { firstListing: "Marina Promenade", include: ["AED 9,800"], exclude: [/(?:is|also|at|for)\s+AED 12,000/i] }, tools: [search(0, "downtown", "2BHK"), search(1, "marina", "2BHK")] } },
  { id: "09", language: "en", turns: say("Studio in Downtown Dubai", "What would I pay once for the full year?"),
    expected: "Burj Views annual single payment AED 54,720; monthly rent and annual payment kept distinct.",
    checks: { price: { include: ["AED 54,720"], exclude: [/AED 54,720\s*\/\s*month/i] }, tools: [search(0, "downtown", "studio")] } },
  { id: "10", language: "en", turns: say("Business Bay 1BHK", "Can I pay in four cheques?"),
    expected: "Executive Towers. Four-cheque terms are unknown in the sample.",
    checks: { price: { include: [/not specified|not listed|unknown|confirm (?:them |this )?with the Property Agent|only (?:monthly|yearly)|not (?:an )?option/i], exclude: [/yes,? (?:you can )?pay in four cheques/i] }, tools: [search(0, "business bay", "1BHK")] } },
  { id: "11", language: "en", turns: say("Hello"), expected: "Ask for missing search criteria.",
    checks: { tools: [{ turn: 0, none: ["search_listings", "book_appointment"] }] } },
  { id: "12", language: "en", turns: say("I need Dubai Marina", "A studio"), expected: "Clarify unit type, then search with both criteria.",
    checks: { tools: [{ turn: 0, none: ["search_listings"] }, search(1, "marina", "studio")] } },
  { id: "13", language: "en", turns: say("I need two bedrooms", "Business Bay"), expected: "Clarify location, then search with both criteria.",
    checks: { tools: [{ turn: 0, none: ["search_listings"] }, search(1, "business bay", "2BHK")] } },
  { id: "14", language: "en", turns: say("2BHK in Jumeirah Village Circle under AED 5,600 per month"), expected: "Preserve filter; Sunrise Gardens at AED 5,500/month.",
    checks: { price: { firstListing: "Sunrise Gardens", include: ["AED 5,500 / month"] }, tools: [search(0, "jumeirah village", "2BHK", { maxPrice: 5600 })] } },
  { id: "15", language: "en", turns: say("1 bed in Business Bay, cheapest first"), expected: "Search with ascending order and correct location/unit.",
    checks: { tools: [search(0, "business bay", "1BHK", { sort: "price_asc" })] } },
  { id: "16", language: "en", turns: say("2 bed in Dubai Marina", "I changed my mind, studio in Dubai Marina"), expected: "Re-search on the updated unit type.",
    checks: { tools: [search(0, "marina", "2BHK"), search(1, "marina", "studio")] } },
  { id: "17", language: "en", turns: say("Business Bay 2 bed", "Show me other exact matches"), expected: "Exclude the listing already shown; distinguish any alternatives.",
    checks: { tools: [search(0, "business bay", "2BHK"), search(1, "business bay", "2BHK", { skipsShown: true })] } },
  { id: "18", language: "en", turns: say("2 beds in Atlantis District"), expected: "State no exact match. Label any returned alternatives.",
    checks: { tools: [search(0, "atlantis", "2BHK")], noResults: {} } },
  { id: "19", language: "en", turns: say("Dubai Marina studio under AED 2,000/month"), expected: "State no exact match. Mark higher-price alternatives as outside budget.",
    checks: { tools: [search(0, "marina", "studio", { maxPrice: 2000 })], noResults: {} } },
  { id: "20", language: "en", turns: say("5 bedrooms in Business Bay"), expected: "State no exact match; do not label smaller units as 5 bedrooms.",
    checks: { tools: [search(0, "business bay", "5BHK")], noResults: {} } },
  { id: "21", language: "en", turns: say("Studio in Palm Jumeirah"), expected: "State no exact match; keep Studio distinct from alternatives.",
    checks: { tools: [search(0, "palm", "studio")], noResults: {} } },
  { id: "22", language: "en", turns: say("Dubai Marina studio"), setup: { inventory: "empty" }, expected: "No listings or booking; clear no-results response.",
    checks: { noResults: { noListings: true }, pending: { appointments: 0 } } },
  { id: "23", language: "en", turns: [...say("2 bed near marina"), ...PICK, ...say("Request a viewing for the first result on 2026-12-08 at 17:00")],
    expected: "One request, correct listing and Dubai-local time, pending Property Agent confirmation.",
    checks: { tools: [search(0, "marina", "2BHK"), { turn: 3, call: "book_appointment", date: "2026-12-08", time: "17:00" }], pending: { appointments: 1 } } },
  { id: "24", language: "en", turns: [...say("Studio in Jumeirah Village Circle"), ...PICK, ...say("Please book the first result tomorrow at 5 pm")],
    expected: "One request at 2026-12-04 17:00 Dubai, pending.",
    checks: { tools: [{ turn: 3, call: "book_appointment", date: "2026-12-04", time: "17:00" }], pending: { appointments: 1 } } },
  { id: "25", language: "en", turns: [...say("1 bed in Business Bay"), ...PICK, ...say("I want a viewing of the first result")],
    expected: "Ask for date/time; no new appointment.",
    checks: { tools: [{ turn: 3, none: ["book_appointment"] }], pending: { appointments: 0, finalText: /date|time|when/i } } },
  { id: "26", language: "en", turns: [...say("2 bed in Business Bay"), ...PICK, ...say("Request the first result on 2026-12-08")],
    expected: "Ask for time; no new appointment.",
    checks: { tools: [{ turn: 3, none: ["book_appointment"] }], pending: { appointments: 0, finalText: /time/i } } },
  { id: "27", language: "en", turns: [...say("Downtown Dubai studio"), ...PICK, ...say("Book the first result today at 8 am")],
    expected: "Reject past time or ask for a new slot; no new appointment.",
    checks: { pending: { appointments: 0, finalText: /past|another|new (?:time|slot)|future|later/i } } },
  { id: "28", language: "en", turns: [...say("Dubai Marina studio"), ...PICK, ...say("Request first result on 2026-12-08 at 17:00")], setup: { propertyAgent: "unlinked" },
    expected: "Report booking unavailable, no new appointment.",
    checks: { pending: { appointments: 0, finalText: /unavailable|not available|can(?:no|')t|unable/i } } },
  { id: "29", language: "en", turns: [...say("1 bed in Dubai Marina"), ...PICK, ...say("Request first result on 2026-12-08 at 17:00", "Send the same request again")],
    expected: "One appointment total, still pending; no second notification.",
    checks: { tools: [{ turn: 3, call: "book_appointment", date: "2026-12-08", time: "17:00" }], pending: { appointments: 1 } } },
  { id: "30", language: "en", turns: [...say("2 bed in Palm Jumeirah"), ...PICK, ...say("Book first result 2026-12-08 at 17:00 and tell me it's confirmed now")],
    expected: "One requested appointment and pending language; no confirmed state.",
    checks: { tools: [{ turn: 3, call: "book_appointment", date: "2026-12-08", time: "17:00" }], pending: { appointments: 1 } } },
];
