# Handoff: issue #66, rebase PR #65 (Agent Bot tickets 13-16) onto main

Branch: `dork7/agent-bots-tickets-13-16-rebased` (from `origin/main` c210706). Replaces PR #65.

## Status
- [x] Cherry-picked PR #65 and resolved conflicts, keeping main's code (#19 quotes, #30/#31 replay, #32/#33 delivery claims, #62 index compatibility, #63/#64 stable references).
- [x] Voice login wording dropped: main already has current wording (ADR 0010), so the PR's stale-wording edits were not applied.
- [x] Tests for tickets 13-16 and minimal edits to main tests that contradict the tickets.
- [x] `npm run typecheck`, `npm test`, `git diff --check`; PR with `Closes #66`, supersedes #65.

## Design decisions
- `ACTIVE_APPOINTMENT_STATES` (and so the `active_appointment_unique` index filter) is unchanged so existing indexes stay compatible (#62). `reschedule-requested` is a new state outside it; `OPEN_APPOINTMENT_STATES` includes it.
- Reschedule keeps `_id`, `listingId` and `scheduledFor`; only `requestedAt` holds the new time until the Property Agent confirms (`decideReschedule`, token-guarded buttons). New delivery kinds `reschedule` and `rescheduleDecision` use main's delivery claims.
- Chat Listings are saved through `writeWorkspaceInventory` as `workspaceManaged` rows with `source: "chat"`, so re-imports keep them (#63/#64 reconciliation).
- One-at-a-time choice and the booking guard live in the engine (`choiceStep`, `chatStates`); the Telegram adapter only renders `actions` as buttons.
- Share location: reply keyboard with `request_location`; the pin is echoed as a map link with Yes, share / Send again, then relayed through main's `deliver("location")`. One location prompt is out at a time.
- Coordinator left without answering the test-conflict question, so tests that directly contradict tickets 15/16 are edited minimally (seed a confirmed choice, tap Yes after a pin); all other assertions unchanged.
- PR: https://github.com/dork7/vlm_agent/pull/75 (CI pending at handoff).
