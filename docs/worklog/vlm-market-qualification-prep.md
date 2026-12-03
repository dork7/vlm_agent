# VLM market qualification preparation

## 2026-12-03

- [#12 funnel scorecard](../market/issue-12-funnel-scorecard.md) brings the existing market-prep draft onto this branch. It defines six funnel events, stage and response-latency denominators, cohort attribution and follow-up, channel and hours splits, deduplication, a blank scorecard, and a worked synthetic example. Brokerage access and a completed two-week collection window are needed for a real baseline.
- [#21 leasing qualification](../market/issue-21-leasing-qualification.md) specifies the minimum intake and conditional or optional fields and gives 20 labeled examples. Q20 exercises handoff after three clarifying prompts. Field usefulness and customer friction remain pilot questions.
- [#22 bilingual evaluation](../market/issue-22-bilingual-leasing-evaluation.md) defines 30 cases and 60 English and Arabic or mixed variants in total, with four dimension scores and a zero-false-confirmation gate. Source prices were checked against the pinned sample CSV. An authorized model run with an Arabic-speaking reviewer is needed to measure performance.
- [#24 payment terminology](../market/issue-24-rent-period-and-cheques.md) grounds the terminology in DLD, Dubai legislation, and Property Finder documentation. It includes 12 synthetic cases for base rent, cheques, monthly payment offers, and deferral to an agent or provider.
- This branch contains no property Agent Bots search or pricing seam, so the corpora live in the evaluation docs. Production code and pipeline behavior were untouched.
- Five existing suites passed with 44 tests after an offline install of lockfile dependencies. Type checking passed. Markdown table shape, local links, unique case counts, and pinned quote references passed. Three Property Finder help links returned HTTP 403 via the local shell and their contents were verified via web retrieval. The remaining source URLs returned HTTP 200 locally.
