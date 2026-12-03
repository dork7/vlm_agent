# Appointment compatibility

2026-12-03. Inspected issue #15, the release candidate at `c380023` and the local owner-store snapshot at `3ceebc7`. The release persists one Bot Appointment shape for Telegram and SIP. The owner snapshot's unique request index collides with Bot rows if installed on the shared collection.

Added the [field and state mapping, isolated rollout default and rollback](../market/appointment-compatibility.md) and a [synthetic MongoDB regression test](../../test/agents/appointment-compatibility.test.ts) covering mixed rows, index creation, reads and duplicate requests. The owner-scoped workflow remains a product and rollout decision. No deployed database or credentials were used.

Local verification passed on MongoDB 8.2.6. The compatibility, property workspace, Agent Bot engine and Telegram suites passed all 16 tests. Typecheck and the Git whitespace check passed.
