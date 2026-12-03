# VLM quote guard and Appointment replay follow-up

## 2026-12-03

- Bound price cadence labels and suffixes to their amounts. The Marina Promenade regression uses AED 9,800 monthly and AED 111,720 yearly. It accepts those pairs and rejects them when swapped. A standalone mapped price can still use cadence options supplied without their own prices.
- Kept viewing lead times and notice periods out of the price check while continuing to reject unsupported recurring price claims such as `6200 per month`.
- Scoped replay to the Agent Bot, channel, Customer chat, inbound message, Listing and scheduled instant. One message can create several distinct Appointments. Retries return the original state for each exact request, including after a decline, after the viewing time, or after Listing withdrawal. The regression also checks that replays do not trigger another Property Agent notification.
- Startup creates `appointment_inbound_booking_unique` before removing `appointment_inbound_request_unique`. Existing `requestIds` and historical Appointments need no rewrite. The upgrade requires permission to drop the legacy index when present. An older release cannot recreate that index once two distinct Appointments share a message ID. The index upgrade was exercised against local MongoDB only.
- Reproduced all three findings with failing regressions before fixing them. The focused Agent Bot and property workspace suites passed 95 tests. `caffeinate -is npm test -- --maxWorkers=2` passed 500 tests across 44 files. `npm run typecheck` and `git diff --check` passed.
