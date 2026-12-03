# 17: Add per-Owner quotas, pagination and event retention

**What to build:** Require administrator approval for new Owners in production and hosted environments. Paginate Tasks, Lists, Board and People, purge old `ta_events`, coalesce views per Assignment and day, and use opaque SSE cursors. Defer per-Owner caps on Tasks, Lists and People while the pilot operator collects the usage data described in the [pilot runbook](../../../README.md#task-assignment-pilot).

**Blocked by:** None

**Status:** ready-for-human

**Severity:** Low

**Source:** [security-review](../../task-assignment-refresh/reviews/security-review.md) F13 Unbounded growth and DoS surface; [security-review](../../task-assignment-refresh/reviews/security-review.md) F10 residual: unlimited `ta_views` rows per Assignment; [code-smells](../../task-assignment-refresh/reviews/code-smells.md) Finding 16 note: `ListDoc.removedTasks` is unbounded (design debt)

**Acceptance criteria:**

- [x] Hosted and production signup uses the allowlist and loopback development supports open signup.
- [x] A pilot Owner can create Tasks, Lists and People beyond one page of results.
- [x] Tasks, Lists, Board and People pages page their results.
- [x] Events older than the retention window are purged by housekeeping.
- [x] Repeated `/l/:code/view` calls coalesce per Assignment, day and visitor category.
- [x] New SSE cursors are opaque and scoped on replay.
- [x] HTTP and Mongo-backed tests cover the pilot policy and existing workflow.
- [ ] An operator configures the hosted allowlist and email delivery, runs the hosted smoke checks and starts tracking usage.
