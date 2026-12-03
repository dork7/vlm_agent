# VLM issues #32–#33 worklog

## 2026-12-03

- Each Telegram Appointment tracks the Property Agent notice, customer decision notice, Agent location prompt, pin and customer location text separately. Tests cover confirmation followed by the location text, preserving a failed confirmation after successful pin and location-text delivery, and retrying the original confirmation afterward.
- Each attempt is claimed atomically and its result is written against the claimed attempt number. An explicit Telegram rejection is eligible for retry. An ambiguous transport or provider result is recorded as needing review. A claim left in `sending` becomes eligible for operator review after 15 minutes.
- On the Agent Bot's Appointments page, verify the outcome with the Telegram recipient and record **Mark delivered** or **Mark not delivered**. A delivered location prompt requires its Telegram message ID so replies route to the right Appointment. For a reconciled pin, ask the Property Agent to respond to the original prompt again. A verified delivered pin advances the Appointment without relaying another pin. A verified undelivered pin can be relayed after a new reply. The console action is scoped to the Agent Bot and attempt, and works with the bot stopped.
- Tests simulate an ambiguous Telegram pin result and a database write failure after Telegram acknowledged a pin. They verify that a second pin is held pending reconciliation and that the acknowledged pin needs only one provider send. The test for failed notices also checks concurrent retry.
- Regression tests reproduced the shared notice slot, ambiguous delivery retry and missing reconciliation action before the fixes. The final focused run passed 80 tests, and the full run under `caffeinate` passed 485 tests across 44 files. Typecheck and diff checks passed.
- The WebSocket adapter and `ws` update remain. The scoped LiveKit override uses `glob@13.0.7` within `^13.0.0` and `minimatch@10.2.6` within `^10.2.2`. Local checks verified both ranges and ran glob using the transformer's package resolution. `npm audit` reports six moderate entries in this dependency chain.
- Verification used in-memory MongoDB and simulated Telegram responses. The production legacy-duplicate scan remains a deploy gate in the [#31 worklog](2026-12-03-vlm-issues-19-and-31.md).

## LiveKit dependency audit

`npm audit --json` reported six moderate package entries driven by three advisories. The installed path is `@livekit/agents@1.9.5 → @livekit/throws-transformer@0.1.8 → glob@13.0.7 → minimatch@10.2.6`. The other two direct entries, `@livekit/agents-plugin-openai@1.9.5` and `@livekit/agents-plugin-silero@1.9.5`, inherit the same findings through `@livekit/agents`.

| Advisory | Affected package and range | First patched version |
|---|---|---|
| [GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c) | `glob` `>=13.0.5 <=14.0.5` | `14.0.6` |
| [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) | `minimatch` `>=7.0.0 <11.0.1` | `11.0.1` |
| [GHSA-c859-jr93-m5j4](https://github.com/advisories/GHSA-c859-jr93-m5j4) | `minimatch` `>=7.4.0 <=11.0.7` | `11.0.8` |

The newest published versions in the declared ranges are `glob@13.0.7` for the transformer's `^13.0.0` and `minimatch@10.2.6` for glob's `^10.2.2`. The patched majors fall outside those ranges. An isolated install of `glob@13.0.4` still produced both minimatch findings and introduced the cancellation advisory that affects glob versions below `13.0.7`. Its published code also lacks the primary-pattern expansion limit present in `13.0.7`. [GHSA-3g3m-2fjr-6pw4](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)

The audit's proposed `@livekit/agents@1.2.6` remedy is a downgrade that replaces the transformer with the prerelease `0.0.0-20260320165515`. The latest published Agents release, `1.11.1`, still declares transformer `0.1.8`. The current package pins and lockfile were retained.

In the installed transformer, `glob` is loaded by its command-line file checker. LiveKit's worker imports the transformer's runtime helpers, and the application's Voice and SIP code uses the worker and plugin APIs. A local smoke test imported Agents, both plugins, and `ThrowsPromise`, then resolved glob from the transformer and matched a repository path. Typecheck and all 13 Voice Audio and Property Workspace tests passed. The npm findings remain open pending compatible upstream releases.
