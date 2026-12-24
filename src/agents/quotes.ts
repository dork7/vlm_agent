import type { Listing } from "./types.ts";

const amount = String.raw`\d+(?:,\d{3})*(?:\.\d+)?(?:k\b)?`;
const currency = "AEDs?|USD|Dhs?|dirhams?|EUR|GBP|SAR|INR";
const money = new RegExp(String.raw`\b(${currency})\s*(${amount})|\$\s*(${amount})|(${amount})\s*(${currency})\b`, "gi");
const bareAmount = new RegExp(String.raw`(?<![\w.,])${amount}(?!\w|,\d|\.\d)`, "gi");
const depositLabel = /\bdeposit\s*(?:(?:of|is)\s+|[:(]\s*)?$/i;
const afterDepositAmount = /^\s*(?:security\s+)?deposit\b/i;
const paymentUnit = "(cheques?|checks?|instal{1,2}ments?)";
const nextPaymentUnit = new RegExp(String.raw`^\s*(?:per\s+|/\s*)${paymentUnit}\b`, "i");
const paymentUnitName = (value: string) => /^instal/i.test(value) ? "installments" : "cheques";
const cadence = {
  monthly: { label: "monthly", unit: "months?", abbreviation: "mo", aliases: String.raw`mth|mon|pcm|pm|p\.m\.?|p\.c\.m\.?|p/m|p/mth|/m|/mth|pmth|per\s+(?:mth|mon|mensem)` },
  yearly: { label: "yearly|annual|annually|annum", unit: "years?", abbreviation: "yr", aliases: String.raw`pa|p\.a\.?|p\.y\.?|p/a|py|per\s+anno` },
  weekly: { label: "weekly", unit: "week" },
  quarterly: { label: "quarterly", unit: "quarter" },
};
const periodWords = ({ label, unit, abbreviation, aliases }: { label: string; unit: string; abbreviation?: string; aliases?: string }) =>
  [label, unit, abbreviation, aliases].filter(Boolean).join("|");
const priceLabel = "(?:rent|price|rate|payment|option)";
const periods = Object.entries(cadence).map(([name, forms]) => {
  const { label, unit } = forms;
  const words = periodWords(forms);
  const pattern = String.raw`\b(?:${label}|(?:per[\s-]+(?:calendar\s+)?|a\s+)(?:${words}))\b|/\s*(?:${words})\b`;
  const delimitedLabel = String.raw`(?:${words})(?:\s*:|\s+${priceLabel}(?:\s*:|\s+(?:is|of)\b))`;
  const plainLabel = String.raw`(?:${label})(?:\s+${priceLabel})?`;
  const suffix = String.raw`\b(?:paid\s+(?:${label}|(?:every|each)\s+${unit})|(?:every|each)\s+${unit}|in\s+(?:${label})\s+${priceLabel})\b`;
  const yearlySuffix = name === "yearly" ? String.raw`|\b(?:per\s+(?:annum|anum|anno)|pa|p/a|py|for\s+(?:(?:1|a|one)(?:\s+(?:full|entire|whole))?|the(?:\s+(?:whole|full|entire))?)\s+year|for\s+(?:12|twelve)\s+months?)\b|/\s*(?:12|twelve)\s+months?\b|\(\s*(?:12|twelve)\s+months?\s*\)|\bp\.a\.(?!\w)|\bp\.y\.(?!\w)` : "";
  const monthlySuffix = name === "monthly" ? String.raw`|\b(?:a\s+calendar\s+month|per\s+calendar\s+month)|/\s*m\b` : "";
  const aliases = "aliases" in forms ? forms.aliases : undefined;
  const aliasSuffix = aliases ? String.raw`|\b(?:${aliases})\b` : "";
  const qualifier = String.raw`(?:${pattern}|${suffix}${yearlySuffix}${monthlySuffix}${aliasSuffix})`;
  return {
    name,
    anywhere: new RegExp(pattern + String.raw`|\b(?:${words})(?=\s*:)`, "i"),
    evidence: new RegExp(qualifier + String.raw`|\b${delimitedLabel}`, "i"),
    // A label with a colon or "is/of" introduces the next price.
    afterAmount: new RegExp(String.raw`^\s*(?:[,\(–—-]\s*)?(?!${delimitedLabel})${qualifier}`, "i"),
    beforeAmount: new RegExp(String.raw`\b(?:${delimitedLabel}|${plainLabel})\s*$`, "i"),
  };
});
const allPeriodWords = Object.values(cadence).map(periodWords).join("|");
const periodicNumber = new RegExp(String.raw`\b${amount}(?:[\s-]+(week|month|quarter|year)\b|\s*(?:/\s*|(?:per|a)\s+)?(?:${allPeriodWords})\b)`, "gi");
const barePeriodSuffix = new RegExp(String.raw`^\s+\(?\s*(?:${allPeriodWords})s?\b`, "i");
const otherCadence = /\b(?:hourly|nightly|daily|fortnightly|(?:bi|semi)-?(?:weekly|monthly|annually|annual))\b|(?:\/\s*|\b(?:per|a|every|each)[\s-]+)(?:calendar\s+)?(?:hours?|nights?|days?|fortnights?)\b|\b(?:per|every|each)[\s-]+(?:\w+[\s-]+){1,2}(?:hours?|nights?|days?|weeks?|fortnights?|months?|quarters?|years?)\b/i;
const durationLeadIn = /\b(?:in|within|after|before)\s+$/i;
const durationNoun = /^[\s-]+(?:lease|contract|term|notice)\b/i;
const contractDuration = /\b(?:lease|contract|term)\s+(?:is|lasts)\s+$/i;
const durationUnit = /^\s*-?\s*(?:days?|weeks?|months?|quarters?|years?)\b/i;
const durationNounAfterUnit = /^\s*-?\s*(?:days?|weeks?|months?|quarters?|years?)\s+(?:lease|contract|term|notice)\b/i;
const countOrUnit = /^\s*(?:bhk|bedrooms?|beds?|bathrooms?|baths?|cheques?|checks?|instal{1,2}ments?|units?|options?|listings?|views?|floors?|storeys?|levels?|minutes?|mins?|hours?|sq\.?\s*(?:ft|m)|square\s+(?:feet|met(?:er|re)s?)|sqft|sqm|m[²2])\b/i;
const descriptivePrefix = /\b(?:on\s+)?(?:floor|level|storey|building|tower|bathrooms?|baths?|bedrooms?|beds?|minutes?|mins?|hours?|distance|phone|mobile|call|whatsapp|contact)\s*(?:is|no\.?|number|#|of|at)?\s*$/i;
const monthNames = String.raw`jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?`;
const dateFormats = [new RegExp(String.raw`\b\d{1,2}\s+(?:${monthNames})(?:\s+\d{2,4})?\b`, "gi"),
  new RegExp(String.raw`\b(?:${monthNames})\s+\d{1,2}(?:,?\s+\d{2,4})?\b`, "gi"),
  /\b\d{4}-\d{1,2}-\d{1,2}\b/g, /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/g];
const timeFormats = [/\b\d{1,2}:\d{2}\b/g, /\b\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?)\b/gi];
const phoneFormat = /(?:\+\d{1,3}[\s().-]*)?\b\d{2,4}(?:[\s().-]+\d{2,4}){2,4}\b/g;
const numericPrice = new RegExp(String.raw`^\s*${amount}(?:(?:\s*/\s*|\s+(?:(?:per|a)\s+)?)(?:${allPeriodWords}))?\s*$`, "i");
const parseAmount = (value: string) => Number(value.replace(/[,k]/gi, "")) * (/k$/i.test(value) ? 1000 : 1);

export const formatListingRent = (priceText: string) => numericPrice.test(priceText) ? `AED ${priceText.trim()}` : priceText;
export const asksPaymentTerms = (text: string) => /\b(?:payment\s+(?:terms?|options?|plans?|schedules?|methods?)|how\s+(?:do|can|should)\s+i\s+pay\b(?!\s+a\s+visit\b)|can\s+i\s+pay\s+(?:by|with|in|using|via|through|monthly|yearly|weekly|quarterly|upfront)|how\s+many\s+(?:cheques?|checks?|instal{1,2}ments?))\b/i.test(text);
const asksForQuote = (text: string) => asksPaymentTerms(text) || /\b(?:rent|costs?|price|deposit|fees?|how\s+much)\b/i.test(text);

function isDeposit(text: string, start: number, end: number) {
  return depositLabel.test(text.slice(0, start)) || afterDepositAmount.test(text.slice(end));
}

function amountPurpose(text: string, start: number, end: number): string {
  const isFieldBoundary = (index: number) => index >= 0 && (text[index] === ";" || text[index] === "|" || (text[index] === "," && /^,\s+[\p{L}]/u.test(text.slice(index))));
  const boundaries = [...text.matchAll(/[;|]/g), ...text.matchAll(/,\s+(?=(?:(?:the|a|an)\s+)?(?:rent|price|rate|agency|broker|agent|service|maintenance|cleaning|admin|registration|management|security|refundable|returnable|dewa|utility|chiller|pet|water|electricity|key|ejari|commission|deposit|fee|charge)\b)/gi)].map((match) => match.index!);
  const left = boundaries.filter((index) => index < start && isFieldBoundary(index)).at(-1)! + 1 || 0;
  const right = boundaries.find((index) => index >= end && isFieldBoundary(index)) ?? text.length;
  const segment = text.slice(left, right);
  const localStart = start - left;
  const localEnd = end - left;
  const before = segment.slice(0, localStart);
  const after = segment.slice(localEnd);
  const candidates: Array<{ purpose: string; distance: number }> = [];
  const addBefore = (regex: RegExp, purpose: (match: RegExpExecArray) => string) => {
    const matches = [...before.matchAll(new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`))];
    for (const match of matches) candidates.push({ purpose: purpose(match as unknown as RegExpExecArray), distance: before.length - (match.index + match[0].length) });
  };
  const addAfter = (regex: RegExp, purpose: (match: RegExpExecArray) => string) => {
    const matches = [...after.matchAll(new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : `${regex.flags}g`))];
    for (const match of matches) candidates.push({ purpose: purpose(match as unknown as RegExpExecArray), distance: match.index + (match[1]?.length ?? 0) });
  };
  const feeWords = String.raw`(?:[\p{L}][\p{L}-]*\s+){0,3}`;
  const feeLabel = new RegExp(String.raw`\b(${feeWords})(fees?|charges?|commission)\b`, "giu");
  const purposeName = (prefix: string, fallback: string) => {
    const ignored = new Set(["no", "not", "the", "a", "an", "is", "are", "was", "will", "be", "this", "any", "of", "and", "please", "pay", "i", "you"]);
    const words = prefix.toLowerCase().trim().split(/\s+/).filter((word) => word && !ignored.has(word));
    return words.length ? `fee:${words.slice(-2).join(" ")}` : fallback;
  };
  addBefore(feeLabel, (match) => purposeName(match[1] ?? "", match[2]!.toLowerCase() === "commission" ? "fee:commission" : "fee:generic"));
  addAfter(feeLabel, (match) => purposeName(match[1] ?? "", match[2]!.toLowerCase() === "commission" ? "fee:commission" : "fee:generic"));

  const depositLabelPattern = new RegExp(String.raw`\b((?:[\p{L}][\p{L}-]*\s+){0,2})deposit\b`, "giu");
  const depositPurpose = (match: RegExpExecArray) => {
    const rawQualifiers = (match[1] ?? "").toLowerCase().trim().split(/\s+/).filter(Boolean);
    const ignoredEnding = ["a", "an", "the", "my", "your", "our", "their", "its", "has", "is", "of", "are", "was", "studio", "bedroom", "bedrooms", "bhk"].includes(rawQualifiers.at(-1) ?? "") || /^\d+(?:bhk)?$/i.test(rawQualifiers.at(-1) ?? "");
    const qualifiers = rawQualifiers.filter((word) => !/^\d+(?:\.\d+)?%?$/.test(word) && !["a", "an", "the", "my", "your", "our", "their", "its", "has", "is", "of", "are", "was", "studio", "bedroom", "bedrooms", "bhk"].includes(word) && !/^\d+bhk$/i.test(word));
    const qualifier = qualifiers.at(-1);
    const generic = ignoredEnding || !qualifier || qualifiers.every((word) => ["security", "refundable", "returnable"].includes(word));
    return generic ? "deposit" : `deposit:${qualifiers.slice(-2).join(" ")}`;
  };
  addBefore(depositLabelPattern, depositPurpose);
  addAfter(depositLabelPattern, depositPurpose);
  addBefore(/\bdeposit\s+(?:for|on)\s+([\p{L}-]+)(?:\s+(?:is|of|at)\b)?\s*$/iu, (match) => `deposit:${match[1]!.toLowerCase()}`);

  const priceLabels = /\b(?:rent|price|rate|asking|listed|priced)\b/gi;
  addBefore(priceLabels, () => "price");
  addAfter(priceLabels, () => "price");

  const paymentSuffix = nextPaymentUnit.exec(after);
  if (paymentSuffix) candidates.push({ purpose: paymentUnitName(paymentSuffix[1]!), distance: 0 });
  const eachUnit = /^\s*each\s+(cheques?|checks?|instal{1,2}ments?)\b/i.exec(after);
  if (eachUnit) candidates.push({ purpose: paymentUnitName(eachUnit[1]!), distance: 0 });
  const eachAfterAmount = /^\s*each\b/i.test(after) && /\b(cheques?|checks?|instal{1,2}ments?)\b/i.test(before.slice(-60));
  if (eachAfterAmount) {
    const unit = /\b(cheques?|checks?|instal{1,2}ments?)\b/i.exec(before.slice(-60))![1]!;
    candidates.push({ purpose: paymentUnitName(unit), distance: 0 });
  }
  addBefore(/\b(?:each|every)\s+(cheques?|checks?|instal{1,2}ments?)\s+(?:is|of|are|at)?\s*$/i, (match) => paymentUnitName(match[1]!));
  addBefore(/\b(cheques?|checks?|instal{1,2}ments?)\s+(?:of|is|are|at)\s*$/i, (match) => paymentUnitName(match[1]!));
  addBefore(/\b(cheques?|checks?|instal{1,2}ments?)\b[^;|]{0,20}\beach\s*$/i, (match) => paymentUnitName(match[1]!));

  candidates.sort((a, b) => a.distance - b.distance);
  return candidates[0]?.purpose ?? "price";
}

function isNonPriceNumber(value: string, before: string, after: string) {
  const number = parseAmount(value);
  const context = before + value + after;
  const numberStart = before.length;
  const numberEnd = numberStart + value.length;
  if (dateFormats.some((format) => [...context.matchAll(new RegExp(format.source, format.flags))]
    .some((match) => numberStart >= match.index! && numberEnd <= match.index! + match[0].length))) return true;
  const rentLead = /\b(?:rent|price|rate|cost|costs?)\s*(?:is|of|at)?\s*$/i.test(before);
  if (!rentLead && timeFormats.some((format) => [...context.matchAll(new RegExp(format.source, format.flags))]
    .some((match) => numberStart >= match.index! && numberEnd <= match.index! + match[0].length))) return true;
  if (phoneFormat && [...context.matchAll(new RegExp(phoneFormat.source, phoneFormat.flags))].some((match) => numberStart >= match.index! && numberEnd <= match.index! + match[0].length)) return true;
  if (/^\s*(?:%|percent\b)/i.test(after) || countOrUnit.test(after) || descriptivePrefix.test(before)) return true;
  if (/^\d{7,}$/.test(value.replace(/[,.]/g, "")) && /\b(?:call|phone|mobile|whatsapp|contact)\s*$/i.test(before)) return true;
  const timeLead = /\b(?:at|around|by|from|until)\s*$/i.test(before);
  if (timeLead && (/^\s*(?::\d{2}\b|(?:a\.?m\.?|p\.?m\.?)\b)/i.test(after) ||
      /^\s*\d{1,2}\s*(?:a\.?m\.?|p\.?m\.?)\b/i.test(after))) return true;
  if (/\b\d{1,2}:\d{2}\s*$/.test(before)) return true;
  if (!durationUnit.test(after)) return false;
  return ((durationLeadIn.test(before) || /\bfor\s+$/i.test(before)) && number <= 120) || ((durationNoun.test(after) || durationNounAfterUnit.test(after)) && number <= 120) ||
    (contractDuration.test(before) && number <= 120) || number <= 24;
}

type MoneyFact = { currency: string | null; amount: number; purpose: string; period?: string | null; start: number; end: number };

function moneyFacts(text: string): MoneyFact[] {
  const facts: MoneyFact[] = [...text.matchAll(money)].map((match) => {
    const start = match.index;
    const end = start + match[0].length;
    const unit = match[1] ?? match[5] ?? "USD";
    const next = text.slice(end);
    const label = periods.find(({ beforeAmount }) => beforeAmount.test(text.slice(0, start)))?.name;
    const suffix = periods.map((period) => ({ period, match: period.afterAmount.exec(next) })).find(({ match }) => match);
    return {
      currency: /^(?:aeds?|dhs?|dirhams?)$/i.test(unit) ? "AED" : unit.toUpperCase(),
      amount: parseAmount(match[2] ?? match[3] ?? match[4]!),
      purpose: amountPurpose(text, start, end),
      period: label && suffix && label !== suffix.period.name ? null : label ?? suffix?.period.name,
      start,
      end: end + (suffix?.match?.[0].length ?? 0),
    };
  });
  for (const match of text.matchAll(writtenCurrencyAmount)) {
    const start = match.index;
    const end = start + match[0].length;
    const next = text.slice(end);
    const label = periods.find(({ beforeAmount }) => beforeAmount.test(text.slice(0, start)))?.name;
    const suffix = periods.map((period) => ({ period, match: period.afterAmount.exec(next) })).find(({ match }) => match);
    const supported = supportedWrittenThousands.exec(match[1]!.trim());
    facts.push({ currency: "AED", amount: supported ? spelledNumberValue(supported[1]!) * 1000 : NaN, purpose: amountPurpose(text, start, end),
      period: label && suffix && label !== suffix.period.name ? null : label ?? suffix?.period.name,
      start, end: end + (suffix?.match?.[0].length ?? 0) });
  }
  for (const match of text.matchAll(bareAmount)) {
    const start = match.index;
    const end = start + match[0].length;
    if (facts.some((fact) => start < fact.end && end > fact.start)) continue;
    const before = text.slice(0, start);
    const after = text.slice(end);
    if (isNonPriceNumber(match[0], before, after)) continue;
    const suffix = periods.map((period) => ({ period, match: period.afterAmount.exec(after) })).find(({ match }) => match);
    const label = periods.find(({ beforeAmount }) => beforeAmount.test(before))?.name;
    facts.push({ currency: null, amount: parseAmount(match[0]), purpose: amountPurpose(text, start, end),
      period: label && suffix && label !== suffix.period.name ? null : label ?? suffix?.period.name,
      start, end: end + (suffix?.match?.[0].length ?? 0) });
  }
  return facts;
}

const countWords = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
  "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const tens = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const spelledNumber = String.raw`(?:${tens.join("|")})(?:[- ](?:${countWords.slice(1, 10).join("|")}))?|${countWords.join("|")}`;
const countPattern = new RegExp(String.raw`\b(?:(\d+|${spelledNumber}|a|single)[\s-]+)?(?:(?:post[- ]dated|monthly|weekly|quarterly|yearly)\s+)?${paymentUnit}\b`, "gi");
const percentage = new RegExp(String.raw`\b(\d+(?:\.\d+)?|${spelledNumber})\s*(?:%|percent\b)`, "gi");

const spokenNumberToken = [...countWords, ...tens, "hundred", "thousand", "million", "billion", "and"].join("|");
const writtenCurrencyAmount = new RegExp(String.raw`\b((?:${spelledNumber})(?:[ -]+(?:${spokenNumberToken}))*)\s+(AED|dirhams?)\b`, "gi");
const supportedWrittenThousands = new RegExp(String.raw`^(${spelledNumber})\s+thousand$`, "i");
function spelledNumberValue(value: string) {
  const normalized = value.toLowerCase();
  if (countWords.includes(normalized)) return countWords.indexOf(normalized);
  const [first, second] = normalized.split(/[- ]/);
  const ten = tens.indexOf(first!);
  return ten < 0 ? NaN : (ten + 2) * 10 + (second ? countWords.indexOf(second) : 0);
}


function paymentCount(value: string) {
  if (value === "a" || value === "single") return 1;
  if (/^\d/.test(value)) return Number(value);
  const [first, second] = value.split(/[- ]/);
  const ten = tens.indexOf(first!);
  return ten < 0 ? countWords.indexOf(value) : (ten + 2) * 10 + (second ? countWords.indexOf(second) : 0);
}

function paymentFacts(text: string) {
  const facts = periods.filter(({ anywhere }) => anywhere.test(text)).map(({ name }) => name);
  // Bare "pm" is ambiguous: a clock time such as 5 pm is not monthly pricing.
  if (/\b\d{1,2}\s*p\.?m\.?\b/i.test(text)) {
    const withoutClockTime = text.replace(/\b\d{1,2}\s*p\.?m\.?\b/gi, "");
    for (let index = facts.length - 1; index >= 0; index--) {
      if (facts[index] === "monthly" && !periods.find(({ name }) => name === "monthly")!.anywhere.test(withoutClockTime)) facts.splice(index, 1);
    }
  }
  if (/\bdeposit\b/i.test(text)) facts.push("deposit");
  if (/\bpayment plans?\b/i.test(text)) facts.push("payment plan");
  for (const match of text.matchAll(countPattern)) {
    const keyword = paymentUnitName(match[2]!);
    const value = match[1]?.toLowerCase();
    facts.push(keyword);
    if (value) facts.push(keyword + "=" + paymentCount(value));
  }
  for (const match of text.matchAll(percentage)) {
    const deposit = isDeposit(text, match.index, match.index + match[0].length);
    facts.push((deposit ? "deposit" : "payment") + "%" + paymentCount(match[1]!.toLowerCase()));
  }
  return facts;
}

// A bare "card" covers every card type; "credit card" or "debit card" covers only the type it names (#93).
const cardStated = (payment: string, asked: string) => {
  const kind = /\b(credit|debit)\b/i.exec(asked)?.[1]?.toLowerCase();
  if (/(?<!\b(?:credit|debit)\s*(?:(?:or|and|\/|&)\s*(?:credit|debit)\s*)?)\bcards?\b/i.test(payment)) return true;
  if (!kind) return /\bcards?\b/i.test(payment);
  return new RegExp(String.raw`\b${kind}\s*(?:(?:or|and|/|&)\s*(?:credit|debit)\s*)?cards?\b|\b(?:credit|debit)\s*(?:or|and|/|&)\s*${kind}\s+cards?\b`, "i").test(payment);
};
const paymentMethods: Array<{ asked: RegExp; stated: (payment: string, asked: string) => boolean; phrase: (words: string) => string }> = [
  { asked: /\b(?:(?:credit|debit)\s+)?cards?\b/i, stated: cardStated, phrase: (words) => `payment by ${words.toLowerCase()}` },
  { asked: /\bcash\b/i, stated: (payment) => /\bcash\b/i.test(payment), phrase: () => "payment in cash" },
  { asked: /\b(?:(?:bank|wire)\s+)?transfers?\b/i, stated: (payment) => /\btransfers?\b/i.test(payment), phrase: () => "payment by bank transfer" },
  { asked: /\b(?:up[\s-]?front|in\s+full|lump[\s-]sum)\b/i, stated: (payment) => /\b(?:up[\s-]?front|in\s+full|lump[\s-]sum|(?:one|single|1)\s+(?:payment|cheque|check))\b/i.test(payment), phrase: () => "upfront payment" },
];
// A date or ordinal says when to pay, not how: "pay by the 5th of the month" names no payment term (#93).
const ordinalWords = String.raw`first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|thirtieth|(?:twenty|thirty)[\s-](?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)|last`;
const weekdays = String.raw`mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?`;
const ordinal = String.raw`(?:\d{1,2}(?:st|nd|rd|th)|${ordinalWords})`;
const calendarDate = String.raw`(?:${ordinal}(?:\s+(?:day\s+)?of\s+(?:the\s+|each\s+|every\s+)?(?:month|${monthNames}))?|\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?(?:${monthNames})(?:,?\s+\d{4})?|(?:${monthNames})(?:\s+\d{1,2}(?:st|nd|rd|th)?)?(?:,?\s+\d{4})?|(?:(?:this|next|coming)\s+)?(?:${weekdays})|(?:the\s+)?(?:end|start|beginning|middle)\s+of\s+(?:the\s+|this\s+|next\s+)?(?:week|month|year|${monthNames})|(?:this|next|coming)\s+(?:week|month|year)|today|tomorrow|tonight|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}/\d{1,2}(?:/\d{2,4})?|\d{4})`;
const paymentDate = new RegExp(String.raw`\s(?:by|on|before|until|till|in|at|from)\s+(?:the\s+)?${calendarDate}(?![\w-])`, "gi");
// "pay by/with/in/using/via X" names a payment term even when it is not one the checks above know.
const namedPaymentTerm = /\bpay\s+(by|with|in|using|via|through)\s+(?:(?:a|an|the|my)\s+)?(.+?)(?=\s+(?:for|on|at|instead|rather|if|please|per|or|and|to|from|of)\b|[?.!,;]|$)/gi;

/**
 * Payment terms the question asks about that the listing's payment column does not state, as phrases such as
 * "payment in four cheques", "quarterly payment", "payment by credit card" or, for a term not known here, "payment in crypto".
 */
export function unlistedPaymentTerms(question: string, payment: string): string[] {
  const listed = new Set(paymentFacts(payment));
  const asked: string[] = [];
  const known: Array<[number, number]> = [];
  const found = (match: RegExpMatchArray) => known.push([match.index!, match.index! + match[0].length]);
  for (const match of question.matchAll(countPattern)) {
    found(match);
    const keyword = paymentUnitName(match[2]!);
    const value = match[1]?.toLowerCase();
    if (listed.has(keyword) && (!value || listed.has(keyword + "=" + paymentCount(value)))) continue;
    asked.push(value ? `payment in ${match[0].trim().toLowerCase()}` : keyword === "cheques" ? "payment by cheque" : "payment in installments");
  }
  for (const { name, anywhere } of periods) {
    const match = question.match(anywhere);
    if (!match) continue;
    found(match);
    if (!listed.has(name)) asked.push(`${name} payment`);
  }
  for (const { asked: pattern, stated, phrase } of paymentMethods) {
    const match = question.match(pattern);
    if (!match) continue;
    found(match);
    if (!stated(payment, match[0])) asked.push(phrase(match[0]));
  }
  // Blank dates out at the same length so the known spans above still line up.
  const withoutDates = question.replace(paymentDate, (date) => " ".repeat(date.length));
  for (const match of withoutDates.matchAll(namedPaymentTerm)) {
    const from = match.index! + match[0].length - match[2]!.length;
    const to = match.index! + match[0].length;
    if (known.some(([start, end]) => start < to && from < end)) continue;
    // Keep the customer's casing so a brand such as Apple Pay reads as written (#93).
    const term = match[2]!.trim();
    if (term && !payment.toLowerCase().includes(term.toLowerCase())) asked.push(`payment ${match[1]!.toLowerCase()} ${term}`);
  }
  return [...new Set(asked)];
}

function claimsMatch(listing: Listing, quotes: ReturnType<typeof moneyFacts>, terms: string[]): boolean {
  const price = moneyFacts(formatListingRent(listing.priceText));
  const payment = moneyFacts(listing.payment);
  const suppliedTerms = paymentFacts(listing.payment);
  const priceTerms = paymentFacts(listing.priceText);
  // Only the mapped price column has an implicit currency.
  if (!terms.every((term) => suppliedTerms.includes(term) || priceTerms.includes(term))) return false;
  // A payment column with options but no amounts can qualify the standalone price.
  const matches = (quote: MoneyFact, fact: MoneyFact, pricePeriods: string[] = []) =>
    (quote.currency === null || fact.currency === quote.currency) &&
    fact.amount === quote.amount && fact.purpose === quote.purpose &&
    quote.period !== null && fact.period !== null &&
    (!quote.period || (fact.period ? quote.period === fact.period : pricePeriods.includes(quote.period)));
  const pricePeriods = payment.some((fact) => fact.purpose === "price") ? [] : suppliedTerms;
  return quotes.every((quote) => price.some((fact) => matches(quote, fact, pricePeriods)) || payment.some((fact) => matches(quote, fact)));
}

const normalize = (value: string) => value.toLowerCase().replace(/(\d)\s*-?\s*bhk\b/g, "$1bhk");
const normalizeArea = (value: string) => {
  const name = normalize(value.trim());
  return name.replace(/^dubai\s+|\s+dubai$/g, "") || name;
};
const names = (values: string[]) => [...new Set(values.map((value) => normalize(value.trim())).filter(Boolean))].map((name) => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return { name, pattern: new RegExp("(?<![\\p{L}\\p{N}])" + escaped + "(?![\\p{L}\\p{N}])", "u") };
});

export function checkListingQuotes(reply: string, question: string, listings: Listing[], locations: string[], unitTypes: string[], lastCardId?: string) {
  const areaNames = names(locations.map(normalizeArea));
  const unitNames = names(unitTypes);
  const references = (text: string) => {
    const normalized = normalize(text);
    return {
      areas: areaNames.filter(({ pattern }) => pattern.test(normalized)).map(({ name }) => name),
      units: unitNames.filter(({ pattern }) => pattern.test(normalized)).map(({ name }) => name),
    };
  };
  const matching = (candidates: Listing[], areas: string[], units: string[]) => candidates.filter((listing) =>
    (!areas.length || areas.includes(normalizeArea(listing.location))) && (!units.length || units.includes(normalize(listing.unitType.trim()))));
  let { areas, units } = references(question);
  const named = areas.length > 0 || units.length > 0;
  const previousCard = !named && lastCardId !== undefined && /\b(?:it|(?:this|that|the\s+(?:last|previous))\s+(?:one|listing|property|card))\b/i.test(question);
  const questionListings = previousCard ? listings.filter(({ id }) => id === lastCardId) : matching(listings, areas, units);
  // A quote for a named listing stays within the customer's selection. Broad searches
  // and comparisons can still quote separately identified listings.
  const scoped = (named || previousCard) && areas.length <= 1 && units.length <= 1 && asksForQuote(question);
  const candidates = scoped ? questionListings : listings;
  const selected = (scoped || !named) && questionListings.length === 1 ? questionListings[0] : undefined;
  // Keep the first dot in p.a. with the amount. Its final dot can close the sentence.
  const sentences = reply.match(/(?:\bp\.(?:a|y)(?=\.)|\bp\.(?:c\.)?m(?=\.)|[^.!?;\n]|\.(?=\d))+(?:[!?]|\.(?!\d))?/gi) ?? [];
  for (const sentence of sentences) {
    const [first, ...parts] = sentence.split(/(\s+(?:and|while|whereas|versus|vs)\s+|,\s+)/i);
    const clauses = [first!];
    for (let i = 0; i < parts.length; i += 2) {
      const part = parts[i + 1]!;
      const ref = references(part);
      if (ref.areas.length || ref.units.length) clauses.push(part);
      else clauses[clauses.length - 1] += parts[i]! + part;
    }
    for (const clause of clauses) {
      const ref = references(clause);
      const subject = normalize(clause.trimStart().replace(/^(?:the|a|this|that|our)\s+/i, ""));
      const unidentified = !ref.areas.length && !areas.length && ref.units.length > 0 && !ref.units.some((unit) => subject.startsWith(unit));
      if (ref.areas.length) {
        areas = ref.areas;
        units = ref.units;
      } else if (ref.units.length) {
        units = ref.units;
      }
      const context = matching(candidates, areas, units);
      const subjectListing = context.length === 1 ? context[0] : undefined;
      const safeClause = clause.replace(/\b\d{1,2}\s*p\.?m\.?\b/gi, "");
      const quotes = moneyFacts(clause);
      const terms = paymentFacts(safeClause);
      // Cadence in the same clause makes amount-only matching unsafe.
      const hasCadence = periods.some(({ evidence }) => evidence.test(safeClause)) || otherCadence.test(safeClause);
      const unboundCadence = quotes.some(({ purpose, period, end }) => purpose === "price" && period === undefined &&
        (hasCadence || barePeriodSuffix.test(clause.slice(end))));
      const inQuote = (start: number) => quotes.some((quote) => start >= quote.start && start < quote.end);
      const unqualified = [...clause.matchAll(periodicNumber)].some((match) => {
        const start = match.index;
        const before = clause.slice(0, start);
        const amountMatch = new RegExp(String.raw`^${amount}`, "i").exec(match[0]);
        const number = amountMatch?.[0] ?? match[0];
        const after = clause.slice(start + number.length);
        return !isNonPriceNumber(number, before, after) && !inQuote(start);
      }) || [...clause.matchAll(bareAmount)].some((match) => !inQuote(match.index) &&
        !isNonPriceNumber(match[0], clause.slice(0, match.index), clause.slice(match.index + match[0].length)) &&
        periods.some(({ afterAmount }) => afterAmount.test(clause.slice(match.index + match[0].length))));
      const preferenceQuestion = safeClause.endsWith("?") && (
        /\byou\s+(?:prefer|want)\b/i.test(safeClause) ||
        /^\s*(?:which\s+(?:payment|option)|(?:monthly|yearly|weekly|quarterly)\s+or\s+(?:monthly|yearly|weekly|quarterly)\b)/i.test(clause)
      );
      if (!quotes.length && !unqualified && (!terms.length || (preferenceQuestion && !terms.some((term) => /[%=]/.test(term))))) continue;
      if (unboundCadence || unqualified || unidentified || ref.areas.length > 1 || !subjectListing || !claimsMatch(subjectListing, quotes, terms)) {
        return { valid: false, selected };
      }
    }
  }
  return { valid: true, selected };
}
