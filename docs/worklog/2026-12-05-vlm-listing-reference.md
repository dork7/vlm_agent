# Stable Listing references and Appointment history

2026-12-05 · [Issue #30](https://github.com/dork7/vlm_agent/issues/30)

Main at `762596f` already includes the Listing reconciliation and regression coverage from local commit `c3e6fba` through [PR #63](https://github.com/dork7/vlm_agent/pull/63). A Dataset maps a unique, non-empty source reference into `sourceReference` independently of the row's `index`. Reconciliation keeps the MongoDB Listing ID already shared by Properties, voice search and viewing requests. When mapping a reference for the first time after older fingerprint-only imports, it prefers the current Listing over retired copies.

The integration regression uses two records from the repository's [synthetic export](../market/fixtures/synthetic-brokerage-export.csv). It books a viewing against the active property ID, maps the fixture's `external_id` through the console during a reorder and repricing, and checks that the same ID now points to the new row position and rent. The calendar links to that Property using the saved Appointment summary. When the source marks the Listing withdrawn, the Property drops out of customer search and both Appointment views show the original summary with “Archived or unavailable.” The test also checks that the saved Appointment stays intact. Current main already covers listings omitted from a refresh and their subsequent return.

The new test reproduced the missing label on main and passed after the change. `npm test` passed all 800 tests across 47 files. `npm run typecheck` and `git diff --check` passed.

## Freshness review follow-up

Both Appointment views now apply the same `LISTING_MAX_AGE_DAYS` policy as customer search. The regression books a viewing while its Listing is within the policy window, advances the clock, and checks that the expired Listing loses its live link and gains the “Archived or unavailable” label. The saved summary stays the same. A second Listing at the inclusive cutoff remains available in search and both views.

The new assertion reproduced the missing label before the fix. All 274 focused tests passed. The full suite passed all 800 tests across 47 files with `npm test -- --maxWorkers=1` after parallel runs encountered temporary MongoDB port collisions. Typecheck and `git diff --check` passed.

The standards review found that the README described existing Appointments as unaffected. Issue #30 calls for older snapshots to resolve or show a clear archived label. The README now explains that the saved summary persists while the availability label and dashboard calendar link follow the current Listing rules. The shared helper is named `currentListingIds` to match the inventory query it uses.

## Brokerage mapping gate

An authorized brokerage operator must identify the source column and confirm that its values are unique within the Dataset, stable across refreshes, and never reassigned to another Listing. The operator should confirm omission and withdrawal semantics and compare a representative initial export and refresh against existing active Property IDs before production rollout. The selected column `external_id` belongs to the synthetic fixture. The production mapping and that comparison remain open under issue #30.
