# Import holds for bad price, missing terms and missing photos

2026-12-24 · [Issue #68](https://github.com/dork7/vlm_agent/issues/68) (from [#25](https://github.com/dork7/vlm_agent/issues/25))

## What changed

- `importDataset` checks every imported row with `rowHolds`. A row is held when its mapped price does not parse to a number, its mapped lease terms are empty, or one of its listed photo files is missing from `images/`. The reasons are stored on the row as `holds`. Rows that need no hold have no `holds` field.
- `currentListing` now also requires `holds` to be absent. Customer search, listing cards (`getListing`), the engine's shortlist and booking checks, voice search and Appointment availability all use it, so held rows never reach customers. `availableListing` is unchanged, so held rows remain visible in the Properties workspace with a "Held" label.
- Each committed import stores `report` on the Dataset. It includes `persisted`, `eligible` (counted in the import transaction with the configured freshness window), `held` (row, reference, reasons), `excluded` (withdrawn, stale or archived) and `rejected`. The console routes pass `listingMaxAgeDays` to the importer.
- The Dataset page shows the import report and lists held rows with their reasons. The Agents index has Eligible, Held, Excluded and Rejected columns.
- Every workspace create or edit recalculates all three holds. It checks the listed photo files in the Dataset folder, which the dashboard now receives as `datasetDir` (and which must match the pilot's folder). An edit can release a hold or add one, for example when it empties the lease terms or rent, or points at a photo that doesn't exist. If the folder isn't configured, an existing photo hold is kept.
- An import applies holds to every row it writes, workspace-created rows included. The report lists only rows of the file.

## Decisions

- A structural CSV/JSON error still rejects the whole file and keeps the previous Dataset, so `rejected` is 0 for every stored import. The field is there so the report always shows the four counts the ticket asks for.
- Held rows are still persisted, and they keep their Listing ID through refreshes. A fix in the source releases the hold without changing existing links.
- Datasets imported before this change have no `report`, and their rows have no `holds`. They show "—" until re-imported.

## Tests

- New `test/agents/import-holds.test.ts` imports `docs/market/fixtures/synthetic-brokerage-export.csv` at `2026-12-03T08:00:00Z` with the two shipped images and a 30-day window. It asserts 100 persisted, 95 eligible, the SYN-098/099/100 holds with reasons, and SYN-096/097 excluded. It also checks that SYN-001 is returned at AED 3,550/month, that the console and index counts render, that a re-import releases a fixed hold, and that workspace edits release or add holds. A photo hold is kept when an edit points at another missing file.
- The shared fixture still lists a missing `missing.jpg`. `dataset.test.ts` keeps its missing-image assertion and now also shows that the row is held and released by a re-import. Tests that need both fixture Listings visible call `provideFixturePhoto` first: the engine tests, one partial-failure dataset test and the SIP property-workspace test.

## Review fixes (verify of ad3b425)

- The pilot test regression came from the shared helper creating `images/`. The shared helper is restored, so it no longer does.
- A workspace edit no longer releases a photo hold just because the path changed. It checks the files.
- Holds are now recalculated on every workspace save, not only for rows that were already held.
