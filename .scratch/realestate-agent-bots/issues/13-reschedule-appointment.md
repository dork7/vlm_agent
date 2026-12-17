# 13: Customer reschedule, with the previous details shown to the Property Agent

**Status:** done

**Blocked by:** 10, 11

**What to build:** A Customer can ask in free text to move a viewing they already booked ("can we do Saturday instead?"). The bot gives the Property Agent a clear reschedule notice that shows the previous date/time next to the new requested one, with Confirm / Decline buttons. The Customer is told at each step. This brings rescheduling in scope (it was listed as out of scope in the spec).

## Design notes

- New engine tool `request_reschedule(appointmentId, datetime)`, executed in code like `book_appointment`. The LLM can request a reschedule but cannot confirm or decline it. Past or unparseable times are rejected and asked again.
- The Appointment keeps its current time while a reschedule is pending, and stores `previousAt`, `requestedAt` and a history list of every time change. Add a state `reschedule-requested`, reached only from `confirmed` or `location-shared`. Confirm moves it to `confirmed` at the new time. Decline returns it to its earlier state at the old time and tells the Customer the original time still stands.
- Property Agent message example: "Reschedule request. Customer X wants to move 2BHK in Dubai Marina. Previous: Fri 4 Dec 2026, 17:00. New: Sat 5 Dec 2026, 11:00." with buttons.
- Customer with several open Appointments: the bot asks which one, or the LLM picks from the Customer's own Appointments only.
- Same guard rules as ticket 09: only the linked Property Agent's buttons move the state; double taps and strangers are ignored.

## Open questions for the Owner

1. If the location pin was already shared, does a confirmed reschedule keep it, or must the Property Agent re-share? Proposed default: keep it, since the apartment has not changed.
2. Reschedule limit per Appointment? Proposed default: none.
3. Can a Customer cancel outright? Proposed default: out of scope here, a separate ticket.

## Acceptance criteria

- [x] Customer can ask to reschedule a `confirmed` or `location-shared` Appointment in free text.
- [x] Property Agent receives previous and new date/time together with Confirm / Decline buttons.
- [x] Confirm updates the time, keeps a history entry, and tells the Customer. Decline keeps the old time and tells the Customer.
- [x] Reschedule of a `requested`, `declined` or someone else's Appointment is refused.
- [x] Invalid transitions, double taps and stranger presses are ignored.
- [x] A new `reschedule-requested` state shows in the Appointments console with the previous and requested times.
- [x] Covered by tests with a fake LLM and fake Telegram client (including the fake-Telegram harness `scripts/agents-mock.ts`).
