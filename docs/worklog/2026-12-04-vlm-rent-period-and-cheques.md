# VLM rent period and cheque terminology

## 2026-12-04

- Expanded the [issue #24 corpus](../market/issue-24-rent-period-and-cheques.md) to 19 synthetic cases. Added fee-inclusive affordability, provider estimates, installments with an unknown payment method, unequal cheques, a strict budget boundary, missing currency, and quote isolation between listings.
- Checked the pinned sample, Ejari contract and guide, and Property Finder's linked help. Property Finder was readable through web retrieval. Direct shell requests returned HTTP 403. Local Arabic phrasing and shorthand still need a Dubai leasing reviewer before customer use.
- Used the selected-listing quote rules from [#19](https://github.com/dork7/vlm_agent/issues/19) and the prompt limit and handoff rules from [#21](https://github.com/dork7/vlm_agent/issues/21). Both issues remain open on GitHub. This work covers the offline experiment for [#24](https://github.com/dork7/vlm_agent/issues/24).
- Verified 19 unique case IDs, Markdown table structure, local links, example arithmetic, and the pinned Marina Gate quote. `git diff --check` passed.
