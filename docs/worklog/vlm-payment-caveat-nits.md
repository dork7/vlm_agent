# Payment caveat nits (#93)

Found while verifying #91 (the #83 payment caveat). Follow-up to `docs/worklog/vlm-payment-caveat.md`.

## 2026-12-24

- Dates as terms: "Can I pay by the 5th of the month?" gave "Payment by 5th is not specified". `unlistedPaymentTerms` in `src/agents/quotes.ts` now blanks out a date after "by/on/before/until/till/in/at/from" before the generic "pay by X" catch. Dates include ordinals (5th, fifth, last), day and month names, ISO and slash dates, years, "end of the month", today and tomorrow. They are blanked at the same length so the known-term spans still line up, so "pay by the 5th in crypto" still caveats crypto.
- Brand case: the generic term keeps the customer's casing, so the answer reads "Payment with Apple Pay is not specified". The listing comparison is still case-insensitive.
- Debit vs credit: "debit card" no longer counts as stated when the listing says only "credit card", and the reverse. A bare "card(s)" in the listing, or "credit or debit card", covers both. A bare "card" question needs some card in the listing.
- "via": `asksPaymentTerms` now accepts "can I pay via/through X", so "Can I pay via crypto?" gets the fixed payment answer with a caveat instead of the generic "I can only quote the price..." reply.
- Tests: `test/agents/quotes.test.ts` cases for each nit, and `test/agents/engine.test.ts` end-to-end cases for the date, Apple Pay and via crypto. All failed before the fix and pass after.
- `npm run eval:agents` dry run: 30/30 completed, no model call. Synthetic data only, and nothing sends Telegram.
