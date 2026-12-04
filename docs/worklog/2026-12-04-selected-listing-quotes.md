# Selected Listing quotes

## 2026-12-04

- Issue #19. Quote checks keep named Listings and follow-ups about the last single card tied to the customer's selection. When multiple Listings share the referenced area and unit type, the bot asks which Listing the customer means.
- Telegram and the Agent Bot console cards keep the mapped rent period and payment terms. Numeric rent uses the existing AED default. For a direct question about payment terms, the engine returns the selected Listing's supplied terms or says they are unspecified.
- Deterministic model replies and synthetic Listings exercise customer budgets, assistant drafts, other Listings' prices, ambiguous matches, incorrect periods, and missing payment terms. The changes use Listing data and chat history, so they are independent of the Appointment model rollout in issue #15.
- The full default suite passed with 778 tests in 46 files using `npm test -- --maxWorkers=4 --reporter=dot`. Type checking and the Git whitespace check passed. The earlier Task Assignment login timeout cleared on the full rerun.
- PR #61 follow-up. Valid replies keep viewing outcomes and comparisons across multiple cards. If quote validation rejects a reply after a booking attempt, the engine includes the booking tool's outcome with the quote fallback. Payment questions use a Listing selected by the customer's request, and “pay a visit” no longer triggers that fallback.
