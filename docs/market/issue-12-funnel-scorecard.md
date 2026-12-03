# Issue #12 — inquiry-to-viewing funnel definitions

Preparation for [issue #12](https://github.com/dork7/vlm_agent/issues/12). The scorecard is ready to fill once a brokerage approves access to a baseline cohort.

## Cohort and counting rules

- Enroll inquiries for 14 consecutive calendar days in `Asia/Dubai`, from midnight on day 1 inclusive to midnight on day 15 exclusive. Freeze outcomes after 14 days of follow-up per inquiry. The final report is ready 14 days after enrollment closes. Store timestamps in UTC and bucket them by Dubai local time.
- A **unique inbound inquiry** is a leasing request from one customer about one listing on one channel. Remove replayed events by channel and source event ID first. Within a channel, attach inbound follow-ups from the same customer about the same listing during the 24 hours following the first message to that inquiry. Apply deduplication across the cohort boundaries and attribute the inquiry to its first arrival. Keep different listings and channels separate. Use a pseudonymous channel identity. Count inquiries with unresolved identity or listing in a separate unlinked tally and report the number excluded from conversion denominators.
- Count each stage at most once per inquiry using the first qualifying timestamp. Leave missing events missing. A second viewing for the same inquiry can advance an unreached stage. Link confirmation and attendance to the same viewing request.
- Report inbound channel (e.g. phone, WhatsApp, Telegram, web form) and capture acquisition source separately if known. Use the brokerage's published schedule and record it before enrollment. The default pilot split is weekday business hours (Mon–Fri, 09:00 inclusive to 18:00 exclusive), weekday off-hours (remaining weekday time), and weekends (Sat–Sun). Assign each inquiry to one arrival bucket. Include weekends when rolling up all off-hours.
- **First useful response** means a human reply that answers the inquiry or asks one relevant next question. Automated acknowledgements do not qualify. Record the first useful response latency from inquiry arrival.

## Funnel stages

| Stage | Operational definition | Primary conversion |
|---|---|---|
| Unique inbound inquiry | Deduped, listing-related inbound request | Denominator |
| First useful response | First qualifying human answer or relevant clarification | inquiries with useful response / inquiries |
| Qualified inquiry | Customer has supplied enough fit information to proceed under the team's existing criteria; record which criteria were satisfied | qualified / inquiries; also qualified / useful responses |
| Viewing requested | Customer explicitly asks for a viewing or asks the team to arrange one | qualified inquiries with a request / qualified inquiries |
| Viewing confirmed | Team or property contact explicitly confirms a specific time for a requested viewing | requested inquiries with a confirmed viewing / requested inquiries |
| Viewing attended | Team records that the confirmed viewing took place | confirmed inquiries with an attendance record / confirmed inquiries. Also report attended / inquiries |

Keep counts and ratios. Log stage facts independently, since a customer can request a viewing in the opening message. Conditional rates use the intersection of the two stages over the denominator stage. In particular, the qualified-after-response rate requires the first useful response to precede or coincide with qualification. For response speed, use elapsed minutes and nearest-rank percentiles (including the median as P50) among responses observed within the follow-up window. Include unanswered inquiries in the response-rate denominator. Mark rates with zero denominators and latency with no responses as N/A.

Minimum event record for the tally: inquiry ID, pseudonymous customer ID, listing ID, channel, acquisition source if known, event ID, event type, timestamp, qualification criteria met, viewing request ID where relevant, and any reason the inquiry is unlinked. For a call answered live, record the useful answer at the time it was given if observable.

Property Finder offers call and WhatsApp from listings. Its SuperAgent program publishes response criteria under its own methodology. [Property Finder inquiry channels](https://help.propertyfinder.ae/hc/en-us/articles/38845770484242-How-to-contact-an-agent-on-Property-Finder) · [Property Finder SuperAgent criteria](https://www.propertyfinder.ae/partnerhub/super-agent/)

## Empty scorecard

**Brokerage or team** ______ · **Enrollment start / exclusive end (Dubai)** ______ / ______ · **Business-hours schedule** ______ · **Qualification criteria/version** ______ · **Report date (Dubai)** ______

Copy the three arrival rows for each channel. Add a total row by pooling records, then recompute rates and latency from pooled data.

| Period (Dubai) | Team | Channel | Arrival window | Inquiries | Useful response | Median / P90 minutes | Qualified | Requested | Confirmed | Attended | Unlinked |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
|  |  |  | Business hours |  |  |  |  |  |  |  |  |
|  |  |  | Off-hours |  |  |  |  |  |  |  |  |
|  |  |  | Weekend |  |  |  |  |  |  |  |  |

| Channel and arrival window | Useful / inquiry | Qualified / inquiry | Qualified after useful / useful | Qualified with request / qualified | Confirmed / requested | Attended / confirmed | Attended / inquiry |
|---|---:|---:|---:|---:|---:|---:|---:|
|  |  |  |  |  |  |  |  |

## Synthetic worked example

Suppose a fictional two-week cohort has 100 unique inquiries, 88 useful responses, 34 inquiries qualified after a useful response, 18 viewing requests from qualified inquiries, 14 confirmed viewings, and 11 attended viewings. Median useful-response time is 7 minutes and P90 is 94 minutes. Two other inquiries are unlinked and excluded from the 100.

| Enrollment (Dubai) | Team | Channel | Arrival window | Inquiries | Useful response | Median / P90 minutes | Qualified | Requested | Confirmed | Attended | Unlinked |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 2026-12-07 to 2026-12-21 (exclusive) | Synthetic team | WhatsApp | All windows, pooled | 100 | 88 | 7 / 94 | 34 | 18 | 14 | 11 | 2 |

- Useful response rate: 88 / 100 = **88%**.
- Qualified rate: 34 / 100 = **34%**; qualified after useful response: 34 / 88 = **38.6%**.
- Viewing-request rate among qualified: 18 / 34 = **52.9%**.
- Confirmation rate among requests: 14 / 18 = **77.8%**.
- Attendance rate among confirmed: 11 / 14 = **78.6%**; attended viewings per inquiry: 11 / 100 = **11%**.

The example is fabricated for scorecard verification. Use a brokerage's observed baseline for customer performance.
