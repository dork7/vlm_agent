# Appointment compatibility

2026-12-03. Inspected issue #15, the release candidate at `c380023` and the local owner-store snapshot at `3ceebc7`. The release persists one Bot Appointment shape for Telegram and SIP. The owner snapshot's unique request index collides with Bot rows if installed on the shared collection.

Added the [field and state mapping, isolated rollout default and rollback](../market/appointment-compatibility.md) and a [synthetic MongoDB regression test](../../test/agents/appointment-compatibility.test.ts) covering mixed rows, index creation, reads and duplicate requests. The owner-scoped workflow remains a product and rollout decision. No deployed database or credentials were used.

Local verification passed on MongoDB 8.2.6. The compatibility, property workspace, Agent Bot engine and Telegram suites passed all 16 tests. Typecheck and the Git whitespace check passed.

2026-12-04. Rechecked issue #15 against `ef457b2`. The release keeps the Bot Appointment model in `appointments`. Extended the mixed-fixture test to exercise the active and inbound booking indexes, the replay-index upgrade, and rejection of a second Bot write when the historical owner index is already installed. The decision record lists the exact deployment and database evidence needed to assess an owner rollout. The evidence for this change comes from the repository and synthetic MongoDB fixtures.

`npm test -- --maxWorkers=2` passed all 796 tests across 47 files. Typecheck and the Git whitespace check passed.
