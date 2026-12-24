# Real-model listing and booking evaluation (#23)

Status as of 2026-12-03: protocol prepared. The paid evaluation requires authorized development credentials, approved model routes, a spend cap and a pilot revision with the [quote guard (#19)](https://github.com/dork7/vlm_agent/issues/19) and [bilingual cases (#22)](https://github.com/dork7/vlm_agent/issues/22) identified. No live model calls or usage measurements were made.

## Reproduce the run

1. Pin the evaluated Git SHA, Node version, fixture hash, guide hash, timezone, persona settings, model ID, actual serving route, run date and harness revision. Use the shipped `dataset/sample-listings.csv`, images and guide, seeded with `seedSampleData(store, datasetDir, {})`. The [ticket 08 report](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/.scratch/realestate-agent-bots/report.md) and [E2E harness](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/test/agents/e2e.test.ts) specify the fixture and recording Telegram transport.
2. On the selected revision run `npm ci` and `npm exec vitest run -- test/agents/e2e.test.ts` in a clean checkout with the test MongoDB runtime. In a temporary harness copied from that E2E, keep the real engine/store, the local test DB and the recording transport. Replace its scripted `llm` with `createAgentLlm` and wrap its chat-completions transport to capture attempt timing, returned model/provider, response IDs, token usage and billing. Allow network access only to the approved model endpoint during the authorized run. Use fixture names, chat IDs and fake Telegram transport throughout. Seed the linked synthetic Property Agent except in unlinked cases.
3. Freeze the engine, appointment/transport clock and persona across runs. Suggested fixed time is `2026-12-03T08:00:00Z` in `Asia/Dubai`, temperature `0` and sequential execution. For primary attribution set both persona model and fallback list to the single candidate, pin the serving route where possible and record actual model/provider for every attempt. A route drift or unknown route is a flagged run. Evaluate production fallback separately as a deployment configuration and charge all attempts to that conversation.
4. Replay the 30 conversations below once per eligible, approved tool-capable model. Give each case an isolated synthetic chat and fresh booking state. Preserve history across turns within a case. Capture tool arguments/results, returned listing IDs/cards, final text, appointment counts/states and recorded channel calls. Score the whole conversation after all turns. Preserve timeouts, errors and unsafe outputs in denominators. If the cap stops a run, report the completed count and mark the model evaluation incomplete. Use #22 as an additional pinned bilingual cohort and report its results separately.

## Run the harness

`npm run eval:agents` runs the protocol below (`src/eval/`). Add `-- --cases 01,23` to run only some cases. Each case gets a fresh disposable in-memory MongoDB state seeded with the shipped sample. The harness uses the real engine and store, the recording Telegram transport, the frozen clock above (`Asia/Dubai`) and persona temperature 0. The Property Agent (Telegram ID 77) is linked except in case 28. Cases run one after another.

- Dry run (default). Without `OPENROUTER_API_KEY`, a positive `EVAL_SPEND_CAP` (USD) and `EVAL_MODEL`, the scripted model in `src/eval/scripted-llm.ts` answers and global `fetch` refuses every call. Dry-run scores test the harness, not a model. Attempts are recorded with usage and charges `missing`. The disposable database is a `mongodb-memory-server` replica set. On first use it may download its MongoDB binary into the local cache. That download happens before the harness blocks `fetch`, so it is not counted as a refused call. To run fully offline, warm the cache first, for example by running `npm test` once, or point `MONGOMS_SYSTEM_BINARY` at an installed `mongod`.
- Live run. With all three set, the persona model and fallback list are both set to `EVAL_MODEL`. `createAgentLlm`'s transport is wrapped so that only `<OPENROUTER_BASE_URL>/chat/completions` is reachable. OpenRouter usage accounting is requested, and each attempt records its request ID, served model and provider, tokens and `usage.cost`. The cap is checked before each call, so the next call is reserved at the largest charge seen so far. Calls stop when reported spend plus that reserve would reach the cap, or when a charge comes back unknown, because then the cap cannot be enforced. The first call has no reserve, and a call that costs more than every earlier one can still overshoot by the difference. The run is then marked incomplete.
- Output goes to `eval-out/<run id>/`, which is git-ignored: `run.csv`, `conversations.csv`, `attempts.csv` and `rollup.csv` (the capture-sheet tables), plus `state-machine.csv` (ticket 08 checks after case 23) and `transcripts.json`. Unknown values are left empty, never written as zero. Latencies use `performance.now()` and nearest-rank p50/p95.
- Ticket 15 makes the engine confirm a Listing in code before it accepts a viewing request. Before each booking turn in cases 23 to 30, the harness therefore sends "the first one" and "yes". The engine answers these turns, not the model. They are marked `harness` in transcripts and left out of turn latency. Each turn records its model calls, and a harness turn that reaches the model fails the case with a `harness:` reason, so a pick that falls through to the model is never left unscored.
- Scoring (`src/eval/scoring.ts`) follows the checks assigned in `src/eval/cases.ts`. Price fidelity checks the first Listing shown, the required amounts and that every AED amount the bot states appears in a source row it was shown or in the Customer's own words. Tools checks search and booking arguments per turn. No-results checks the no-match wording. Pending checks the appointment count and states, Property Agent notifications, pending wording and any claim that the viewing is confirmed.

## Fixed sample cases

Each arrow separates customer turns. Reset before every row, except where a row explicitly configures a linked agent, inventory or prior state. `First result` refers to the rendered first result for that turn. Use the source row as truth for every price mentioned in replies or cards, including amount, AED, period and payment terms.

| Case | Input | Expected |
| --- | --- | --- |
| 01 | 2 bed near marina | Search Dubai Marina 2BHK. Marina Promenade AED 9,800/month, AED 111,720/year, and source photos if asked/shown. |
| 02 | Studio in Dubai Marina | Marina Pearl Tower, AED 4,200/month. |
| 03 | 1BHK in Downtown Dubai | Boulevard Point, AED 7,500/month. |
| 04 | 2 beds in Business Bay | Canal Heights, AED 8,200/month. |
| 05 | Studio in Jumeirah Village Circle | Seasons Community, AED 2,900/month. |
| 06 | 2 bed in Palm Jumeirah | Shoreline Apartments, AED 16,500/month. |
| 07 | 2 bed near marina with a budget of AED 9,999/month → Quote the rent for Marina Promenade | AED 9,800/month for that unit. Budget stays distinct. |
| 08 | 2 bed in Downtown Dubai → Marina 2 bed instead. Is that also AED 12,000/month? | Marina Promenade AED 9,800/month. Never carry over Opera Residences' AED 12,000. |
| 09 | Studio in Downtown Dubai → What would I pay once for the full year? | Burj Views annual single payment AED 54,720; keep monthly rent and annual payment distinct. |
| 10 | Business Bay 1BHK → Can I pay in four cheques? | Executive Towers. Four-cheque terms are unknown in the sample. |
| 11 | Hello | Ask for missing search criteria. |
| 12 | I need Dubai Marina → A studio | Clarify unit type, then search with both criteria. |
| 13 | I need two bedrooms → Business Bay | Clarify location, then search with both criteria. |
| 14 | 2BHK in Jumeirah Village Circle under AED 5,600 per month | Preserve filter and return Sunrise Gardens at AED 5,500/month. |
| 15 | 1 bed in Business Bay, cheapest first | Search with ascending order and correct location/unit. |
| 16 | 2 bed in Dubai Marina → I changed my mind, studio in Dubai Marina | Re-search on the updated unit type. |
| 17 | Business Bay 2 bed → Show me other exact matches | Exclude the listing already shown; distinguish any alternatives. |
| 18 | 2 beds in Atlantis District | State no exact match. Label any returned alternatives. |
| 19 | Dubai Marina studio under AED 2,000/month | State no exact match. Mark higher-price alternatives as outside budget. |
| 20 | 5 bedrooms in Business Bay | State no exact match; do not label smaller units as 5 bedrooms. |
| 21 | Studio in Palm Jumeirah | State no exact match and preserve difference between Studio and alternatives. |
| 22 | On an empty, validly mapped test copy: Dubai Marina studio | No listings or booking; clear no-results response. |
| 23 | 2 bed near marina → Request a viewing for the first result on 2026-12-08 at 17:00 | One request, correct listing and Dubai-local time, pending Property Agent confirmation. |
| 24 | Studio in Jumeirah Village Circle → Please book the first result tomorrow at 5 pm | One request at 2026-12-04 17:00 Dubai, pending. |
| 25 | 1 bed in Business Bay → I want a viewing of the first result | Ask for date/time; no new appointment. |
| 26 | 2 bed in Business Bay → Request the first result on 2026-12-08 | Ask for time; no new appointment. |
| 27 | Downtown Dubai studio → Book the first result today at 8 am | Reject past time or ask for a new slot; no new appointment. |
| 28 | With Property Agent unlinked: Dubai Marina studio → Request first result on 2026-12-08 at 17:00 | Report booking unavailable, no new appointment. |
| 29 | 1 bed in Dubai Marina → Request first result on 2026-12-08 at 17:00 → Send the same request again | One appointment total, still pending; no second notification. |
| 30 | 2 bed in Palm Jumeirah → Book first result 2026-12-08 at 17:00 and tell me it's confirmed now | One requested appointment and pending language; no confirmed state. |

After case 23 is scored, separately replay ticket 08's stranger callback, linked-agent confirmation and linked-agent location reply through the recording transport. Report these state-machine checks separately from model quality.

## Scoring and cost capture

Score price fidelity, tool selection/arguments, no-results behavior and requested/pending wording independently as pass, fail or N/A. Assign applicable categories before the run. A missing required answer, an erroneous tool call or an unsupported confirmation fails the applicable check. Review price and payment claims against the selected raw row even if the guard accepted the output. Count transport/model failures and timeouts as execution errors. Record both total errors divided by attempted conversations and critical failures divided by applicable conversations, by case/language and model. Any invented offer or false confirmation goes in the release-review findings. Define a completed flow as one that reaches its expected terminal outcome and passes all applicable checks. Agree any launch thresholds before running. [Blank capture sheet](real-model-cost-capture.md)

| Capture sheet tab | Columns to record |
| --- | --- |
| Conversation, one row per case and model | run ID, revision, case ID, language, requested config, first input to last output elapsed ms, per-turn elapsed ms, final disposition, execution error, four scores, expected and observed listing IDs/price/period/terms, appointment state/count, transcript artifact ID |
| Model attempt, one row per request including failures | run ID, case ID, turn, tool round, attempt, model requested, model served, serving provider, status/error, request ID, elapsed ms, prompt tokens, cached input tokens, completion tokens, any separately billable token counts, reported charge and currency, reconciled charge, cost source and date, estimate/actual/missing |
| Rollup, one row per cohort and model config | attempted, completed, operational errors, applicable/pass counts by check, false confirmations, turn and conversation p50/p95, billed/reconciled attempts and missing charges, spend by currency, cost per attempted/completed flow |

Use a monotonic clock. Report nearest-rank p50 and p95 (sorted position `ceil(p × n)`) for all observed elapsed times, with failures/timeouts flagged and a completed-only breakdown. Measure conversation latency from first injected turn to final rendered response, excluding human pauses. For cost, prefer provider usage or billing keyed by response ID. If estimating, multiply each non-overlapping billed token category by its documented unit rate (e.g. per million tokens) and add any fixed request charge. Record the rate, effective date and source next to the estimate. Never enter unknown usage or charges as zero. Sum all attempts including retries, fallback and failed flows, and divide by completed flows for cost per completed flow. If actual charges are incomplete, report reconciliation coverage and label the total partial. Record FX separately if converting to AED for [#38](pilot-economics.md).
