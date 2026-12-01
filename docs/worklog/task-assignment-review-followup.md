# Task Assignment review follow-up

This branch starts at frozen PR #43, SHA 8edd57cfe6b333975c2f0f495e5f43e0bfc3e37e. The ledger tracks the local [Task Assignment review tickets](../../.scratch/task-assignment-review/README.md). The December 2 VLM market backlog and the Properties and Appointments follow-ups have separate worklogs.

| Ticket | Disposition |
| --- | --- |
| 01 | Fixed for overlapping requests within one server. Adds reconcile membership and capacity, preallocate copy IDs and compensate only the failing attempt. Re-adding creates a new copy and keeps the previous Removed row, as specified by the newer workflow. |
| 02 | Fixed. SSE cannot rotate refresh cookies. Parallel HTTP requests receive the same successor and stale reuse closes the affected session family. |
| 03 | Already met at the base. Encoded aliases are rejected before the route-scoped CSRF and throttle rules. Existing HTTP tests retained. |
| 04 | Fixed for overlapping requests. A scoped conditional write elects one Remove or Delete and reconciles List count and events. |
| 05 | Already met at the base. Remote configuration requires real email delivery and loopback can use the development mailer. |
| 06 | Implemented bounded rate state, IP and email budgets and trusted-hop or subnet configuration. Proxy spoofing integration verification remains. |
| 07 | Implemented asynchronous Argon2, uniform invalid-account work and password length limits. |
| 08 | Already met at the base for referrer policy, frame protection and configured HSTS. Script policy covered by 33. |
| 09 | Implemented stream limits, cleanup, heartbeat validity and immediate logout and revoke signals. Setup failure and disconnect-during-replay instrumentation remain. |
| 10 | Fixed. Explicit Clear Deadline and submitted empty fields clear it. Edits omitting deadline fields preserve it. Invalid dates identify the field. |
| 11 | Fixed. Status writes check previous status and Blocked Note. Feed records the actual transition. |
| 12 | Fixed. A long legacy Note does not prevent Done or Reopen. Changed Notes use the length limit. |
| 13 | Fixed the cleanup race. Assignment uses a scoped Person upsert and no longer deletes a Person during failed link compensation. |
| 14 | Implemented current-password or recent verified-link checks and a change email. An HTTP test verifies rejection after the proof expires. |
| 15 | Implemented email validation, newest outstanding token behavior and a uniform provider-failure response. |
| 16 | Implemented a 90-day absolute cap, scoped access cookies and signed double-submit CSRF. Owner visits still do not count as Assignee views. HTTP tests verify the age cap after continued refresh and rejection of an unsigned token. |
| 17 | Partial. Housekeeping expires events and view rows, and views coalesce by Assignment, day and visitor category. Quota values, pagination and owner-local sequence IDs remain. |
| 18 | Already met at the base. Config disallows production no-login, checks Host and warns at local startup. |
| 19 | Implemented local back-link fallback and explicit Feed read action. Only same-origin Fetch Metadata permits automatic marking on GET. A cross-origin regression exercises that path. Form parsing retains its null-prototype parser. Additional hostile-input cases remain. |
| 20 | Implemented scoped replay bounds and link-specific revocation. A replacement-link replay regression exercises the prior-link case. |
| 21 | Implemented validation before attaching Tasks, List event ordering, deadline summaries and repeated tag query handling. |
| 22 | Partial. Added concurrency, status, SSE, link lifecycle and field feedback regressions. Added clock-crossing Overdue and migration cases for nonblocked rows, long combined Notes and null values. Rendered view toggle and remaining row assertions are open. |
| 23 | Partial. Kept the existing lockfile and documented trusted proxy, rate budgets and housekeeping. A CI audit check and ADR and glossary cleanup remain. |
| 24 | Partial. Removed the unused Board template and closed the event-kind type. Shared constants for all limits, cookies and descriptions remain. |
| 25 | Partial. Create and edit share field validation and List changes share mutation helpers. Some handler guards, revoke paths and error rendering remain separate. |
| 26 | Partial. Extracted status, completion, removal, add and link issuance. Deadline and tag parsing, analytics extraction and pure unit tests remain. |
| 27 | Open. The extracted queries retain explicit Owner predicates. A reusable scoped repository remains. |
| 28 | Open. Workflow still registers the routes in one module. |
| 29 | Partial. Compensation logs restoration errors and validation responses identify fields. A uniform domain error type and discriminated catches remain. |
| 30 | Partial. Quick-add recovery uses the actual form and edit errors reuse the normal Details form. Consolidating markup into EJS remains. |
| 31 | Implemented first-party theme, page, Board and live JavaScript files. |
| 32 | Implemented explicit CSRF fields in EJS and owned HTML forms, replacing regex insertion. |
| 33 | Implemented CSP with self-hosted scripts, no inline handlers, frame and base restrictions, and same-origin forms. Existing inline theme CSS still uses the style exception. |
| 34 | Implemented a versioned Note migration and separate index initialization. |
| 35 | Open. The workflow tests still share one file and the HTTP fixture. |
| 36 | Partial. Changed event wording and consolidated write helpers. Route builders and generics, Board lookup refactoring and broader glossary changes remain. |
| 37 | Implemented row anchors, focusable status feedback and Reopen. Direct status posts retain their redirect contract. |
| 38 | Implemented named actions, stable disclosure and named Assignee rows. Chrome keyboard checks completed. Screen-reader verification remains. |
| 39 | Implemented focusable selection actions, live count, empty guidance and optional Person help. The current single-page workflow uses inline controls and Clear in place of the older dialogs. |
| 40 | Implemented one Note control and visible status while an Assignee row is collapsed. |
| 41 | Implemented a single validation alert, specific limits, preserved input and Error page titles for the current inline quick-add, edit and List forms. |
| 42 | Implemented dirty/open-state protection, storage fallback and backdrop checks. Chrome verified blocked storage, a live event during a dialog, padding click and Escape focus restoration. |
| 43 | Improved status and deadline colors. Chrome computed field border contrast at 5.11:1 dark and 3.73:1 light, and brand text at 7.06:1 in both. |
| 44 | Implemented distinct unknown, replaced and revoked messages, UTC no-script deadlines and an explanation in Removed rows. |
| 45 | Labeled progress and retained the existing narrow layout that puts Templates first. Legacy Lists URLs redirect to the combined Tasks view. |
| 46 | Adjusted theme placement. Full Settings page cleanup remains. |
| 47 | Implemented confirmations and no-script pages for List, Task and Person deletion, revoke and reassign. Reassign rejects a stale confirmation. |
| 48 | Improved Feed wording and normalized Board queries. Full glossary review remains. |

## Verification and release boundaries

Tests use synthetic local Mongo fixtures. The browser used the real Assignment module on an isolated loopback listener. One Assignment process coordinates related writes. Cross-process locking, recovery between dependent writes, and multi-instance SSE invalidation require a deployment design. The hosted proxy chain and provider delivery need a configured smoke test. The local voice runtime stayed off.
