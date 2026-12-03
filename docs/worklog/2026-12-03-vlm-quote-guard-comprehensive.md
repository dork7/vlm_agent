# Listing quote guard coverage

## Changes

Expanded quote grounding to recognize common UAE rent cadence wording and aliases, including pcm, p.m., p/m, p.c.m., mth/mon, pa, p/a, p.y., py, annum, per annum, calendar-month forms, and numeric twelve-month terms. Amount-level cadence ranges are included in the quote span so their duration counts are not mistaken for independent prices.

Currency-less amounts in a listing reply are now treated as claims and checked against the selected Listing. Durations, percentages, counts, bedroom/area references, deposits, cheque amounts, and named fees are classified separately so they cannot hide an unrelated rent amount or be matched to the wrong payment fact. Dirhams/dirham normalize as AED. A one-year lease duration remains allowed, while an unsupported price attached to that duration is rejected.

## Verification

- Expanded independent probe: 138 cases, zero mismatches.
- `npm test -- test/agents/engine.test.ts -t 'grounds the payment period'`: 138 passed.
- `npm test -- test/agents/engine.test.ts`: 236 passed.
- `npm run typecheck`: passed.
- `caffeinate -is npm test -- --maxWorkers=2`: 683 passed in 44 files.
- `git diff --check`: passed.

## Deployment note

Before production rollout, scan Appointment duplicates and verify permission to drop the legacy message-only replay index; multiple appointments for one message ID are supported by the new operation identity, but older releases cannot safely restart with those records.
