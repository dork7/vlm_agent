# CRM export: streamed CSV and appointments without createdAt (#99)

2026-12-24. Branch `issue-99-crm-export-stream` from `main` at `1c51ca5`. Stopped early on the owner's instruction; work in progress.

Done:
- `streamCrmExport(store, sink, options)` hands each row (or blocked row) to a sink as its batch is built and returns counts. Nothing holds more than one batch; the opaque-ref cache is per batch. `buildCrmExport` is now a thin wrapper that collects into arrays.
- CSV download: `spoolCrmCsv` writes the CSV to a private temp file (`mkdtemp` + mode 0600) in 64 KB chunks, then the route streams that file and deletes it on close. The body is byte-identical to `toCsv`, and the `x-crm-exported-rows` / `x-crm-blocked-rows` / `x-crm-blocked-reason` headers stay because the counts are known before the headers go out. A `content-length` header is set from the file size. An export error still returns a 500 rather than a truncated 200.
- Console page: counts all rows but keeps only the 200 blocked rows it shows.
- No `createdAt`: `appointmentCreatedAt` falls back to the `_id` timestamp, used by `viewingRevisions`. The export pages dated Appointments by `(createdAt, _id)` as before and Appointments without a `createdAt` date by `_id`, then merges the two by effective time, so neither keyset meets a missing value. For normal data the undated query is empty and the order is unchanged.
- Admin-only gate unchanged.

Tests (synthetic, `test/agents/crm-handoff.test.ts`, 22 tests, 4 new plus a literal CSV byte assertion): `_id` fallback in `viewingRevisions` (failed before: TypeError on getTime); mixed dated/undated/null-createdAt export in order, once each, batch sizes 1/2/3/500 (failed before: TypeError); rows reach the sink before later batches are read (failed before: no streaming API); CSV route byte-identical to `toCsv`, same headers, admin gate, no spool left behind (guard, passes before and after).

Heap (throwaway script, not committed; forced GC every 4000 rows during the export): new code retained 0.2-0.9 MB at 5,000 and 20,000 Appointments (10,000 and 40,000 rows). The old-code run with the same script was stopped before it finished; an earlier unforced-peak run showed old 29-43 MB vs new 16-32 MB, which is noisy.

Verification so far: `npm run typecheck` exit 0; `test/agents/crm-handoff.test.ts` exit 0, 22 passed.

Left: run the full suite one file at a time; finish the old-vs-new retained-heap comparison; review.
