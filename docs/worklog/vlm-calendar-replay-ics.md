# Calendar cases K1–K5 and ICS rendering (#73)

2026-12-24. Branch `issue-73-calendar-replay` from `main` at `75b5d8b`. Built by Claude because Codex was out of credits. Synthetic data only. Nothing sends invites, emails or Telegram messages.

- `src/agents/ics.ts`: `renderAppointmentIcs(appointment, { stamp, cancelled?, durationMinutes? })` returns one VCALENDAR/VEVENT. It uses `TZID=Asia/Dubai` wall times from the stored instant, an embedded fixed `+0400` VTIMEZONE, a UTC `DTSTAMP`, and `UID` `appointment-<id>@viewings.vlm-agent.invalid`. `SEQUENCE` is the number of accepted reschedules, plus one if cancelled. Cancellation renders `METHOD:CANCEL` and `STATUS:CANCELLED`. There is no location. Requested and declined Appointments throw `IcsError`. Text is escaped and lines are folded at 75 octets. Nothing imports it outside tests.
- `test/agents/ics.test.ts` (5 tests) covers the time zone round trip, UID stability, SEQUENCE on reschedule and cancel, state and duration guards, escaping and folding.
- `test/agents/calendar-cases.test.ts` (5 tests) replays K1–K5 through the real engine and appointment functions. Each records pass or gap, and an `afterAll` pins the table.
- Results are appended to `docs/market/viewing-calendar.md`. K1 is a gap: two Customers are both confirmed for the same agent and slot. K2, K4 and K5 are gaps. K3 passes.
