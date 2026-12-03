# Properties mobile layout and imported listing withdrawal

The follow-up is based on the independently tested PR #49 head `1ef1a35f4f50f1f8872b26ec05e3846429908049`, which already includes the earlier workspace and regression fixes.

| Issue | Disposition |
| --- | --- |
| [#50](https://github.com/dork7/vlm_agent/issues/50) | Fixed. The filter grid and select can shrink within their track. Chrome with the Sample listings dataset measured equal viewport, visual viewport and page widths at 320, 360, 390 and 430 CSS pixels. Visibility fit its panel and its control was at least 44 CSS pixels tall. |
| [#18](https://github.com/dork7/vlm_agent/issues/18) | Fixed the confirmed source withdrawal case. Imported rows keep their source provenance after a workspace edit. A successful refresh hides absent source rows from search and new viewing requests, and preserves the property URL and appointment snapshot. A matching source row returning restores its identity and preserves workspace edits and any separate manual archive. Workspace-created listings stay available through refresh. Configurable staleness and human follow-up remain in the December 2 market backlog. |
| [#17](https://github.com/dork7/vlm_agent/issues/17) | Open. Successful withdrawal no longer depends on whether the operator edited the row. The current batch writes rows and publishes metadata separately. A database failure or concurrent refresh can still expose mixed state. Use the last complete input file and rerun a valid refresh to repair it. Failure-atomic publication and a concurrency/fault-injection test remain gates where import consistency is required. A file with no data rows still fails validation. |

The browser run used a loopback server and isolated synthetic MongoDB. It edited an imported property through the dashboard, changed only the temporary source CSV, re-imported, checked customer search and HTTP 422 for a new viewing, then confirmed that the previous appointment showed the original snapshot and the unavailable badge. It reintroduced the source and found the same listing ID with its workspace edit. The focused HTTP regression also verifies a separate workspace-created listing and manual archive persistence. The voice runtime, live calls and provider delivery stayed off.

[Properties at 320 px](../screenshots/property-workspace-followup/properties-320.png) · [Properties at 390 px](../screenshots/property-workspace-followup/properties-390.png) · [Withdrawn property detail](../screenshots/property-workspace-followup/property-withdrawn.png)

## Mobile screenshot verification

Re-captured `/properties` at a 320 × 1,000 CSS pixel viewport in headless Chrome using Playwright mobile emulation at 1× scale. The loopback Fastify server used the shipped synthetic Sample listings Dataset in a temporary MongoDB replica set and a fixture administrator. Telegram and OpenRouter were never initialized.

The replacement is a single viewport PNG taken after scrolling past the site navigation. It shows the full filter panel, the results count, and the first complete Listing card. A fresh 390 × 1,000 CSS pixel capture was also checked locally. At both widths the layout, visual viewport, and page scroll width matched the configured width. All four filter controls fit inside the panel and were at least 44 CSS pixels tall.
