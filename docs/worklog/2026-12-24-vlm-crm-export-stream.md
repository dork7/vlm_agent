# CRM export: streamed CSV and appointments without createdAt (#99)

2026-12-24. Branch `issue-99-crm-export-stream` from `main` at `1c51ca5`. Paused once on the owner's instruction, then resumed and finished; `main` at `e448f5e` merged in.

Done:
- `streamCrmExport(store, sink, options)` hands each row (or blocked row) to a sink as its batch is built and returns counts. Nothing holds more than one batch; the opaque-ref cache is per batch. `buildCrmExport` is now a thin wrapper that collects into arrays.
- CSV download: `spoolCrmCsv` writes the CSV to a private temp file (`mkdtemp` + mode 0600) in 64 KB chunks, then the route streams that file and deletes it on close. The body is byte-identical to `toCsv`, and the `x-crm-exported-rows` / `x-crm-blocked-rows` / `x-crm-blocked-reason` headers stay because the counts are known before the headers go out. A `content-length` header is set from the file size. An export error still returns a 500 rather than a truncated 200.
- Console page: counts all rows but keeps only the 200 blocked rows it shows.
- No `createdAt`: `appointmentCreatedAt` falls back to the `_id` timestamp, used by `viewingRevisions`. The export pages dated Appointments by `(createdAt, _id)` as before and Appointments without a `createdAt` date by `_id`, then merges the two by effective time, so neither keyset meets a missing value. For normal data the undated query is empty and the order is unchanged.
- Admin-only gate unchanged.

Tests (synthetic, `test/agents/crm-handoff.test.ts`, 22 tests, 4 new plus a literal CSV byte assertion): `_id` fallback in `viewingRevisions` (failed before: TypeError on getTime); mixed dated/undated/null-createdAt export in order, once each, batch sizes 1/2/3/500 (failed before: TypeError); rows reach the sink before later batches are read (failed before: no streaming API); CSV route byte-identical to `toCsv`, same headers, admin gate, no spool left behind (guard, passes before and after).

Heap (throwaway script, not committed, run in separate temporary worktrees of `main` and this branch): 1 bot, N confirmed Appointments (2 rows each), consent defined, GC forced every 4000 rows during the download; the most heap retained above the pre-request baseline, two runs each:

| Appointments (rows) | main | this branch |
|---|---|---|
| 5,000 (10,000) | 3.2 / 2.7 MB | 0.5 / 0.7 MB |
| 20,000 (40,000) | 13.4 / 13.8 MB | 0.5 / 0.9 MB |

The body bytes match in every run (1,620,133 and 6,480,133).

Verification: `npm run typecheck` exit 0. Every test file run on its own after merging `main`: 58 files, all exit 0, 982 tests passing, none failed; `test/agents/crm-handoff.test.ts` 22 passed. The 2 `*.slow.test.ts` files exit 1 with "No test files found" because `vitest.config.ts` excludes them unless `SLOW_TESTS` is set; same on `main`.

Out of scope: the dated query sorts by `(createdAt, _id)` without a matching index (as before this change).
