# Customer purge follow-ups (#86)

2026-12-24. Built on branch `issue-86-purge-followups` from `main` at `a919dc3`. These follow up the purge from #71, found while verifying #82.

1. **An opt-out now outlives a purge.** Before it deletes a chat's takeover record, `purgeCustomer` writes an opt-out marker to `agentOptOutMarkers` for each takeover that has a suppression. A marker is `{ _id: HMAC-SHA256(salt, botId, channel, chatId), at }` and holds no chat ID or text. The salt is random per database and stored in `agentSettings` (`_id: "opt-out-marker-salt"`). `takeover.isGated` falls back to the marker when a chat has no takeover record. If the chat needs a record again, such as for a handoff request, `ensure` recreates it as paused (`requested`, with no ack deadline) and suppressed with empty text. Clearing the suppression, which only an admin can do, deletes the marker. The audit entry records `optOutsKept`.
   - Caveat: the salt sits in the same database. Numeric Telegram chat IDs can be brute-forced by anyone who can read both the salt and the markers. The marker only prevents casual re-identification. It does not anonymise the data. (Fixed in #96: the key is now the deployment secret `OPT_OUT_MARKER_SECRET`.)
2. **Retention gaps.** When `CUSTOMER_DATA_RETENTION_DAYS` is set, `cleanupExpiredCustomerData` also does the following:
   - It removes `suppression.text` and every event `note` from takeover records older than the cutoff that it keeps. The state and suppression stay, so an opt-out is still in force. This is counted as `agentTakeovers.deidentified`.
   - It deletes `agentChatStates` whose chat has no message left after the message cleanup. Chat states have no timestamp of their own.
   - It deletes customer `crmRefs` created before the cutoff whose chat has no message and no identified Appointment left. Agent references are kept.
   - It de-identifies owner-shape records in `ownerAppointments` and `appointments` whose `startsAt` (or `createdAt` when there is no `startsAt`) is older than the cutoff. It uses the same de-identification as the purge.
   - It now returns counts for every purge collection.
3. **Partial purges are on record.** The audit entry is written with `status: "incomplete"` before anything is removed. It is updated with counts at the end and set to `"complete"`. If a step throws, the entry keeps the counts reached so far, without the error text. Each step is idempotent, so rerunning the purge finishes the job and writes its own complete entry. Markers are written first, so the opt-out survives a failure at any later step.
4. `main.ts` shutdown now calls `agents.stopCleanup()`.

## Tests

`test/agents/purge.test.ts`, `customer purge follow-ups (#86)`:

- An opted-out chat is purged and then writes again. The reply is suppressed and the model is not called. A handoff request recreates a suppressed record. A purged chat that never opted out stays automated. An admin clear removes the marker.
- The retention test checks scrubbed opt-out text with the gate still closed, orphaned chat-state deletion, CRM-reference ageing and owner-record de-identification. It also checks that a second run changes nothing.
- An injected `crmRefs.deleteMany` failure leaves an `incomplete` audit entry with partial counts, holding no chat ID or error text. The opt-out is still in force, and a rerun completes.

Against `main`'s `purge.ts`/`takeover.ts` all three fail. So does the updated #71 retention count assertion, which now also expects the scrubbed takeover and the aged chat state. With the change, the file passes 11 of 11.
