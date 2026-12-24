# CRM handoff export follow-ups (#80)

2026-12-24. Follow-ups found while verifying #79, on branch `issue-80-crm-export-followups` from `main` at `17be335`.

- 5000-row cap: `buildCrmExport` no longer stops at the oldest 5000 Appointments. It reads them in batches of 500 by `(createdAt, _id)`, so every Appointment is exported, newest included, and equal `createdAt` values across a batch boundary are neither skipped nor repeated. Opaque references are cached for the run, so a repeat customer costs one `crmRefs` lookup. The `limit` option was removed; `batchSize` is for tests.
- `crmRefs` after bot delete: `POST /agents/bots/:id/delete` now calls `deleteBotCrmRefs`, which removes every `crmRefs` entry keyed `<botId>:...` (customer and agent). Other bots' references stay.
- Location revision: kept. The share adds a revision with the status the broker's decision allows and no location data. Dropping it would lower revision numbers for viewings already exported. `docs/market/crm-handoff.md` now says what "keep location delivery out of the handoff" means.

Tests (all synthetic, in `test/agents/crm-handoff.test.ts`): 5000 Appointments, one newer and the seeded viewing all export, newest last (failed before: 5002 rows instead of 5004); batch paging with tied `createdAt` matches one-batch output; bot delete clears that bot's refs and keeps another bot's (failed before).

Verification: `npm run typecheck` exit 0. Every test file run on its own: 57 files, all exit 0, 944 tests passing. `test/agents/crm-handoff.test.ts` has 18 tests (3 new).
