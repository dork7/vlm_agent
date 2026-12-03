# VLM quote cadence guard

## 2026-12-03

- The quote checker binds annual shorthand and wording such as `per annum`, `pa` and `for a year`. It also binds `paid every month`, `per calendar month`, `in monthly rent` and adjacent cadence separated by a comma, parenthesis or dash. The engine tests reject the wrong amount and accept the matching amount for each form.
- A clause with detectable cadence and an unbound rent amount now triggers the existing quote fallback. This is conservative when an independent cadence statement shares a clause with an otherwise valid unqualified quote.
- The price guard recognizes `The lease is 1 year` as a duration. A nearby unsupported currency amount or bare periodic price still triggers the quote fallback.
- Claude's 93-case probe went from 12 mismatches to zero. The engine regression run reproduced 16 failures before the fix, including the two lease-duration replies.
- `npm test -- test/agents` passed 142 tests. `caffeinate -is npm test -- --maxWorkers=2` passed 553 tests across 44 files. `npm run typecheck` and `git diff --check` passed.
