# Worklog · Synthetic market workflows

## 2026-12-03 · Orca task `task_9e1699523703`

Prepared local synthetic exercises on `dork7/vlm-workflows`. Reviewed the eight public issue bodies, the checkout's channel ADR and reminder code, the versioned Agent Bots spec and ticket 08 report, and the related local candidate `c3800234ef3985b9b06f79efcc84fbf115bd4527`. Public evidence was viewed read-only. Fixture deadlines, roster coverage, scoring weights and pilot thresholds are proposals for review.

| Issue | Evidence on file | Pending human, customer or system access |
| --- | --- | --- |
| [#29](https://github.com/dork7/vlm_agent/issues/29) | Close, PropSpace and RabetCRM desk research, six field mappings, matching synthetic CSV and JSON fixtures, and a provisional CSV v1 choice. HubSpot is an untested candidate outside the required representative set. [CRM handoff](../market/crm-handoff.md) | Comparison in an allowed CRM sandbox, brokerage CRM owner, permissions, mapping and vendor import/replay behavior. |
| [#34](https://github.com/dork7/vlm_agent/issues/34) | Scripted outcomes for three fictional rosters across office queue, direct owner and timed escalation policies. [Listing routing](../market/listing-routing.md) | Fixture replay, buyer validation, approved routing rules and a named fallback with confirmation authority. |
| [#35](https://github.com/dork7/vlm_agent/issues/35) | Five takeover cases, proposed deadlines, pause/resume assertions and source review. [Inbound takeover](../market/inbound-takeover.md) | A safe conversation-level claim/pause/resume seam, authorized human operators, staffed escalation and approved channel controls. The existing bot Stop and viewing decision paths cannot validate takeover. |
| [#37](https://github.com/dork7/vlm_agent/issues/37) | Paper comparison of manual handoff, ICS and Google Calendar as an unauthorized candidate, plus Dubai time and WhatsApp rules and five synthetic failure fixtures. [Calendar exercise](../market/viewing-calendar.md) | Buyer's demonstrated failure, named system of record and booking owner, one authorized provider comparison, and approved template/channel access. |
| [#39](https://github.com/dork7/vlm_agent/issues/39) | Two paired demo scripts, scoring definitions and incumbent overlap/rejection prompts. [Add-on demo](../market/add-on-demo.md) | Desk operator and buyer sessions, actual workflow baseline, incumbent capabilities and observed preferences. |
| [#40](https://github.com/dork7/vlm_agent/issues/40) | Five scored public evidence rows and a proposed two-desk sample plus a single-desk alternative. Strada's workflow-fit score is 1. The alternative's eligible agent count is unverified. [Candidate rubric](../market/pilot-candidate-rubric.md) | For recruitment only, verify licensing, roster minimum, buyer, inventory authority, baseline access and consent. |
| [#41](https://github.com/dork7/vlm_agent/issues/41) | Draft metrics, sample floors and baseline/trial controls. Pause and rollback roles are listed with blank owner names. The decision template is unsigned. [Pilot decision](../market/pilot-decision.md) | Named owners, approved setup, baseline and trial results, and signed decision. |
| [#42](https://github.com/dork7/vlm_agent/issues/42) | Twelve synthetic scenarios, answer key, measurement protocol and response-log schema. The referenced UI build is on a side branch. [Broker recovery](../market/broker-recovery.md) | Pin an approved build before a human trial, then obtain participant access, run and measure trials, and hand findings to the active UI owner. |

Only #40 is ready to close after merge. #29, #34, #35, #37, #39, #41 and #42 remain open. #11, #13 and #14 remain open as well. #15 has separate mixed-fixture evidence and open rollout decisions. [Worklog for #11–#15](vlm-market-issues-11-15.md)

### Local verification

- Ran existing Agent Bots, property workspace and task reminder tests against an isolated archive of the referenced candidate using fake transports and local MongoDB. The first parallel run encountered a MongoDB binary download lock race. The cached serial run with `--no-file-parallelism` passed all 56 tests across 10 files. Coverage includes represented appointment states, guarded decisions and task reminder delivery. No takeover behavior, real calendar/CRM integration, or human recovery benchmark was observed.
- All 24 existing task reminder tests across three files also passed in an isolated archive of this task branch.
- Markdown lint, all 10 relative links, and CRM request/response fixture consistency passed. Of 32 distinct public source URLs in the market docs, 28 returned 2xx on direct checks. The three Betterhomes pages returned 429 and the Edwards & Towers contact page timed out in that check. All four had readable content via browser search. The eight GitHub issue bodies were fetched using the unauthenticated public API.
- The original exercise changed only market docs and this worklog. No issue status updates, outreach, credentials, spend, push or merge were involved.

### Evidence corrections · Orca task `task_a6b5ff9d46ab`

- Updated the evidence and open conditions above following Claude's review of `ebb0402`. Brought the #11, #13 and #14 preparations into this worktree. The #15 compatibility evidence remains in its separate artifact.
- Markdown lint passed across all 13 market documents and market worklogs with the line length rule disabled to match the existing long-line style. All 17 relative link references resolved. Of 42 distinct external URLs, 38 returned 2xx directly. Four Betterhomes pages returned 429 directly, and all four were readable through web lookup. `git diff --check` passed.
