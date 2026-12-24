# Opt-out marker follow-ups (#96)

2026-12-24. Follow-ups from verifying #95, on branch `issue-96-opt-out-marker-followups` from `main` at `43a66dc`.

1. **Chat Logs shows a marker-kept opt-out.** `takeover.status(key)` returns the takeover record, or, if a purge removed the record, the paused and suppressed record that `ensure` would recreate from the opt-out marker (`fromMarker: true`). The logs route renders that instead of "The bot is answering this chat.", adds a note that an opt-out marker kept the opt-out, and offers Clear opt-out (admin only, revision 0). `clearSuppression` now calls `ensure` first, so a marker-only chat gets its record back and the clear lifts it and deletes the marker.
2. **A purge rerun completes the original audit entry.** A purge stores a keyed `subjectRef` on its entry only while the entry is `incomplete`. A rerun for the same subject finds incomplete entries by that reference and records them in `completes`. On success it marks them `complete` with `completedBy` and `completedAt`, and removes `subjectRef` from both entries. A purge of a different subject never touches them. The purge page names the entry it finished.
3. **The marker key is a deployment secret.** `OPT_OUT_MARKER_SECRET` must be at least 32 characters and cannot be the `.env.example` placeholder. It is required when `NODE_ENV=production`; both `loadConfig` and `prepareOptOutSecret` enforce this. `createAgents` calls `prepareOptOutSecret` at startup. If the stored salt still exists, the secret must equal it while markers exist (the migration), and the stored copy is then deleted. A mismatch with markers present fails startup instead of silently lifting opt-outs. Outside production with no secret, the app warns and uses the stored salt as before. Migration steps: `docs/agents-pilot-setup.md`, "Opt-out marker secret".

Tests (synthetic, no Telegram) are in `test/agents/opt-out-followups.test.ts` (11) and `test/config.test.ts` (1 new). Against `main`, 10 of the 11 new agent tests failed and the config test failed. The one passing case is a control: a chat with neither a record nor a marker still reads as automated.

Verification: `npm run typecheck` exit 0. Every test file run on its own: 59 files, all exit 0, 965 tests passing. `takeover`, `purge`, `http` and `opt-out-followups` were rerun after the last source change and passed.

## Verify follow-up (PR #101 at 210ecfb)

The verify run found a gap: the mismatch guard only worked while the old salt document existed. After the migration, a restart with a different or mistyped secret was accepted. A restart without the secret, when `NODE_ENV` was not exactly `production`, created a fresh salt. Both silently lifted every kept opt-out.

- `agentSettings` now stores a key check, `opt-out-marker-check`: an HMAC of a fixed string under the key, never the key itself. `prepareOptOutSecret` refuses to start when the check does not match the chosen key while markers exist.
- `legacySalt` never creates a salt while markers exist. That covers the lazy path too.
- The `.env.example` placeholder is refused only in production; in development it counts as unset. The pilot docs say to set `NODE_ENV=production`.
- Tests: refuse a different or mistyped secret after migration; refuse a missing secret outside production without creating a salt; refuse a fresh salt with no check stored; allow a key change with no markers; placeholder accepted in development and refused in production, in both `loadConfig` and `prepareOptOutSecret`. Against 210ecfb, 5 tests fail.

Verification after the follow-up: `npm run typecheck` exit 0. Every test file run on its own: 59 files, all exit 0, 969 tests passing (`opt-out-followups` now has 15).
