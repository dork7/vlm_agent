# VLM release regression follow-up

The independent browser pass on frozen PR #43 reproduced a stale workspace search index after a Dataset remap, imported Listing ID churn, and three navigation or copy defects. This candidate includes the separate usability changes in PR #48.

| Finding | Change and evidence |
| --- | --- |
| [#44](https://github.com/dork7/vlm_agent/issues/44) | A successful mapping refresh derives location, unit type, rent and images for both imported and workspace-managed Listings from the selected columns. An HTTP regression creates and edits Listings, archives one, remaps location, and verifies the actual customer search route uses the new value and the original IDs. |
| [#30](https://github.com/dork7/vlm_agent/issues/30) | An optional brokerage reference preserves the ObjectId across reorder, repricing, withdrawal and reinstatement. Unchanged unreferenced rows use their existing source fingerprint. Invalid or duplicate references are rejected before writes. Historical Appointment snapshots still show their original description and identify an archived or unavailable Listing. |
| [#45](https://github.com/dork7/vlm_agent/issues/45) | The bot table explains that Telegram needs a linked Property Agent. Confirmed phone entries are identified as Phone and link to the shared Appointments screen. |
| [#46](https://github.com/dork7/vlm_agent/issues/46) | Ordinary Users see neither operator-only link. Direct requests still receive 403. |
| [#47](https://github.com/dork7/vlm_agent/issues/47) | The configured Voice availability flag travels to the sibling Agent routes. HTTP tests check Agents, New bot and Dataset headers. |

## Remaining verification

The changes address the reproduced portion of #30 on the existing shared Appointment schema. A full implementation of [atomic refresh and recovery](https://github.com/dork7/vlm_agent/issues/17) remains in the market backlog. On a standalone MongoDB, the repair writes multiple rows and then updates Dataset metadata. It can still require a retry after a failed database operation. The other December 2 market tickets remain queued. Hosted LiveKit, SIP and real Telegram acceptance remains separate.
