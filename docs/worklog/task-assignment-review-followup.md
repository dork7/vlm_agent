# Task Assignment review follow-up

This branch starts at frozen PR #43, SHA 8edd57cfe6b333975c2f0f495e5f43e0bfc3e37e. The ledger tracks the local [Task Assignment review tickets](../../.scratch/task-assignment-review/README.md). The December 2 VLM market backlog and the Properties and Appointments follow-ups have separate worklogs.

| Ticket | Disposition |
| --- | --- |
| 01 | Fixed for overlapping requests within one server. Adds reconcile membership and capacity, preallocate copy IDs and compensate only the failing attempt. Lost acknowledgement and repeat-add recovery restore stored count and completion. Re-adding creates a new copy and keeps the previous Removed row, as specified by the newer workflow. |
| 02 | Fixed. SSE cannot rotate refresh cookies. Parallel HTTP requests receive the same successor and stale reuse closes the affected session family. |
| 03 | Already met at the base. Encoded aliases are rejected before the route-scoped CSRF and throttle rules. Existing HTTP tests retained. |
| 04 | Fixed for overlapping requests. A scoped conditional write elects one Remove or Delete. Retrying from a stored tombstone repairs an interrupted List update without duplicating Removed entries or events. |
| 05 | Already met at the base. Remote configuration requires real email delivery and loopback can use the development mailer. |
| 06 | Implemented bounded rate state, IP and email budgets and trusted-hop or subnet configuration. A synthetic one-hop Fastify test verifies bucket separation and discards untrusted earlier addresses. The hosted topology remains unverified. |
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
| 17 | Partial. Housekeeping expires events and view rows, and views coalesce by Assignment, day and visitor category. Tasks, Lists, Board sections and People paginate. New SSE IDs are opaque and scoped on replay. Owner quota accounting and signup policy await maintainer decisions. |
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
| 37 | Fixed GitHub #55. Guest confirmation stays in the updated row and receives focus after browser fragment navigation. The focusable Task anchor works without script. Direct status posts retain their redirect contract. |
| 38 | Implemented named actions, stable disclosure and named Assignee rows. Chrome keyboard checks completed. Screen-reader verification remains. |
| 39 | Implemented focusable selection actions, live count, empty guidance and optional Person help. The current single-page workflow uses inline controls and Clear in place of the older dialogs. Selection persists across pages when session storage is available. |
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


## Follow-up on the frozen combined candidate

The follow-up starts from PR #54 at `c3800234ef3985b9b06f79efcc84fbf115bd4527`. [GitHub #55](https://github.com/dork7/vlm_agent/issues/55) reproduced in the independent run. Guest confirmation now sits inside the affected Task. The browser takes the existing Task anchor first, then the status notice takes focus after page navigation settles. The no-script Task anchor remains focusable.

- Chrome verified Blocked and Done with keyboard Enter and with a mouse, plus native row focus with JavaScript disabled. An additional browser flow selected Templates across pages, added them to a List on another page, and verified both copies after navigation.
- HTTP and synthetic Mongo tests cover multiple pages, Owner scope, filtered Board navigation, deep links, trusted proxy separation, opaque SSE cursor replay and legacy compatibility. Fault tests verify authoritative counts and completion after a lost add acknowledgement and after retrying an interrupted removal.
- The browser page size is 20. It controls UI and query size. Owner quotas and the production signup policy remain decisions for the maintainer.
- Follow-up regression should replay Assignment status navigation, pagination, selection, SSE reconnect and List recovery on the published pin. The earlier VLM release checks retain their original evidence. Use the same synthetic replica-set harness for a combined smoke. Hosted provider and actual proxy topology checks remain separate.

### Remaining checks by ticket

| Ticket | Reason and verification to close |
| --- | --- |
| 01, 04, 09 | Current mutation coordination and live delivery remain process-local. Confirm the supported Assignment topology before changing coordination. If multiple workers are supported, prove simultaneous Add, Remove and Delete and revocation across processes, including interruption during replay. |
| 06 | The configured one-hop example passes in the real Fastify boundary. Verify the deployed ingress strips or appends forwarded addresses as expected, and verify two clients use distinct throttle buckets there. |
| 09 | Replay exceptions and teardown during a pending database query still need fault-injection assertions for listeners and heartbeats. |
| 17 | The maintainer must choose Task, List and Person caps, what counts toward them, and the production signup default. After agreement, verify boundary counts, concurrent writes, and disabled or configured environments. The Mongo event sequence remains internal for ordering and old browser cursors; new SSE IDs reveal no sequence. |
| 19 | Extend the HTTP seam with malformed Referer and repeated form-key cases. Cross-origin Feed marking is already covered. |
| 22 | Add coverage for the rendered view toggle and remaining row-scoped markers. |
| 23 | Existing tests and local dependency audit do not replace CI. Confirm workflow ownership, enable the production-dependency audit in CI, and reconcile ADR and glossary references with their tests. |
| 24, 25, 26 | Shared transitions and limits, reusable route plumbing, and pure parsing and analytics extraction remain. Each extraction should preserve current HTTP behavior and pass the architecture boundary test. |
| 27, 28, 29, 30 | Repository scoping, route modules, typed error mapping, and EJS rendering are still separate structural changes. Verify foreign IDs at each extracted seam, encoded-path and CSRF hooks after splitting routes, rejected database writes, and real rendered form coverage before closing. |
| 35, 36 | Split workflow tests and remaining small refactors only after the route and rendering seams stabilize. Compare full-suite coverage and run the glossary and architecture checks. |
| 38, 43 | Keyboard behavior and sampled Chrome contrast are verified. A screen-reader walkthrough and remaining state-by-state contrast checks still need evidence. |
| 39, 41 | The current interface uses inline controls and Clear. Any decision to bring back dedicated dialogs should be checked against the current workflow and retested with keyboard, validation and no-script fallbacks. |
| 46, 48 | Finish the Settings layout and glossary sweep. Check Settings at 320 CSS px in both themes and verify labels against the glossary. |
