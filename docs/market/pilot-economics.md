# Pilot gross margin and agency break-even (#38)

This AED sensitivity model uses hypothetical inputs. Run it with Node.js and copy the JSON assumptions to model different prices, volume, usage, office size or labor costs.

```sh
node docs/market/pilot-economics.mjs
node docs/market/pilot-economics.mjs /path/to/assumptions.json
```

The [editable assumptions](pilot-economics.assumptions.json) cover low, base and high volumes at 100, 500 and 1,500 conversations per office per month and 3, 6 and 10 seats respectively. Every price, rate, FX value, usage estimate, labor cost, utilization factor and volume is an assumption. The AED 500 office price is one test point in [#13](https://github.com/dork7/vlm_agent/issues/13). To run the second test point, set `pricingAed.perOffice` to 1000 in a copy. Compare one pricing basis at a time. Frequent variation in traffic, rate mix and support effort can be explored by rerunning with changed inputs.

The default AED 0.14 per billable message is a hypothetical blended provider input for sensitivity analysis. Meta’s UAE list rate for service messages above the free allowance and for utility messages is AED 0.0576. The first 1,000 delivered service messages per business phone number per month are free. The default 1.5 billable messages per conversation is a placeholder and does not apply that allowance automatically. For a UAE WhatsApp estimate, deduct the allowance from delivered service messages separately for each number, then derive the billable messages per conversation and blend the applicable Meta category rates with any confirmed BSP charges. [Published UAE rates and billing rules (#26)](issue-26-whatsapp-pilot.md#published-uae-rates)

## Formulas

Use one reporting month and one office as the unit. Conversation volume is the count of conversations in scope, assumed billable under the usage offer. Model tokens and billable provider messages are effective averages per in-scope conversation, including delivery from unsuccessful flows and retries that incur cost. Convert provider fees to AED before entering them. Enter Meta and BSP variable charges as their blended sum per billable message and combine fixed channel fees in `providerFixedAedPerOfficeMonth`. If a contract charges for other volume-based items, express their weighted average per conversation in `otherAedPerConversation` and keep a record of the rate basis. The fixed channel and infrastructure costs are allocated per office. Model optional add-ons in their corresponding inputs only once.

| Output | Formula |
| --- | --- |
| Model AED per conversation | `FX × (input tokens × input rate + output tokens × output rate) ÷ 1,000,000`. Model rates are per million in one billing currency. Blend any separately billed categories into effective rates or enter reconciled per-conversation model cost via equivalent token/rate inputs. |
| Channel AED per office | `fixed provider fee + conversations × billable messages per conversation × AED per billable message` |
| Variable AED per conversation | `model AED + blended provider message charges + other variable delivery AED` |
| Allocated fixed delivery cost | `fixed provider + infrastructure + recurring support hours × loaded hourly cost + onboarding hours × loaded hourly cost ÷ recovery months` |
| Monthly delivery cost | `allocated fixed delivery cost + conversations × variable delivery cost`. The first-month view charges the full onboarding cost once. |
| Monthly revenue | `conversation price × conversations`, or `office price`, or `seat price × seats`, all before VAT. Office totals multiply across identical offices. |
| Gross profit and margin | `revenue − delivery cost` and `gross profit ÷ revenue × 100`. Margin is undefined at zero revenue. Scope excludes acquisition, R&D, tax and unallocated overhead. |
| VLM break-even price and volume | `delivery cost ÷ billing units` for each basis. Minimum usage-offer volume is `ceil(allocated fixed cost ÷ (conversation price − variable cost))` when contribution is positive. A flat fee covers at most `floor((flat revenue − allocated fixed cost) ÷ variable cost)` conversations when there is positive variable cost and the fee covers fixed cost. |
| Brokerage time value | `conversations × eligible share × minutes saved ÷ 60 × loaded hourly rate × realization share` |
| Brokerage time-only net and break-even | `time value − VLM invoice − other brokerage cost`. Break-even conversations are `ceil((fixed VLM fees + other brokerage cost) ÷ (time value per conversation − variable VLM fee))` for positive incremental value. |
| Incremental commissions | Optional separate sensitivity `incremental completed deals × net AED per deal`. The default is zero. A net including this sensitivity adds it to the time-only net. |

A `null` threshold denotes an inapplicable or undefined value, or a threshold with no feasible positive contribution. The flat offer limit reports whether the volume is finite, unbounded, or never breaks even. The model assumes constant averages within a scenario and treats labor value as a modeled benefit. Record whether saved time is redeployed or actually reduces expenditure before attributing financial impact.

## Evidence required to replace assumptions

| Input | Evidence |
| --- | --- |
| Office, seat or usage price | Authorized paid pilot offer and budget-owner decision under [#13](https://github.com/dork7/vlm_agent/issues/13). |
| Volume, eligibility and time saved | Matched brokerage cohort from [#12](https://github.com/dork7/vlm_agent/issues/12) and observed broker handling times with and without the workflow. |
| Model usage and costs | Reconcile attempts, fallback, usage and billings via the [#23 capture sheet](real-model-cost-capture.md). |
| Channel and provider costs | Confirm the delivery route, destination geography, message-category mix, billable and exempt messages, currency, and any BSP or plan fees. Capture the applicable dated rate card and actual quote or invoice before replacing the placeholders. See the [WhatsApp pilot research (#26)](issue-26-whatsapp-pilot.md). |
| Onboarding, support and infrastructure | [#25](csv-onboarding.md) timing, actual labor rates, support ticket durations and allocated hosting invoices. |
| Deal uplift and commissions | Attributable incremental closed deals over a defined cohort and realized net commission. Keep this separate from labor savings. |

The script outputs sensitivity results only. Actual pilot gross margin and brokerage break-even await measured usage, labor, volume, and confirmed commercial inputs.
