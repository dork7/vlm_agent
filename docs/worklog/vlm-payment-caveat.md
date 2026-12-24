# Payment answer keeps the unspecified-terms caveat (#83)

From the eval harness (#81), case 10. Also covers the harness follow-ups listed in the issue.

## 2026-12-24

- Engine bug: for a payment question with fewer than 2 listings shown, `src/agents/engine.ts` replaces the model reply with a fixed answer that lists the selected listing's terms. Asked "Can I pay in four cheques?" about Executive Towers, it listed the monthly and yearly terms but did not say four cheques were not specified. A real model would hit the same override.
- Fix: `unlistedPaymentTerms(question, payment)` in `src/agents/quotes.ts` returns, as readable phrases, the payment terms the question asks about that the listing's payment column does not state. The fixed answer now adds, for example, "Payment in four cheques is not specified for this listing. Please confirm this with the Property Agent." Terms the listing does state get no caveat.
- Review follow-up: verification found "Can I pay by credit card?" and "Can I pay in cash?" got no caveat. Payment methods are now covered: card (credit or debit), cash, bank or wire transfer, cheque as a method, and upfront or in full. As a fallback, any other term named after "pay by/with/in/using/via/through" (for example crypto or Apple Pay) gets a caveat unless the listing's payment text contains it. Period wording now reads "Quarterly payment is not specified" instead of "Payment in quarterly". There are helper tests per phrasing and engine tests for card, cash, bank transfer, quarterly, crypto and card-or-cash.
- Spend cap (`src/eval/model.ts`): before each live call, the next call is reserved at the largest charge seen so far, so the last call no longer overshoots the cap unless it costs more than every earlier call. The first call has no reserve.
- Harness turns: each turn records its model calls (`modelCalls`). In `src/eval/scoring.ts`, a pick or confirm turn that reaches the model fails the case with a `harness:` reason instead of going unscored.
- Documented in `docs/market/real-model-evaluation.md` and `src/eval/cli.ts` that `MongoMemoryReplSet` may download its MongoDB binary on first use, before `fetch` is blocked.
- Tests: an engine test covers the case 10 answer (caveat present for four cheques, absent for monthly). There are `unlistedPaymentTerms` unit tests, and harness tests for the cap reserve and for a harness turn that falls through to the model. The dry-run end-to-end test now expects case 10 to complete.
- `npm run eval:agents` dry run: 30/30 completed, no model call. Synthetic data only, and nothing sends Telegram.
