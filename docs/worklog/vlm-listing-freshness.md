# Listing freshness for the VLM pilot

GitHub issue #18. At `19eddaad49927d18488724c77a3d5922206d3e6e`, `origin/main` already contained PR #51's source-removal handling (`fe29734782b3c93c6f76dc81016164096aecbb30`). PR #54 also included that work and listed freshness and human follow-up as open. The new policy builds on the existing source-retirement and manual archive flags.

| Listing state | Customer eligibility |
| --- | --- |
| Current | For the pilot, a row with `status=active` and a valid zoned ISO timestamp in `updated_at` from the inclusive age cutoff through the current time. |
| Stale | A row marked `stale` or an active row older than the cutoff. Missing, invalid, or future timestamps also make a row ineligible under the pilot policy. |
| Withdrawn | A source-retired row or a row marked `withdrawn`. The age of the timestamp cannot make it eligible. |

Manual archive continues to hide a Listing. `LISTING_MAX_AGE_DAYS` takes a positive integer and counts elapsed 24-hour days. Leaving it blank preserves lookup for legacy exports that lack freshness fields. Explicit stale and withdrawn status still takes effect. On refresh, the incoming `status` and `updated_at` supersede older values on matched rows with workspace edits. Other edited details and the Listing ID are preserved.

The text Agent and SIP property tools check eligibility for search and new viewing requests. The text Agent also checks the cards again before returning them. When a search finds no current match, customers get an offer to consult a Property Agent. Current alternatives may appear with a label. The offer does not create a follow-up record or promise a match or callback. Existing Appointments remain accessible and an exact booking replay retains its original outcome.

Synthetic MongoDB tests exercise the inclusive cutoff, an offset timestamp, stale and withdrawn rows, missing and invalid dates, expiry during response composition, and SIP idempotency. All three new workflow tests failed against `origin/main`: refresh preserved the active status on an edited row, an expired card was returned, and SIP search returned both ineligible rows. All three passed with the patch. Verification used local fixtures and synthetic data.

## Review follow-up (2026-12-04)

- README now documents `LISTING_MAX_AGE_DAYS`: what happens when it is unset, how the opt-in limit works, and which `updated_at` formats count.
- The SIP API still returns `unavailable_property_or_time` for a Listing that is not current. No existing code covers stale Listings, and this one already covered missing Listings before #18. The `followUp` field marks the freshness case.
- No change to the timestamps. The voice API reads `now()` once per request. The text Agent's final recheck runs later than the search on purpose, so it catches Listings that expire while the reply is being written. Reading the time again can only drop cards, never add them.
