# End-to-end test report

## Run 2: November 29, 2026, merged `main` `4c4642c`

`4c4642c` merges the two revisions tested in Run 1. No fixes have landed since, so this run verifies the merged code. It was tested in an isolated copy of `HEAD` with a clean `npm ci` install.

| Check | Result |
| --- | --- |
| `npm run typecheck` | Passed (clean install). Fails in the working checkout, see issue 04 |
| `npm test` | 392 passed, 1 failed (#9) |
| `npm run test:slow` with the Whisper model | 3 passed |
| HTTP checks | 17 passed (`/voice` 404 is expected without LiveKit config) |
| Browser workflows | 15 passed, 2 failed (#8, #10) |

### Findings

| Finding | Status |
| --- | --- |
| [#8](https://github.com/dork7/vlm_agent/issues/8) Talk saves the Note under the synthetic owner `000000000000000000000000` (`WEB_OWNER_ID` in `src/realtime/websocket.ts`), so the dashboard User never sees it. | Still reproduces |
| [#9](https://github.com/dork7/vlm_agent/issues/9) `test/assign/login.test.ts:118` expects the retired `Appearance:` label. The theme toggle cycles all three modes in Chrome. | Still reproduces |
| [#10](https://github.com/dork7/vlm_agent/issues/10) Duplicate List redirects to `?rename=<id>`, but no rename input renders and focus stays on `BODY`. Pencil rename followed by Enter still saves. | Still reproduces |
| New, `issues/04`: `src/realtime/websocket.ts` imports `fastify-plugin`, which `package.json` does not declare. It resolves only because npm hoists it from `@fastify/websocket`. | Filed locally |

### Coverage

- HTTP: `/health`, Inventory API key enforcement (missing and wrong key), listing, SKU hit and miss, every dashboard page, and invalid Basic credentials.
- Dashboard: Task edit, done, reopen; Note search hit and miss, edit, delete; theme toggle.
- Talk: Chrome fake microphone (repository fixture), real whisper.cpp `ggml-small.en.bin` transcription ("Remember to buy oat milk at the Saturday market."), scripted `save_note`, macOS `say` reply played in the browser, then a dashboard check for the Note.
- Assignment: emailed-link login (captured mailer), theme cycling, Template quick-add, select and "Create list & copy link" (clipboard checked; no horizontal overflow at 390 px), Assignee name entry, Assignee completes a Task with a live Owner update, native drag-and-drop both ways with live Assignee updates (1440 px viewport), Duplicate List, pencil rename, revocation shown to an open and a freshly loaded Assignee page.

### Limits

- Native drag-and-drop was not exercised at 390 px. The drop target sits off-screen and touch uses the checkbox flow by design.
- Live Telegram, the hosted LLM, web search, Resend email and the LiveKit voice agent were out of scope, as in Run 1.
- Harness: a temporary Fastify server using `buildServer`, `mongodb-memory-server` and a scripted chat-completions endpoint, driven by `playwright-core` with Chrome. It was not committed.

---

## Run 1: November 19, 2026

Tested November 19, 2026, in isolated copies of the local checkout and GitHub's default branch. The revisions diverged, so each was tested with its own lockfile and a clean `npm ci` install.

## Results

| Check | Local `9450209` | GitHub `main` `9962960` |
| --- | --- | --- |
| `npm run typecheck` | Passed | Passed |
| `npm test` | 367 passed, 1 failed | 392 passed, 1 failed |
| `npm run test:slow` with the Whisper model | 3 passed | 3 passed |
| Browser and HTTP workflows | 9 passed, 1 failed | 9 passed, 2 failed |

## Issues filed

| Finding | Reproduced on | GitHub |
| --- | --- | --- |
| Talk confirms a Note was saved and plays the reply, but the Notes dashboard cannot find the saved record. MongoDB stored the Note under a different owner ID from the dashboard User. | GitHub `main` | [#8](https://github.com/dork7/vlm_agent/issues/8) |
| The assignment theme test expects the retired `Appearance:` label. Chrome successfully cycled through all three theme modes on both pages covered by the test. | Both | [#9](https://github.com/dork7/vlm_agent/issues/9) |
| Duplicating a List creates fresh copies, then closes the inline rename field before the Owner can type. Clicking the pencil and pressing Enter still saves a new name. | Both | [#10](https://github.com/dork7/vlm_agent/issues/10) |

## Browser and HTTP coverage

- Health and Inventory API key enforcement, item listing and SKU lookup.
- Dashboard Task editing, completion and reopening, plus Note search, editing and deletion.
- Assignment login with an emailed-link test double, theme switching, Template selection and copying a share link at a 390 px viewport.
- Assignee name entry and completion, native drag-and-drop in both directions with live Assignee updates, List duplication and rename, and revocation of an open share.
- On GitHub `main`, Talk microphone capture, actual Whisper transcription, a scripted model classification, actual macOS text-to-speech, browser audio playback and a check for the saved Note in the dashboard.

## Environment and limits

- Node.js 26.8.2, Chrome 156 on macOS, a Fastify listener on loopback and disposable MongoDB. The browser checks used a temporary Playwright harness.
- The speech tests used the repository's audio fixture, ffmpeg, whisper.cpp and `ggml-small.en.bin`. Chrome used the fixture as its microphone input.
- The suite exercises Telegram and model integration through test doubles. Live Telegram, hosted model and web search calls, external email delivery, the separate LiveKit voice session and other browsers were outside this run.
