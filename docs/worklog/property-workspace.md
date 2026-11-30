# Property workspace integration

## 2026-12-01

- Started from local `main` at `27e2001`, reconciled GitHub `main` at `482fbe4`, and integrated the committed Agent Bots implementation from `origin/agent-bots` at `3c1cd7f`. Merged both sets of skill lock entries. Excluded the raw agent run log from the integration tree. The original checkout remained untouched.
- Built the authenticated Properties and Appointments dashboards on `datasetRows` and `appointments`. Added the SIP boundary with a dedicated named worker, a trunk and room gate, and a service API scoped to a configured bot. Kept the existing Telegram workflow and appointment states.
- Fixed Talk ownership, assignment theme assertion, duplicate-list rename focus behavior, dashboard browser request checks, hosted dashboard login, and the undeclared WebSocket dependency. Pinned the voice SDK and its adapters. Removed the redundant Yarn lockfile and tracked local-only files from the integration tree.

## Ticket audit

The repo has 110 local issue files, including the 12 brought in from Agent Bots. GitHub issues #8–#10 were closed before this dispatch and still needed code verification. Issues #11–#42 are the market lane's December 2 backlog. Issue numbers below refer to each local directory unless marked GitHub.

| Ticket directory and IDs | Disposition and evidence |
| --- | --- |
| `e2e-testing` 01 / GitHub #8 | Fixed. The WebSocket authenticates the dashboard User before accepting audio. The mocked browser turn saves a Note under that User and only their Notes page renders it. Historical synthetic-owner records have no reliable attribution. |
| `e2e-testing` 02 / GitHub #9 | Already met by the committed Agent Bots branch. The merged assertion checks the current theme label. |
| `e2e-testing` 03 / GitHub #10 | Patched. Replayed navigation focus no longer closes a pristine inline editor and the duplicated List gets focus on load. |
| `e2e-testing` 04 | Fixed. `fastify-plugin` is a direct dependency. |
| `voice-notes-bot` 01–07 | Already met at the app and core seams. Existing tests cover typed Notes, Tasks, model fallback, Inventory queries, audio transcription contract, webhook identity/deduplication and Clarification. |
| `voice-notes-bot` 08–14, 20 | Already met for current dashboard policy, Notes, Tasks, Users, reminders, Runs, chat Task lists, Markdown copies and Research. Existing core/dashboard suites cover the entry points. |
| `voice-notes-bot` 15 | Already met for browser token dispatch and adapter contracts. Real LiveKit audio and hosted dependencies remain a configured acceptance check. |
| `voice-notes-bot` 16–17 | Implemented one dashboard POST origin check and host-based login with a reverse proxy override. See ADR 0010. |
| `voice-notes-bot` 18–19 | Implemented unique Voice ADR numbering and current login wording. ADR 0007 was already assigned to Task Templates, so Voice is ADR 0009. |
| `realestate-agent-bots` 01–07, 09–12 | Existing Dataset import/mapping/search, bot configuration, engine, console test chat, Telegram cards, logs and Appointment flow were present in the committed module. Exercised by the fake Telegram and Mongo suites. The property workspace expands the existing Listings and Appointment surfaces. |
| `realestate-agent-bots` 08 | Sample data and the offline E2E path are verified. Hosted Telegram and real-model behavior are release gates. |
| `task-assignment` 01–09 | Existing implementation and HTTP suites cover module setup, login/session flows, Tasks, Lists, People, scoped links, views, Board/feed, live events, deletion limits and housekeeping. Review findings are listed separately below. |
| `task-assignment-refresh` 01–08 | Existing implementation and workflow tests cover Note migration, status/collapsed rows, Deadline form, selection, Additional Tasks, live notices, revoked links and Removed rows. |
| `task-board-single-page` 01–09 | Existing core behavior covered by workflow tests. Duplicate List focus is the regression tracked by e2e-testing 03. |
| `task-assignment-review` 02–03, 05, 08, 18 | Changed the stream to avoid cookie rotation, scoped policy to the matched route, required production mail settings, set privacy/security headers, and enforced a loopback-only preview Host. |
| `task-assignment-review` 01, 04, 06–07, 09–17, 19–23 | Mixed coverage. Existing behavior covers deadline clearing and several List rollback and validation paths. Session lifetime, concurrency, event fidelity, quotas, refresh details and the remaining test and hygiene work need their own Task Assignment pass. This PR adds disconnect cleanup, owner-scoped replay limits, form parser hardening, a single lockfile and a production dependency audit. |
| `task-assignment-review` 24–36 | Deferred Task Assignment refactor backlog. The existing module boundary is covered by the architecture test. Workflow extraction, explicit CSRF markup, strict CSP and migration restructuring remain open. |
| `task-assignment-review` 37–48 | Separate Task Assignment UX backlog. Existing tests verify single Note editing, collapsed status, Removed rows, revised links and the single-page layout. Remaining cases include focus and scroll handling, full form validation/focus, live edit protection, confirmation coverage and contrast audits. |
| GitHub #11–#42 | December 2 market backlog. This PR independently verifies one shared Appointment schema, explicit operator auth, exclusion of archived Listings, same-room SIP request deduplication and successful Telegram pin delivery before marking the Appointment location-shared. The complete pilot acceptance criteria and provider work remain open. |

## Release gates

Use the configured hosted LiveKit SIP trunk and deployment described in the README for actual dispatch, STT, model tool selection, TTS and audio. Use a configured Telegram bot for real notification and location delivery. The local verification uses a temporary MongoDB, synthetic data, mocked LiveKit and Telegram transports, and no live calls.

## Verification

- `npm ci`, `npm run typecheck`, and `npm test -- --maxWorkers=4` passed. The suite ran 418 tests across 44 files. The real-audio slow suite was excluded. This TypeScript app runs through `tsx` and has no build script.
- `npm audit --omit=dev` reported zero vulnerabilities after pinning the two audited transitive versions. The hosted dependency and native-runtime smoke test remains open.
- Orca browser rendered the populated Properties dashboard and a 390 px appointment calendar against isolated MongoDB. The mobile calendar fit the viewport and showed all three synthetic requests with channel, status and the Dubai-local time. The duplicate-list editor retained focus through page load. Typing a name and pressing Enter saved it on the first attempt.
- [PR #43](https://github.com/dork7/vlm_agent/pull/43) was mergeable when checked. GitHub reported no configured checks, reviews, or review requests. The independent E2E cycle and hosted acceptance checks remain open.
