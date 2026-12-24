# One confirmed viewing per agent slot, and ICS lone-CR escaping

2026-12-24 · [Issue #88](https://github.com/dork7/vlm_agent/issues/88) (from the K1 replay in [#85](https://github.com/dork7/vlm_agent/pull/85))

## What changed

- `transitionAppointment(…, "confirmed")` refuses with `reason: "slot-taken"` when another viewing of the same bot (one bot, one Property Agent) is `confirmed`, `location-shared` or `reschedule-requested` at the same `scheduledFor`. The refused viewing stays `requested`. A successful confirmation sets `heldSlot` to its time.
- New unique partial index `agent_slot_hold_unique` on `{ botId, heldSlot }` settles two confirmations racing for one slot: the loser gets the duplicate key and returns `slot-taken`.
- `decideReschedule` refuses to accept a move into a held slot (`slot-taken`), and an accepted move carries `heldSlot` to the new time. Declining is unchanged.
- The engine's `book_appointment` refuses a new request for a held slot with `slotTaken: true` and a "pick another time" error, before creating anything. The Customer's own viewing of the same Listing and time is still answered as a repeat. `request_reschedule` refuses a held target the same way.
- The Telegram decision buttons and the dashboard status route show a clear message for `slot-taken`.
- `escapeText` in `src/agents/ics.ts` turns CRLF, LF and a lone CR into `\n`.

## Decisions

- The index keys on `heldSlot`, not on state, so rows double-confirmed before this change cannot stop startup. Those rows still block new confirmations, because the confirm path also checks state.
- `SLOT_HOLDING_STATES` and the index are separate from `ACTIVE_APPOINTMENT_STATES` and the engine's `activeKey`, which #76 is changing. Neither is touched here.
- A slot is the exact start instant. Overlapping viewings (18:30 and 18:45) are not compared; that needs a duration policy.
- No state leaves the holding set today. A future cancel transition (K2) must `$unset` `heldSlot`.
- ORGANIZER for `METHOD:CANCEL` was optional and is left out: it needs an agent identity, and the ICS deliberately carries no personal data yet.

## Tests

- New `test/agents/agent-slot.test.ts`: sequential refusal across Customers and Listings, other times and other bots unaffected; legacy confirmed rows without `heldSlot` still block and do not stop index creation; reschedule accept into a held slot refused, decline still works, accepted move carries the hold; engine `request_reschedule` into a held slot refused.
- `test/agents/calendar-cases.test.ts` K1 now expects one winner of a concurrent confirmation, `slot-taken` for the other, the third Customer refused at booking, and the table entry `K1: 'pass'`.
- `test/agents/ics.test.ts` covers a lone CR in SUMMARY.
- `test/agents/telegram.test.ts`: the synthetic `appointment()` fixture now gives each viewing its own hour, since one agent can no longer confirm two viewings at one instant.
