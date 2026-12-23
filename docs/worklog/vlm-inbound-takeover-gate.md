# Conversation-level human takeover gate (#67)

Parent: #35. Builds the local verification seam described in [inbound-takeover.md](../market/inbound-takeover.md).

## 2026-12-24

- Added `src/agents/takeover.ts`: one takeover record per chat in `agentTakeovers`, H1/H4 trigger detection, claim, explicit resume, admin opt-out clearing and overdue escalation. Every change bumps a revision so stale actions are rejected.
- Engine: registers triggers and checks the gate before reply work, after the model answers (H5) and before viewing or reschedule tool calls. Gated turns store only the Customer message.
- Telegram adapter: checks the gate before each Customer send (reply, cards, decision notice, location pin). The Property Agent can claim with a button or `/takeover`, and resume with `/resume <chat> <revision> <reason>`. The manager notifies and escalates to the Property Agent.
- Console: Chat Logs shows the takeover state with Take over, Resume (reason required) and Clear opt-out forms (`POST /agents/bots/:id/takeover`).
- Config: `TAKEOVER_ACK_MINUTES` (default 5). `main.ts` runs escalation every 30 seconds.
- Tests: `test/agents/takeover.test.ts` (6), plus HTTP and config cases. Typecheck passed. All 48 test files passed when run one at a time (815 tests).
- Open: the deadline value and after-hours policy are the owner's decision on #35. No Customer reminders exist in Agent Bots yet, so a future reminder path must call `takeover.isGated`.

## 2026-12-24, review fixes

- Review of `7500c20` found four Telegram replies that ran outside the gate: a bad `/link` code, the `/addproperty` or "add a new property" draft refusal, the photo refusal, and the location refusal. A non-agent sender in a gated chat now gets none of these. A text goes to the engine, which logs it and still records an opt-out. A photo or location is logged as `[Photo]` or `[Location]`. A valid link code and the Property Agent's own drafts and pins are unaffected.
- Triggers: H1 now catches "Can the agent call me tomorrow?" and "Can I speak to the owner?". H4 now catches "Please stop sending me listings". "Don't text me, call me" is now a request for a person, not an opt-out.
- Docs: escalation happens once per request; the app checks every 30 seconds.
- Typecheck passed. All 48 test files passed one at a time (821 tests).

## 2026-12-24, merge with main and follow-ups

- Merged main at `13210e9` (CRM handoff export, #79). The conflicts were additive, in the `http.ts` imports and the `AgentsStore` collections. Both the takeover collection and the CRM refs collection were kept.
- A button press from a gated Customer chat, including forged `draft:` or `takeover:` data, is now logged as `[Button] ...` and gets no callback answer.
- The location delivery re-checks the gate inside its send closure. If the chat is claimed after the first check, the pin stays held, the delivery is recorded as failed with a takeover note, and the Property Agent is told nothing was sent.
- "I need a human", "I want a real person" and "Human please" are now requests for a person.
- Typecheck passed. All 49 test files passed one at a time (838 tests).
