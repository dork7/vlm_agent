# UAE rent periods and cheque terminology

Offline reference for [issue #24](https://github.com/dork7/vlm_agent/issues/24), scoped to Dubai residential leasing. The figures and chats below are synthetic.

## Terms in Dubai

- **Annual rent** (`الإيجار السنوي`) is the rent stated per year. **Lease term** (`مدة العقد`) is how long the tenancy runs. The Ejari tenancy form records the term, annual rent, and payment method as separate fields. [Dubai Land Department unified tenancy contract](https://dubailand.gov.ae/media/151ksv00/ejari_unified_tenancy_contract.pdf)
- **In four cheques** (`على أربعة شيكات`) ordinarily describes four payments via cheques. **Post-dated cheque** (`شيك مؤجّل التاريخ`) describes a cheque dated for a future payment. The DLD guide describes post-dated cheques on agreed dates, as well as monthly or quarterly payments by agreement and bank transfers. The actual amounts, due dates, and method should come from the listing's verified offer or the agreed contract. [Dubai Land Department Ejari guide, rent payment methods](https://dubailand.gov.ae/media/rhojzudp/ejari_guide_in_dubai_en.pdf#page=4)
- **Rent in 12** is Property Finder's selected-listing payment program with Keyper. The provider describes 12 monthly card payments on annual rent, with a service fee included in the tenant's payments and approval subject to eligibility. The landlord's receipts follow the payment schedule agreed in the tenancy contract. A user may call this monthly financing. Use the provider's description, **payment management agreement**, for Rent in 12. [Tenant program terms](https://help.propertyfinder.ae/hc/en-us/articles/40505662284050-Rent-in-12-for-tenants-pay-your-rent-monthly) · [Landlord program terms](https://help.propertyfinder.ae/hc/en-us/articles/40468813895186-Rent-in-12-for-landlords-get-paid-your-way)

Both Property Finder Rent in 12 help articles linked above returned HTTP 403 on direct access. The descriptions above use web-retrieved copies and remain unverified against the live pages.

Legal context for reviewers. Article 12 of Dubai Law No. 26 of 2007 addresses agreed dates and states a four-equal-installment default where payment dates were never agreed or cannot be verified. The default concerns installments. Use the negotiated terms for listing copy and refer disputes or legal interpretation to a qualified human. This reference covers product wording and sales intake. [Dubai legislation, Article 12](https://dlp.dubai.gov.ae/legislation%20reference/2007/law%20no.%20%2826%29%20of%202007.html) · [Amending Law No. 33 of 2008](https://dlp.dubai.gov.ae/Legislation%20Reference/2009/Law%20No.%20%2833%29%20of%202008%20Amending%20Law%20No.%20%2826%29%20of%202007.html)

## Normalization and display

1. Capture the raw words and the explicit amount, currency, and period (e.g. AED 96,000/year). Map Arabic-Indic digits and Arabic decimal/grouping separators when the pattern is unambiguous. Expand unambiguous `k` or `ألف`. Preserve strict versus inclusive budget caps. An amount with unknown currency or period stays unknown until clarified.
2. Capture separately the lease term, payment method, advertised installment or cheque count, any stated payment amount and cadence, and provider/eligibility if requested. Keep an advertised option with its own price and conditions. Treat two-cheque and four-cheque offers with different annual prices as distinct offers for the same property.
3. For comparison only, annual rent ÷ 12 gives a monthly equivalent. A genuine monthly rent × 12 gives an annualized equivalent at that rate. Display the source quote first and label derived comparisons. Compare like-for-like offers and use unrounded values at budget boundaries. Use the verified amount actually payable for a monthly cash-flow cap or financed plan. If all offers are on different terms and only arithmetic is available, state the basis and ask which payment plan the renter needs.
4. A count alone supplies neither amounts nor dates. Divide by the cheque count only if equal payments are explicit, and leave due dates unknown unless supplied. Keep the deposit, fees, and utilities separate from base rent. A monthly quote alone supplies neither a one-month lease term nor Rent in 12 eligibility.
5. Defer exact eligibility, fees, approvals, coverage, exceptions, renegotiation, and disputed terms to the property agent or provider as appropriate. Keep identity and finance documents in the provider's official flow.

## Synthetic corpus and expected copy

| ID | Input | Normalized result | Expected copy or handoff |
|---|---|---|---|
| P01 | “AED 96k yearly, one rent cheque.” | AED 96,000/year, one rent cheque | “AED 96,000 per year in one rent cheque.” Due date requires verification. |
| P02 | “٩٦٬٠٠٠ درهم سنوياً على ٤ شيكات متساوية” | AED 96,000/year, four equal cheques of AED 24,000 | “الإيجار ٩٦٬٠٠٠ درهم سنوياً على أربعة شيكات متساوية، قيمة كل شيك ٢٤٬٠٠٠ درهم.” Check dates separately. |
| P03 | “AED 96k in four; how much per cheque?” | AED 96,000, period unresolved, four payments mentioned, equality unknown | “Is AED 96,000 the annual rent, and does the offer say the four cheques are equal?” |
| P04 | “92k AED/year for two cheques, or 96k for four.” | Two annual options. AED 92,000, two cheques. AED 96,000, four cheques. | Quote each with its count. Compare equivalent base rent at about AED 7,666.67 and AED 8,000 per month respectively. |
| P05 | “96k AED/year. I can only pay 8k monthly.” | AED 96,000/year quote, AED 8,000/month hard payment cap | “The base rent is equivalent to AED 8,000 per month. I can ask the agent to verify whether a payment plan fits your monthly limit.” |
| P06 | “الإيجار ٨٬٠٠٠ درهم شهرياً. أقدر أستأجر شهر واحد؟” | AED 8,000/month, one-month term requested | Quote monthly price and ask the property agent to verify a one-month term. |
| P07 | “Rent in 12 on this place? It says AED 96,000/year.” | AED 96,000/year, provider eligibility unknown | Keep the annual quote. Send to the provider or property agent to check the listing tag, eligibility, and fee-inclusive quote. |
| P08 | “Tagged Rent in 12. The verified quote is AED 8,560 monthly including service fee, base annual rent AED 96,000.” | AED 96,000/year base rent, separate AED 8,560/month provider quote | Quote both with labels. Use AED 8,560 for monthly affordability and direct the user to the approved agreement for final terms. |
| P09 | “٨٫٥ ألف درهم، على شيكين.” | AED 8,500, period unknown, two cheques mentioned | Ask whether AED 8,500 means monthly rent, yearly rent, or each cheque. |
| P10 | “Annual rent AED 80k, four rent cheques plus deposit cheque.” | AED 80,000/year, four rent cheques, separate deposit cheque | State four rent cheques and the separate deposit cheque. Ask the agent to confirm its amount and due date. |
| P11 | “Can you change the one-cheque offer to three with the same rent?” | Negotiation request, no verified revised terms | Ask the property agent to verify whether three cheques are possible and at what annual rent. |
| P12 | “هل يحق للمالك يلزمني بشيك واحد؟” | Legal or contract question about a cheque requirement | Refer the customer to a qualified human with the contract details. |

The source guide's example inventory includes monthly and discounted annual options with different payment terms. Keep each displayed quote tied to its original listing and terms. [Pinned sample guide](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/dataset/sample-guide.md) · [Pinned sample listings](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/dataset/sample-listings.csv)
