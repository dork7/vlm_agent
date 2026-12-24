# Customer data purge and deletion rehearsal (#71)

2026-12-24. Built on branch `issue-71-customer-purge` from `main` at `09ec0c6`, which includes the CRM refs from #79 and the import holds from #78. Later merged `main` at `8fc383c` to pick up the takeover gate (#77). The blocker #66 was already merged.

- `src/agents/purge.ts` adds `purgeCustomer(store, { channel, chatId }, { actor, appointments })`. It works across every bot and covers:
  - `agentChatStates`, `agentMessages`: deleted.
  - `agentTakeovers` (#67, merged in PR #77): deleted, including the opt-out suppression and the event notes that quote the Customer. If the same chat writes again later, it starts as a new automated chat.
  - `appointments`: de-identified by default (decision record) or deleted. De-identification sets `customer` to `{ channel: "purged", chatId: "purged:<id>", name: null }`, clears `pendingLocation` and the delivery `error` text, removes `requestIds` and sets `purgedAt`. Because the channel is no longer `telegram`, delivery retry and reconcile cannot match the record.
  - Owner-shape records (SIP only, matched by `sourceRoom`): handled the same way in `appointments` (legacy) and `ownerAppointments`. Their `customer` and `sourceRoom` are cleared.
  - `crmRefs`: the `cust` reference keyed `<botId>:<channel>:<chatId>` is deleted, with the chat ID regex-escaped. Later exports of the de-identified Appointment get a new, unlinkable reference.
- Every purge writes one `agentAudit` entry: `{ action, ref, at, actor, appointmentMode, counts }`. It contains no channel, chat ID, name or text.
- Console: `/agents/purge` (admin-only, on top of the console's operator check). It shows a count preview, requires a typed `PURGE` and a mode, and then shows per-collection counts and the audit reference.
- Retention: `CUSTOMER_DATA_RETENTION_DAYS` is unset by default, which means no cleanup. When set, `scheduleRetentionCleanup` runs at startup and daily. It deletes messages older than the cutoff and old takeover records that are back in automation with no opt-out, de-identifies Appointments whose viewing time is older, and writes an audit entry. No period is hard-coded.
- Not covered (outside the app): CRM rows already downloaded, Telegram-side history, logs and backups. Main-app collections (`processedMessages`, `runs`, `clarifications`, `changes`) belong to the voice notes bot's own users and hold no Agent Bot customer data.

Tests: `test/agents/purge.test.ts` (8 tests). The rehearsal seeds a synthetic subject in two bots plus an unrelated subject. After the purge, it scans every document in every collection for the subject's chat ID, name, text and pin, and checks that the unrelated subject is unchanged. Other tests cover delete mode, channel scoping, SIP owner records in both collections, CRM key escaping, subject validation, retention config and cleanup, and the admin-only console flow.

Open: when an inbound message arrives during a purge, it starts a new chat. The owner (#20) still has to choose retention periods.
