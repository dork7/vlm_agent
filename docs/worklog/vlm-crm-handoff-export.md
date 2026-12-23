# CRM handoff export (#69)

2026-12-24. Built the provisional v1 CRM handoff from [crm-handoff.md](../market/crm-handoff.md) on branch `crm-handoff-export-69`, from `main` at `15a5ae7`. The blocker #66 (PR #65 rebase) was closed and merged before this started.

- `src/agents/crm-handoff.ts` builds one canonical row per viewing revision. Revisions come from the Appointment's own history: request, broker decision, location share, then a request and a decision for each reschedule. A pending reschedule counts as one more revision. The latest revision number only goes up as the Appointment changes.
- Status mapping: `location-shared` and reschedule outcomes map to `confirmed` only when `decidedAt` (the broker's decision) is recorded. Otherwise they map to `unknown`. A pending reschedule maps to `unknown`. Declined stays `declined`.
- `office_ref` is `office-<botId>` and `viewing_ref` is `view-<appointmentId>`. `customer_ref` and `agent_ref` are random opaque refs stored in `crmRefs`, keyed by bot plus chat or Telegram ID, so neither raw ID leaves the app. `external_listing_id` is `stock:<sourceReference>`. A Listing without a durable reference blocks the row.
- Every value is checked against its ID or enum format. Values starting with `= + - @`, tab or CR are rejected. A rejected or unconsented row is listed as blocked and never exported.
- Consent: `AgentsOptions.crmConsent` is unset because the owner has not defined a consent source (#29). Every row is therefore blocked. The console page says so, and the CSV response carries `x-crm-blocked-rows` and `x-crm-blocked-reason` headers.
- Console: `/agents/crm-handoff` (summary and blocked rows) and `/agents/crm-handoff.csv` (UTF-8 download). Both require `isAdmin`, on top of the console's operator check.
- `src/agents/crm-adapter.ts` is a synthetic in-memory CRM keyed by `office_ref + viewing_ref`, with `deliverRow` doing a lookup before any retry after a lost receipt. It makes no network calls.

Tests: `test/agents/crm-handoff.test.ts` (15 tests) covers status mapping, validation, the six adapter cases (first write, same-revision replay, conflict, stale, missing consent, lost receipt), export redaction and the admin-only download. All data is synthetic.

Verification: `npm run typecheck` passed. Every test file was run on its own: 48 files, 822 tests, all passing.

Out of scope, staying with the owner on #29: the real CRM, sandbox access and the consent source. Open question: there is no approved office roster, so the linked Property Agent of the bot stands in as the assigned agent.
