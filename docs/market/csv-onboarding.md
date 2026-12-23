# CSV onboarding timing protocol (#25)

The [100-row synthetic export](fixtures/synthetic-brokerage-export.csv) exercises file intake and operator decisions. The pilot run still requires a brokerage-authorized, brokerage-owned export and image bundle, a participating operator, and verification of [refresh consistency (#17)](https://github.com/dork7/vlm_agent/issues/17) and [listing freshness (#18)](https://github.com/dork7/vlm_agent/issues/18) on the selected revision. Target: **30 minutes or less from opening a complete export to verifying the first valid listing in customer search**.

## Setup and expected results

Use an isolated checkout of the app revision under test, an empty test workspace and disposable MongoDB (replica set if the importer uses transactions). Use an isolated dataset directory and keep all external sends disabled. Copy the CSV to that directory and copy the shipped `dataset/images/listing1-a.png` and `listing1-b.png` from ticket 08 under its `images/` subdirectory. Leave `missing-synthetic.png` absent. Use `2026-12-03T08:00:00Z` as the fixture clock, with a hypothetical 30-day freshness window for the review.

| Confirm with the operator | Fixture column or decision |
| --- | --- |
| Stable identifier and update feed semantics | `external_id`, uniqueness and whether omission means withdrawal. Use the reference-field selector where available. |
| Status and freshness | `status`, `updated_at`, timestamp zone, maximum age, status mapping and withdrawal precedence. Candidate source-retired flags do not imply automatic consumption of these CSV fields. |
| Location and unit | Map location → `community`, unit type → `bedrooms`. Confirm aliases, studio semantics and normalization. |
| Rent and terms | Map price → `asking_rent`, payment → `lease_terms`. Confirm AED, monthly period (separate source columns), inclusions and missing-term treatment before exposing quotes. |
| Photos | Map images → `photo_files`. Confirm path resolution, display order, permitted rights and missing-file handling. |
| Other columns | Review title and all included columns for display, search/model transmission and minimum scope per [#20](pilot-data-inventory.md). |

The file contains 100 unique external IDs and valid CSV structure. At the fixture clock, 95 rows pass the exercise's completeness and eligibility criteria. Keep `SYN-096` withdrawn and `SYN-097` stale out of new matches. Hold `SYN-098` for a missing file, `SYN-099` for operator confirmation of missing terms and `SYN-100` for a nonnumeric price. Since #68 the importer holds `SYN-098`, `SYN-099` and `SYN-100` automatically and reports persisted, eligible, held (with reason), excluded and rejected counts separately. Withdrawn and stale rows stay excluded as before (#18). Record operator confirmations of these holds separately from application rejects. If a tested revision predates #68, publish only the reviewed eligible file for customer-visible rehearsal and record that manual step and its time.

## Instrumented run

1. Record run ID, synthetic or brokerage-owned cohort, operator role/experience, app SHA, dataset and image bundle hashes, row count, file sizes, environment, and initial database state. Use a stopwatch or monotonic event clock for elapsed times and UTC timestamps for audit. Start when the operator first opens the delivered export and bundle. Log export delivery or provisioning wait separately, and include operator confirmation waits, retries and corrections in elapsed time.
2. Use `/agents/datasets/new` in the isolated console to select or upload the source, then review guessed mapping, choose required fields and confirm reference and publication rules. Capture each event below via an observer or local harness, correlating console requests and importer start/finish by run ID. Keep raw data out of timing logs. Record if any step was performed manually.
3. Validate the preview and report counts, make any corrections and publish. Connect the dataset to an isolated test bot or use the same inventory search entry point the customer channel uses. Verify the first valid listing against its source row including ID/reference, location/unit, price/currency/period, terms, eligibility and at least one decodable expected image. `SYN-001` is the fixture checkpoint, a studio in Synthetic Marina at AED 3,550/month. Stop the primary clock at verification. Continue timing until the entire import or remediation pass is reconciled.
4. Try a second refresh in the isolated workspace with a rejected import while searching existing stock and record observed availability, revision and outcome. Verify stale and withdrawn records are unavailable for new cards or requests on the target release revision, or record the manual hold and the automated gap. If the first valid listing never appears, report the elapsed observation window and failure reason.

| Event to capture | Fields or derived measure |
| --- | --- |
| Export opened, preflight completed | Start and elapsed ms, row/image counts, format and normalization issues |
| Mapping started and confirmed | Start/end and elapsed seconds, auto-suggested vs manually picked fields, discussions, corrections and retries |
| Upload started/ended, parser completed, publish started/ended | Per-attempt elapsed seconds, bytes, responses, parsed/stored counts, missing images and errors |
| Review hold/reject/resolved | External ID or redacted row reference, stage, reason, outcome, operator confirmation; count unique held/rejected rows plus whole-file failures |
| First valid listing verified | UTC, elapsed minutes since export opened, expected vs observed truth, pass/fail of 30-minute target |
| Reconciliation completed | Final eligible, held, rejected and persisted counts, total elapsed, active work/wait breakdown and refresh result |

Keep an empty result row per run with these event fields and attach the issue summary and remediation time. Report fixture and brokerage results with separate denominators.

The local fixture check ([#68](https://github.com/dork7/vlm_agent/issues/68), `test/agents/import-holds.test.ts`) imports this export into a disposable MongoDB replica set at the fixture clock with the two shipped images, `external_id` as the reference and a 30-day freshness window. The importer stores all 100 rows and applies the holds itself. Its report shows 100 persisted, 95 eligible, 3 held, 2 excluded and 0 rejected. `SYN-098` is held for a missing photo file, `SYN-099` for empty lease terms and `SYN-100` for a nonnumeric price. Withdrawn `SYN-096` and stale `SYN-097` stay excluded. Held, withdrawn and stale rows are absent from customer search, listing cards and booking checks. Customer search returns `SYN-001` as a Synthetic Marina studio at AED 3,550/month. The Dataset console and the Agents index show the same counts and list each held row with its reason. A re-import that supplies the missing file releases that hold. A workspace edit that fills in the terms or price releases those holds. A missing photo stays held until a re-import finds the file. Structural errors still reject the whole file and leave the previous Dataset in place, so a stored import always reports 0 rejected rows. An earlier check on candidate `c380023` showed that a refresh with a duplicate reference is rejected and the original 100 rows are kept. Operator mapping and elapsed time to first valid listing still await a measured run.
