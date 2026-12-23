# Real-model evaluation harness (#70)

2026-12-24. Built `npm run eval:agents` from [real-model-evaluation.md](../market/real-model-evaluation.md) on branch `eval-harness-70`, from `main` at `13210e9`. No OpenRouter key was available. Only the dry run was built and exercised, and no model API was called.

- `src/eval/cases.ts` holds the 30 fixed cases, with the checks (price, tools, no results, pending) assigned before the run.
- `src/eval/harness.ts` gives each case a fresh world: an empty test DB, the seeded sample, and the Property Agent linked or unlinked. It runs the real engine and bot manager on the recording transport, with the clock frozen at `2026-12-03T08:00:00Z` (`Asia/Dubai`) and temperature 0. After case 23 it replays ticket 08's stranger callback, agent confirmation and location relay.
- `src/eval/model.ts` picks the mode. The dry run needs no key, cap or model, and blocks global fetch. The live run wraps `createAgentLlm` with a capturing fetch that allows only the endpoint, records attempts and stops at the cap or on an unknown charge.
- `src/eval/report.ts` writes the capture-sheet CSVs with nearest-rank p50/p95. Missing usage and charges stay empty. If any charge is missing, the spend is marked partial or missing.
- `src/eval/scripted-llm.ts` is the dry-run model, a rule-based generalisation of the E2E test's scripted LLM.

Dry-run result on all 30 cases: 29 completed and 1 failed. The state-machine checks pass. Case 10 fails for a real engine reason: the engine answers "Can I pay in four cheques?" in code (`asksPaymentTerms`) by listing the terms. It never says four-cheque terms are unspecified, so the price check fails.

Protocol deviation: ticket 15 requires the Customer to pick and confirm a Listing before booking. The harness inserts "the first one" and "yes" before each booking turn in cases 23 to 30, and these steps are marked `harness`.

Tests: `test/eval/harness.test.ts` (9 tests) covers mode gating, the network block, live capture with a fake transport (endpoint allow-list, usage capture, cap stop, unknown-charge stop), nearest-rank, CSV blanks, scoring, and a dry run of 5 cases checking the CSV shape and scores.

Left for the owner on #23: credentials, the approved model list and the spend cap for the paid run.
