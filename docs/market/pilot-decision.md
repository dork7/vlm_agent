# Pilot adoption and stop/go decision (#41)

**Proposed, unsigned template.** Owner roles are listed below. Names and signatures are blank. Fill names, scope, dates and evidence in an authorized pilot review. Owner sign-off is required before enrollment, launch, resumption or continuation. Freeze the approved thresholds before the baseline starts.

## Scope and measurement

- Pilot owner [name] · brokerage and desk [ ] · eligible agents [ ] · approved channels and shifts [ ] · authorized properties [ ] · booking/attendance system of record and data steward [ ] · consent and security approvers [ ].
- Baseline [dates] · two full weeks on incumbent workflow. Trial [dates] · two full weeks on matched shifts, with setup and training before the trial. Define eligibility before either window: unique inbound Dubai leasing/ready-sale inquiries for enrolled desks and approved stock, deduplicated by inquiry key across replay and channel transfers. Include no-match, escalated and opt-out cases in eligible counts.
- Minimum per desk per phase: 30 eligible inquiries, 10 distinct requested viewings, at least 3 eligible agents, and at least 10 confirmed viewings with scheduled dates past the seven-day observation lag before comparing attendance. Reporting cut-off [date], at least seven days after the last scheduled viewing in the compared cohort. At the scheduled decision date, unmet minimums mean hold and document missing evidence. Extend only with signed approval.
- Use the same inclusion rules and capture method in both phases. Compare within desk × inbound channel × matched daypart and weekday. Tag holidays, campaigns, staffing changes, fresh stock count and outages. Show per-stratum numerators and denominators, and use baseline channel weights for an overall comparison where support exists. Use a contemporaneous incumbent holdout if authorized. Report shifts or weeks with no common support separately and record residual seasonality or channel uncertainty.

| Metric | Definition | Proposed continuation gate | Baseline / trial / evidence |
| --- | --- | --- | --- |
| Activation | Enrolled roster members who complete training and correctly reconcile one authorized workflow in trial week 1 / enrolled roster | At least 80% | [ ] |
| Weekly use | Enrolled roster members completing at least one eligible workflow each trial week / enrolled roster, with no-opportunity shifts reported | At least 70% each week | [ ] |
| Viewing funnel | Unique eligible inquiries → inquiries with a request → with broker confirmation → with recorded attended outcome. Also report distinct requested, confirmed, attended and no-show viewings. Follow the cohort through the same lag and report unknown attendance separately. | Confirmed/requested and attended/confirmed each within 5 percentage points of or above matched baseline; at least 90% of elapsed confirmed viewings have an outcome | [ ] |
| Incorrect quotes | Inquiry with a delivered wrong stock, price, currency, term or availability / inquiries with a delivered quote. Flag unreviewable quotes separately. | At most 2% and at or below matched baseline, with complete auditable quote coverage | [ ] |
| Staff burden | Active minutes per eligible inquiry including review, correction, duplicate entry and follow-up. Log rework and after-hours escalations. | At least 15% lower median than baseline, with no rise in after-hours escalation rate | [ ] |
| Unauthorized location deliveries | Count all location sends without correct authorized recipient, release decision and active viewing. Reconcile operator and transport records. | Zero with complete reconciled coverage | [ ] |
| False confirmations | Count confirmations without the authorized Property Agent decision and matching current viewing. | Zero | [ ] |

Record date, pseudonymous inquiry and viewing refs, desk, channel, daypart, stock revision, status timestamps, hold/stop reason, broker action ref, quote verification, staff minutes and authorized delivery audit. Grant only the approved pilot reviewers access and agree retention and deletion before collection.

## Pause and rollback

- Duty supervisor [name and backup] pauses automated sends and new enrollments immediately on any suspected unauthorized location delivery, false confirmation, data exposure or loss of audit/owner coverage. Operator [name and backup] moves open work to the incumbent staffed queue and checks every pending request manually.
- System owner [name and backup] disables the pilot channel or connector, verifies no pending automated sends, retains restricted evidence and reconciles uncertain calendar/CRM writes with the data steward. Record time to stop, affected references, manual owner and any remaining impact. Privacy review owner [name] determines the approved incident handling process. [UAE data protection overview](https://u.ae/en/about-the-uae/digital-uae/data/data-protection-laws)
- Resume only with owner and brokerage approval after root cause, affected records, reversible recovery and deterministic replay have been reviewed. If there is no safe rollback or audit coverage, stop and preserve the incumbent workflow.

## Sign-off record

- Decision [go / hold / stop] · date [ ] · scope and expiry [ ] · metric evidence links [ ] · exceptions and unresolved risks [ ].
- Go requires minimum data, continuation gates, named fallback coverage and approved access. Hold requires a missing-evidence owner and review date. Stop requires a rollback owner, completion evidence and outstanding incident disposition.
- Required signatures: pilot owner [ ] · brokerage workflow owner [ ] · system/rollback owner [ ] · privacy/data approver [ ]. Approval record or ticket [ ]. Current template state **unsigned**.
