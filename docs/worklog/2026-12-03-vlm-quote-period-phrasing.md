# VLM quote period phrasing and Appointment replay

## 2026-12-03

- Added price labels such as `monthly rent` and `yearly option` and suffixes such as `every month`, `paid monthly`, `per-month`, `p.a.` and `for the year` to the amount-level check. All nine reported phrases passed through before the fix. The regression checks that they now reject swapped amounts and accept AED 9,800 monthly and AED 111,720 yearly. It also covers lease duration and viewing schedules.
- Appointment replay is scoped to the Agent Bot, channel, Customer chat, inbound message ID, Listing and scheduled instant. Repeating the same request returns the existing Appointment without another Property Agent notification. If the model supplies a different time for the same inbound message and Listing, it can create a second Appointment and send a second notification while the original stays in place. This lets one message request multiple viewing times and means model output that changes on retry can also schedule an additional viewing. The engine regression checks both times and their notification counts.
- The focused Agent Bot run passed 111 tests. `caffeinate -is npm test -- --maxWorkers=2` passed 522 tests across 44 files. `npm run typecheck` and `git diff --check` passed.
- The production Appointment duplicate scan remains open. Verify the deployment role can drop `appointment_inbound_request_unique` if present. See the [duplicate scan](2026-12-03-vlm-issues-19-and-31.md#production-duplicate-scan-is-a-deploy-gate) and [index upgrade notes](2026-12-03-vlm-quote-review-followup.md).
