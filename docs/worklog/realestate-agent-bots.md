# Worklog: Dataset-driven Telegram agent bots

## 2026-11-26
- Brainstormed with the Owner. Decisions: LLM-guided Conversation Guide (.md), CSV/JSON dataset with local images, bots defined in the web console each with their own Telegram token.
- Wrote `.scratch/realestate-agent-bots/spec.md` and tickets `issues/01` to `08`, all ready-for-agent. No code written yet.
- Added Appointment flow (book, Property Agent confirm, location share) to the spec and tickets 09 to 12; ticket 08 now depends on them.
- Wrote sprint plan `.scratch/realestate-agent-bots/sprints.md` (3 sprints: core, operate and book, location and release).

## 2026-11-28
- Implemented tickets 01-12 in `src/agents/`: dataset import and search (`dataset.ts`, `csv.ts`, `unit-type.ts`), bot/appointment/message collections (`types.ts`), conversation engine with `search_listings` and `book_appointment` tools (`engine.ts`, `llm.ts`), Appointment state machine (`appointments.ts`), grammY manager, Listing cards, Property Agent link/confirm/decline and location relay (`telegram.ts`), the `/agents` console with test chat, chat logs, appointments and dataset UI (`http.ts`, `views/`), and sample data seeding (`sample.ts`, `dataset/`).
- Wired into `src/main.ts` and `src/server.ts`; added an Agents link to the dashboard nav.
- Delegated test writing and verification to Codex through `comms/2026-11-28-agent-bots-testing.md`.
- Docs: GLOSSARY entries, ADR 0008, README section, `.env.example`.
- Ticket 08: verified GLOSSARY, ADR 0008, README and `.env.example` against `src/agents/`; clarified README seeding and booking-before-link behaviour. Added `test/agents/e2e.test.ts` (sample bot, scripted LLM, recording Telegram transport, console views) and wrote `.scratch/realestate-agent-bots/report.md`. Live Telegram and a real LLM were not available and are recorded as unchecked.

## 2026-11-30: Ticket 15 — one Listing at a time
- Added per-chat queue, shortlist, pending choice and confirmed choice in `agentChatStates`. The engine sends one Listing and channel-neutral actions; booking checks the confirmed choice in code. Telegram renders action buttons after the card.
- Updated the sample Conversation Guide and end-to-end flow.

## 2026-11-30: Ticket 14 — add a Listing in chat
- Added a persisted Property Agent draft with field questions based on the Dataset mapping, price and unit validation, 1–6 Telegram photos, and Save/Edit/Cancel review. Saved rows have `source: chat`, show on the Dataset page and appear in search. Re-import retains chat rows.

## 2026-11-30: Ticket 13 — reschedule
- Added a guarded reschedule request and Property Agent decision. The current time remains while pending; accepted and declined proposals enter history. The appointments page shows the proposed time.

## 2026-11-30: Ticket 16 — location button and review
- Added Telegram `request_location` keyboard, oldest-waiting matching, pin echo and explicit Property Agent approval before relay. The fake Telegram harness renders the button and accepts photos.

## 2026-11-30: Follow-up verification
- Ran type checking, all 28 Agent Bots tests, and the full suite (421 tests); all passed.
- Bound each reschedule button to a unique request token so an old button cannot decide a later request for the same Appointment. A pin replied to an expired location prompt now gets a clear refusal instead of falling through to another Appointment. Added regression checks to the Telegram adapter tests.
- Corrected saved photo paths for chat-added Listings so Customer cards can load their images from `dataset/images/`.
- Bound each location approval to the pin the Property Agent saw, so an old approval button cannot share a replacement pin.

## 2026-12-24: Rebase of tickets 13–16 onto main (issue #66)
- Rebuilt PR #65 on current main and kept main's quote grounding, replay protection, delivery claims, index compatibility and stable listing references. The details are in `comms/2026-11-30-agent-bots-tickets-13-16.md`.
- Reschedule keeps the Appointment `_id`, `listingId` and `scheduledFor` until the Property Agent confirms a token-bound button. The new delivery kinds `reschedule` and `rescheduleDecision` are tracked and can be retried.
- Chat Listings live in `src/agents/listing-drafts.ts` and are saved through `writeWorkspaceInventory`, so re-import retains them.
