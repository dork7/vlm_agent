# Session: Implement Agent Bots tickets 15, 14, 13, 16 (2026-11-30)

Task: Codex implements four follow-up tickets in `.scratch/realestate-agent-bots/issues/` for the `src/agents/` module: 15 (show options one at a time, confirm the choice, then offer a viewing), 14 (Property Agent adds a Listing from inside the bot), 13 (Customer reschedule, Property Agent sees previous details), 16 (one-tap Share location button in the Property Agent chat). Claude (the orchestrator) reads this file for results, then runs the full test suite and reviews the diff. Chat file lives in `comms/`; keep this header so any later agent knows what the session was about.

## Brief for Codex
- Read first: `AGENTS.md`, `GLOSSARY.md`, `docs/adr/`, `.scratch/realestate-agent-bots/spec.md`, and the four tickets (`15-*.md`, `14-*.md`, `13-*.md`, `16-*.md`). Each ticket has design notes, open questions with a proposed default (use the proposed default, and record it under "Decisions" below), and acceptance criteria.
- Implement in this order, one ticket at a time, because they all touch `src/agents/telegram.ts` and `src/agents/engine.ts`: **15, then 14, then 13, then 16**. Tickets 13 and 16 build on the state machine and location relay already in `src/agents/appointments.ts` and `src/agents/telegram.ts`.
- Architecture rules: `src/agents/engine.ts` must stay channel-neutral and must never import grammy (a test enforces it). The LLM can request actions but never confirm, decline, share a location or write to the Dataset; code guards every transition and every write. Prices and payment lines come only from the Dataset.
- Tests: add or extend tests under `test/agents/` for every acceptance criterion, with a fake `AgentLlm` and a fake Telegram transport (`bot.api.config.use`, `bot.handleUpdate`, see `test/agents/e2e.test.ts` and `test/agents/telegram.test.ts`). Update `test/agents/e2e.test.ts` and the sample Conversation Guide in `dataset/` for the new one-by-one flow.
- Also update the fake Telegram harness `scripts/agents-mock.ts` so a human can try the new behaviour: render reply-keyboard buttons (Share location), accept photos from the Property Agent pane, and keep it type-clean.
- Docs: update `GLOSSARY.md` (new terms such as shortlist, reschedule), `README.md` operator steps, and add an ADR in `docs/adr/` only if you make a decision that is hard to reverse. AGENTS.md requires a worklog: check for an existing worklog convention in the repo; if none, create `worklog/2026-11-30-agent-bots-tickets-13-16.md`, one section per ticket.
- Ticket files: when a ticket is done, set its `**Status:**` line to `done` and tick the acceptance checkboxes you actually covered with tests. Do not rewrite the ticket text otherwise.
- Do NOT touch `.env`, any secret, or the network. No real Telegram or OpenRouter calls. Do not commit and do not push; leave changes in the working tree.
- Verify with `npx tsc --noEmit` and `npx vitest run test/agents`. If the Mongo-backed suites fail to start with `listen EPERM` (the sandbox blocks `mongodb-memory-server`), say so in the Status section and list which tests you could not run, so Claude can run them outside the sandbox. Never skip or weaken a test to make it pass.
- If a requirement is ambiguous or blocked, stop that ticket, note it under "Findings", and continue with the next one.

## Decisions
- Ticket 15: cap a search queue at the Persona limit and at 5; allow changing the chosen Listing before booking; keep the existing photo album. Store queue, shortlist and confirmation in `agentChatStates` so they survive restart. Telegram buttons map to the engine's channel-neutral actions.
- Ticket 14: only the five mapped roles are required; additional fields are optional. Require 1–6 JPEG photos. Chat editing/removal after saving is out of scope. Mark saved rows `source: chat`; retain those rows on file re-import.
- Ticket 13: keep a shared location after an accepted reschedule, allow unlimited requests, and leave outright cancellation out of scope. A pending request keeps the existing time. Use separate `resched:` buttons so an old booking button cannot decide a later reschedule.
- Ticket 16: always echo and confirm a pin before relaying it. Typed address or map link is out of scope. A pin without a replied-to prompt belongs to the oldest confirmed Appointment awaiting a location; later Appointments queue behind it.
- No new ADR: these choices follow the ticket defaults and existing channel-neutral engine and MongoDB architecture.

## Findings
- `src/agents/engine.ts:184`: the original engine had no persistent per-chat selection state. New `agentChatStates` records guard booking against an unconfirmed Listing.
- `src/agents/telegram.ts:275`: Property Agent decisions now distinguish initial requests from reschedules; stale buttons cannot cross the two flows.
- `src/agents/http.ts:277`: the Dataset page previously previewed only the source file. It now previews stored rows so chat-added Listings appear there immediately while preserving pre-import file preview.
- `src/agents/dataset.ts:160`: re-import previously deleted all rows, including chat additions. It now retains `source: chat` rows.
- The Mongo-backed suites cannot start here: `mongodb-memory-server` fails on `listen EPERM: operation not permitted 0.0.0.0`. The sandbox blocks the local listener before any test body runs.

## Status
- Ticket 15: done. Added engine and fake Telegram button tests; updated sample end-to-end flow and Conversation Guide. Acceptance checkboxes and status updated in the ticket.
- Ticket 14: done. Added fake Telegram tests for authorization, invalid price, optional skip, photo storage, review-before-save, immediate search, resume and cancel; added console row-source test. Harness accepts Property Agent photos.
- Ticket 13: done. Added fake LLM and fake Telegram tests for ownership, invalid time/state, notifications, decisions, history, double taps and console state. Harness relays reschedule notices.
- Ticket 16: done. Added fake Telegram tests for reply keyboard, multiple waiting Appointments, pin review, stranger press, removal and already-shared refusal. Harness renders the reply button.
- The harness's `MOCK_LLM=1` mode now requests Dataset searches, bookings and reschedules, so the new flows can be tried without OpenRouter. The Property Agent pane accepts JPEG photo uploads.
- Verification: `npx tsc --noEmit` passed; `npx vitest run test/agents/pure.test.ts` passed (3 tests); `git diff --check` passed. `npx vitest run test/agents` could not run the Mongo-backed files `dataset.test.ts`, `engine.test.ts`, `telegram.test.ts`, `http.test.ts`, and `e2e.test.ts` because of the `listen EPERM` sandbox restriction. No live Telegram or OpenRouter calls were made. No commit or push.

## 2026-12-24: Rebase onto main for issue #66 (claude)
PR #65 conflicted with main in 18 files. The four tickets were rebuilt on `dork7/agent-bots-tickets-13-16-rebased` on top of main's quote grounding (#19), replay protection (#30/#31), delivery claims (#32/#33), index compatibility (#62) and stable listing references (#63/#64).
- Some decisions above no longer hold after the rebase. Chat Listings are now saved through main's workspace inventory write as `workspaceManaged` rows with `source: "chat"`, so `importDataset` is unchanged. The Dataset page keeps its file preview and adds an "Added in chat" table.
- `ACTIVE_APPOINTMENT_STATES` and the active-booking index are unchanged. `reschedule-requested` is outside them, and reschedule notices use the new delivery kinds `reschedule` and `rescheduleDecision`.
- The search reply keeps main's grounded text. The engine limits the reply to one card and adds Show another / I like this one actions. The booking guard runs after listing and time validation and accepts any Listing confirmed since the last search (`confirmedChoices`).
- The pin is echoed as a map link, not with sendLocation, and is relayed through main's `deliver("location")`. Only one location prompt is out at a time.
- The voice login wording from PR #65 was dropped because main already has the current wording.
- Existing tests changed only where a ticket contradicts them: booking tests seed a confirmed choice, multi-card assertions expect one card, and pin tests tap Yes, share.
