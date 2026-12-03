# Listing quote guard coverage

## Changes

Expanded quote grounding to recognize common UAE rent cadence wording and aliases, including pcm, p.m., p/m, pa, p/a, py, annum, per annum, calendar-month forms, and numeric twelve-month terms. Amount-level cadence ranges are included in the quote span so their duration counts are not mistaken for independent prices.

Bare rent/price amounts are now checked against the selected Listing and remain fail-closed without a currency. Dirhams/dirham are normalized as AED. Lease duration-only text remains allowed, while a price attached to a one-year lease is independently checked and rejected when unsupported.

## Verification

- `npm test -- test/agents/engine.test.ts -t 'grounds the payment period'`: 138 passed.
- `npm test -- test/agents/engine.test.ts`: 183 passed.
- `npm run typecheck`: passed.
- `caffeinate -is npm test -- --maxWorkers=2`: 630 passed in 44 files.
- `git diff --check`: passed.

## Deployment note

Before production rollout, scan Appointment duplicates and verify permission to drop the legacy message-only replay index; multiple appointments for one message ID are supported by the new operation identity, but older releases cannot safely restart with those records.
