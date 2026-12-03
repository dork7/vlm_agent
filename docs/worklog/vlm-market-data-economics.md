# VLM market data and economics worklog

## 2026-12-03

- [#20](https://github.com/dork7/vlm_agent/issues/20). Read the issue, prototype `3c1cd7f`, candidate `c380023` and their architecture and worklog evidence. Recorded data flows, code-level access and retention, and the decisions that need owners. Live data requires approved policy, verified regions and vendor handling, and the rollout decision in #15.
- [#23](https://github.com/dork7/vlm_agent/issues/23). Reused ticket 08's seed data and recording transport as the basis for 30 cases per model, with a blank usage and cost sheet. Actual model quality, latency and cost await authorized credentials, spend cap, approved model routes and the #19/#22 inputs.
- [#25](https://github.com/dork7/vlm_agent/issues/25). Added a synthetic 100-row CSV, mapping and rejection expectations, and a timing protocol with a 30-minute target. Verified local candidate import and lookup on a disposable replica set. The operator-timed run still requires a brokerage-owned export and image bundle, authorization, and #17/#18 confirmation on the pilot revision.
- [#38](https://github.com/dork7/vlm_agent/issues/38). Added an executable AED sensitivity model and editable assumptions. Verified the base calculations, all nine scenario and offer combinations, parameter overrides, multiple offices, zero volume and independently applied commission sensitivity. Provider rates were hypothetical. Actual results await measured usage, delivery and support costs, broker workflow evidence and commercial quotes.
- Ran the candidate Agent Bots dataset, engine and scripted E2E suites in a temporary checkout using existing dependencies and local MongoDB. All 15 tests passed. No external model or messaging API was used.
