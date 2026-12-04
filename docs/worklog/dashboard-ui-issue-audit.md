# Dashboard UI issue audit (#45, #46, #47, #50, #55)

Audited against `origin/main` at `535287e`. Per the owner's instruction, no tests, typecheck, browser or QA commands were run; the regression tests below are source artifacts only.

| Issue | Status on main | Change in this branch |
| --- | --- | --- |
| [#45](https://github.com/dork7/vlm_agent/issues/45) | Bot Appointments page already scoped the notice to Telegram (`src/agents/views/appointments.ejs`). The bot detail page still said "No Property Agent is linked, so customers cannot book viewings." | Bot detail copy now scopes the requirement to Telegram and points phone requests to Appointments. `test/property-workspace.test.ts` asserts the bot page wording. |
| [#46](https://github.com/dork7/vlm_agent/issues/46) | Satisfied. `header.ejs` shows Properties/Appointments only when `viewer.isAdmin`; pilot operators must be administrators (`isPilotOperator`). Covered by `test/property-workspace.test.ts` (ordinary User nav + 403). | None. |
| [#47](https://github.com/dork7/vlm_agent/issues/47) | Satisfied. `src/server.ts` passes `voicePage` to the Agents routes and `src/agents/http.ts` forwards it to every view. Covered by the `/agents`, `/agents/bots/new` and Dataset `href="/voice"` assertions. | None. |
| [#50](https://github.com/dork7/vlm_agent/issues/50) | Fixed in `fe29734` (`min-width: 0` on filter cells/selects) with 320/390 px screenshots. No regression guard. | `test/property-workspace.test.ts` asserts the shrink rule and the ≤600 px full-width search cell are rendered. |
| [#55](https://github.com/dork7/vlm_agent/issues/55) | Fixed in `ff3a7b5`: `page.js` refocuses the notice on `pageshow` after two animation frames when focus landed on `body` or the fragment target. No regression guard. | `test/assign/workflow.test.ts` covers the Assignee Blocked and Done redirects, the focusable notice markup and the served refocus logic. |
