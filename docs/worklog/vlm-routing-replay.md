# Deterministic replay of the three routing policies (#74)

Parent: #34. Replays the tabletop in [listing-routing.md](../market/listing-routing.md). Production routing is unchanged.

## 2026-12-24

- Added `src/market/routing-replay.ts`: a pure simulator with a fake clock. It covers office queue, direct owner, and owner with timed escalation (2-minute owner clock, 3-minute fallback, then duty queue, one active offer). Rosters A, B and C are encoded from the doc, with the extra cases: a duplicate C4 acceptance at 18:04, unknown listing `MAR-999`, and B with B2 also unavailable.
- Every acceptance goes through one guard. A late, superseded, stale, unoffered or duplicate acceptance changes nothing and is counted.
- `npm run replay:routing` (`src/market/routing-replay-cli.ts`) prints the results table: route sequence, first acknowledgement, wrong assignments, duplicates, ignored acceptances, manual checks and unowned time. The table is appended to `listing-routing.md` with the replay assumptions, and a test fails if the doc drifts from the script.
- Tests: `test/market/routing-replay.test.ts` (12) assert the scripted outcomes in the doc's table, the one-active-offer and no-wrong-assignment invariants, an ignored acceptance after the offer expired, and determinism.
- Synthetic data only. Nothing sends Telegram or calls a network.
- Typecheck passed. All 52 test files passed one at a time (865 tests).
