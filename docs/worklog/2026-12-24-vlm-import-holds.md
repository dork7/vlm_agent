# Import holds for bad price, missing terms and missing photos

2026-12-24 · [Issue #68](https://github.com/dork7/vlm_agent/issues/68) (from [#25](https://github.com/dork7/vlm_agent/issues/25))

## What changed

- `importDataset` checks every imported row with `rowHolds`. A row is held when its mapped price does not parse to a number, its mapped lease terms are empty, or one of its listed photo files is missing from `images/`. The reasons are stored on the row as `holds`. Rows that need no hold have no `holds` field.
- `currentListing` now also requires `holds` to be absent. Customer search, listing cards (`getListing`), the engine's shortlist and booking checks, voice search and Appointment availability all use it, so held rows never reach customers. `availableListing` is unchanged, so held rows remain visible in the Properties workspace with a "Held" label.
- Each committed import stores `report` on the Dataset. It includes `persisted`, `eligible` (counted in the import transaction with the configured freshness window), `held` (row, reference, reasons), `excluded` (withdrawn, stale or archived) and `rejected`. The console routes pass `listingMaxAgeDays` to the importer.
- The Dataset page shows the import report and lists held rows with their reasons. The Agents index has Eligible, Held, Excluded and Rejected columns.
- A workspace edit recalculates terms and price holds. A missing photo stays held until a re-import finds the file, because the workspace cannot check files.
- Workspace-created rows and Chat Listings are never held. They are operator-authored and validated where they are entered.

## Decisions

- A structural CSV/JSON error still rejects the whole file and keeps the previous Dataset, so `rejected` is 0 for every stored import. The field is there so the report always shows the four counts the ticket asks for.
- Held rows are still persisted, and they keep their Listing ID through refreshes. A fix in the source releases the hold without changing existing links.
- Datasets imported before this change have no `report`, and their rows have no `holds`. They show "—" until re-imported.

## Tests

- New `test/agents/import-holds.test.ts` imports `docs/market/fixtures/synthetic-brokerage-export.csv` at `2026-12-03T08:00:00Z` with the two shipped images and a 30-day window. It asserts 100 persisted, 95 eligible, the SYN-098/099/100 holds with reasons, and SYN-096/097 excluded. It also checks that SYN-001 is returned at AED 3,550/month, that the console and index counts render, that a re-import releases a fixed hold, and that a workspace edit releases a terms hold but not a photo hold.
- The shared test fixture `test/agents/helpers.ts` now writes the Marina photo it lists. Under the new rule, a missing photo would otherwise hold that row and hide it from the many tests that search for it.
