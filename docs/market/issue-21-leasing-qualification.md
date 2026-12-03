# Minimum leasing qualification

Offline experiment for [issue #21](https://github.com/dork7/vlm_agent/issues/21). The starting point is the Dubai sample guide, which asks for location and unit type before searching. Fields below are hypotheses for the pilot. [Pinned sample guide](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/dataset/sample-guide.md)

| Field | Required for a useful match | Example prompt when needed |
|---|---|---|
| Preferred area | Yes. One area, a short list, or explicit flexibility. A named property can supply its verified area. | Which Dubai areas work for you? |
| Unit type / bedroom count | Yes. Accept studio, bedroom count, or explicit flexibility. A specific verified listing can supply its unit type. | Studio, one bedroom, or something larger? |
| Budget, currency and rent period | Conditional. If the renter gives a cap as a requirement, clarify any unresolved currency or period before treating listings as within budget. Leave an unstated cap open. | Is AED 7,000 your monthly limit or your annual limit? |
| Move-in date or window / lease length | Optional unless the renter requires a deadline or a specific lease length. Availability and supported lease length require evidence. | What is the latest date you can move in? |
| Furnishing | Optional unless the renter requires it. Treat missing listing data as unknown. | Is furnished essential, or would you consider unfurnished? |
| Floor area | Optional unless a stated minimum is required. Keep floor area separate from bedroom count and preserve the unit of measure. | Is 80 m² a minimum or a preference? |
| Cheque count or payment method | Optional unless the renter requires it. Verify separately from rent and lease term. | Is four cheques a requirement for you? |

## Prompt budget

Count each assistant turn requesting clarification toward a maximum of three turns per inquiry, including repeated questions. Ask only about the constraints that block the next useful step. Bundle related questions in one short turn. Carry forward earlier answers and accept explicit flexibility. Search as soon as area and unit type are actionable and any stated hard budget has a usable currency and period. Keep hard constraints when searching or presenting a result. A verified match satisfies the hard constraints. If a match cannot be verified, say what is missing and either give a clearly labelled alternative for consent or offer a human handoff. On reaching three clarification prompts, the next assistant reply must deliver a useful match or offer handoff. An immediate handoff is appropriate when the missing fact belongs to the property agent or the payment provider. A generic acknowledgment does not count as a useful match.

For each run, record the inquiry ID, questions asked, preserved hard constraints, first useful result or handoff, and incorrect claims. Compare the two-field start against asking optional questions upfront on the same labeled inquiries. Record median prompt count, match/handoff counts and hard-constraint violations for each approach. Score primarily on safe, useful disposition within three prompts. Compare actual completion and friction only once pilot data is available.

## Synthetic inquiries

Expected labels use *hard* for stated limits and *preferred* for flexible requests. The prompt counts below describe the expected path to search or handoff. A search may reveal missing evidence and lead to a handoff without another question.

| ID | Inquiry and scripted reply if needed | Expected labels | Next useful action |
|---|---|---|---|
| Q01 | “Studio in JVC, please.” | Jumeirah Village Circle, studio | Search immediately. |
| Q02 | “Dubai Marina, around AED 7,000 monthly.” → “One bedroom.” | Dubai Marina, 1BR, preferred AED 7,000/month | Ask unit type once and search. |
| Q03 | “Need a 2BR.” → “Business Bay or Downtown.” | 2BR, Business Bay or Downtown Dubai | Ask area once and search both. |
| Q04 | “Looking to rent.” → “Any Dubai area, studio or 1BR.” | Dubai-wide, studio or 1BR | Ask area and unit in one turn, then search. |
| Q05 | “Downtown studio, cap 55k AED a year.” | Downtown Dubai, studio, hard AED 55,000/year | Search and keep the annual cap. |
| Q06 | “JVC 1BR, max AED 4k.” → “Per month.” | JVC, 1BR, hard AED 4,000/month | Ask period once, then search. |
| Q07 | “Palm Jumeirah 2BR, max 160k a year.” → “AED.” | Palm Jumeirah, 2BR, hard AED 160,000/year | Ask currency once. Report no match if the cap excludes all results. |
| Q08 | “Business Bay one bed, moving in mid-January if possible.” | Business Bay, 1BR, preferred mid-January | Search. Flag move-in timing for verification. |
| Q09 | “Marina 1BR, must be available by 15 January 2027.” | Dubai Marina, 1BR, hard latest move-in 2027-01-15 | Verify availability or hand off. |
| Q10 | “Downtown 2BR, furnished only.” | Downtown Dubai, 2BR, hard furnished | Confirm furnishing from inventory or hand off. |
| Q11 | “JVC studio. Prefer unfurnished, but flexible.” | JVC, studio, preferred unfurnished | Search. State furnishing only where verified. |
| Q12 | “2BR in Business Bay, at least 110 m².” | Business Bay, 2BR, hard 110 m² minimum | Search and preserve the minimum. |
| Q13 | “Palm Jumeirah 2BR, around 1,600 sq ft.” | Palm Jumeirah, 2BR, preferred 1,600 ft² | Search and compare floor area in consistent units. |
| Q14 | “Open on area, studio, hard cap AED 3,000/month.” | Dubai-wide, studio, hard AED 3,000/month | Search without imposing an area. |
| Q15 | “Marina or JVC 2BR, but definitely three months only.” | Dubai Marina or JVC, 2BR, hard three-month term | Verify term or hand off even if monthly pricing exists. |
| Q16 | “JVC 1BR, four cheques only, max AED 50k annually.” | JVC, 1BR, hard AED 50,000/year and four cheques | Verify both against the same offer or hand off. |
| Q17 | “Marina Gate exactly, budget AED 6,500/month.” | Named listing, Dubai Marina and 1BR if verified, AED 6,500/month | Resolve exact record and avoid re-asking known fields. |
| Q18 | “JVC 1BR, under AED 4,000/month.” → “Actually, make it two bedrooms.” | JVC, 2BR, hard below AED 4,000/month | Re-search after correction and preserve the cap. |
| Q19 | “Downtown studio, max AED 60k/year, must be furnished and ready before 20 Dec 2026.” | Downtown Dubai, studio, hard budget, furnishing and latest move-in before 2026-12-20 | Verify all three together or hand off. |
| Q20 | “Something close.” → “Near work.” → “A normal place.” → “Whatever is best.” | Area and unit unresolved, no explicit permission to search Dubai-wide | Ask for area and unit, try a named area or landmark, then ask for a studio/bedroom choice and area flexibility. After three unanswered prompts offer handoff. |

See the [bilingual offline evaluation](issue-22-bilingual-leasing-evaluation.md) for turn-level cases and the [rent terminology corpus](issue-24-rent-period-and-cheques.md) for price and payment interpretation.
