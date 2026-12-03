# Issue #14 — same-inquiry channel comparison plan

**Status:** open. The walkthrough below is scripted. No customer outreach, live channel run or brokerage pilot has taken place.

## Controlled inquiry

Use synthetic customer `channel-demo-01` and listing fixture ID `sample-listings:3` in both journeys. The ID points to the third data row of the shipped sample CSV, Marina Promenade, Dubai Marina, 2BHK. The CSV has no ID column. Use the imported listing's generated ID if setting up the fixture in a seeded environment. [Shipped sample dataset](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/dataset/sample-listings.csv)

> “I’m interested in the two-bedroom Marina listing. Is it available, and could I view it tomorrow at 6 pm?”

Set the simulated inquiry date to 2026-12-10 and the requested slot to 2026-12-11 at 18:00 Dubai time (14:00 UTC). Keep the listing details, requested viewing time and scripted customer answers identical.

## Capture the journey

For WhatsApp and Telegram separately, record:

1. How the customer enters the conversation and how the listing/source is attributed.
2. Which business identity or phone/Telegram account owns the customer-facing conversation.
3. Who receives the viewing request and on which device or queue.
4. Whether the same person can see the inquiry, listing, requested time, and status without forwarding or re-entry.
5. The explicit steps to request, confirm/decline, and record attendance.
6. Completion, elapsed time, missing handoffs, and required operator action.

### Scripted synthetic walkthrough capture

The rows record expected actions and outcomes from a written exercise. Elapsed time, delivery and willingness are unmeasured.

| Journey | Entry and source attribution | Account owner | Handoff device/queue and context | Request → decision → attendance | Manual steps and gaps |
| --- | --- | --- | --- | --- | --- |
| WhatsApp tabletop | Mock listing entry opens a mock chat. The script assumes a prefilled `sample-listings:3` reference and captures `whatsapp` as the source. | Hypothetical brokerage account. Actual owner and permissions unverified. | Mock desk inbox with inquiry text, listing reference and requested slot. Device, forwarding needs and context visibility are unverified. | Script shows a request pending until a broker records confirmation, then a manual attendance entry. | Operator checks slot, records the decision, sends the mock reply and logs attendance. Account and handoff behavior still need authorized testing. |
| Telegram internal demo | The seeded test chat receives the same inquiry. Fixture records `telegram` and the listing match as separate fields. | Internal demo operator with a fixture Property Agent. | Seeded Property Agent chat receives the mock viewing request. The script supplies listing and slot context. | Script shows the request as pending until the fixture agent confirms. Attendance is a separate manual worksheet entry. | Operator reviews the fixture notification, records the decision and fills in attendance. No real leads or messages are used. |

## Decision rule

Select a channel for a pilot only when the target team can state who owns that account, who monitors it, and how a viewing request reaches the responsible person. Prefer the journey with fewer unowned handoffs and complete source attribution, subject to the team's stated willingness. If both are viable, retain both as options; do not infer market preference from a synthetic walkthrough alone.

**Channel decision:** Telegram is for demos in an internal seeded test chat with no real leads. A WhatsApp pilot is not authorized yet. Brokerage account ownership, operator devices, channel policy, source attribution and team willingness all require authorized validation.
