# Madmoun review for listing replies and cards

[Issue #36](https://github.com/dork7/vlm_agent/issues/36) · Official sources accessed 2026-12-03 (Dubai).

**Interim default recorded by the implementing agent on 2026-12-03 (pending pilot-owner confirmation).** Internal synthetic review only. Live listing replies, cards, links and media are on hold. The pilot owner must obtain written qualified local review and record approval for each surface before enabling it. Reviewer, brokerage approver and live permit evidence are pending.

**Pilot owner** ______ · **Confirmed on** ______

## DLD evidence

- DLD's April 2023 Madmoun announcement says Trakheesi issues a QR code for real-estate advertisement permits. The announcement expressly discusses print and audiovisual advertisements and explains how scanning verifies ad details. [DLD Madmoun announcement](https://dubailand.gov.ae/en/news-media/dubai-land-department-provides-madmoun-service-to-verify-validity-of-real-estate-ads-via-qr-codes/)
- DLD's ad permit service lists categories including electronic, SMS and printed ads. For brokers, it lists a property-owner marketing contract for specified permit types including online advertisements. DLD also documents a verification service for issued permits and has published enforcement against misleading or noncompliant ads. [DLD Real Estate Ad Permit](https://dubailand.gov.ae/en/eservices/real-estate-ad-permit/), [DLD Verify License and Permits](https://dubailand.gov.ae/en/eservices/validate-real-estate-licenses-and-permits/), [DLD enforcement notice](https://dubailand.gov.ae/en/news-media/dld-fines-30-real-estate-companies-for-failing-to-comply-with-the-terms-and-conditions-specified-in-real-estate-advertisements/)
- The applicability and display requirements for a private reply, a bare link, generated link previews, photos, forwarded messages, and automated follow-ups remain unknown for the proposed flows. Qualified review must map the current DLD/RERA rules and permit terms to each exact surface.

## Examples for review

Use synthetic records in review. Both examples reference fixture `SYN-LST-036`, sourced from the fictional brokerage's CRM inventory. For the example, assume the inventory record is current, approved for the relevant surface, and its facts match the official permit verification. `SYN-PERMIT-036` is a placeholder and there is no live QR. In production the evidence record must point to the agency source and official permit check.

### Private reply to an incoming inquiry

> The brokerage's current listing record shows a two-bedroom in Dubai Marina at AED 145,000 per year. Listing reference SYN-LST-036. Permit reference SYN-PERMIT-036. I can ask the listing agent to confirm availability and Thursday's viewing time.

Reviewer to approve the actual wording, whether to include a permit number, official verification link or QR, and whether approvals differ for text, images and previews.

### Public ad card

> Example Brokerage · Two-bedroom for rent in Dubai Marina
>
> AED 145,000 per year · Listing SYN-LST-036
>
> Advertising permit SYN-PERMIT-036 · Placement for official Madmoun QR

Reviewer to confirm public ad category, required fields, official asset placement, size and scannability after rendering. The published design must use the agency's verified details and official QR if required for that surface.

## Review and release checklist

- [ ] **Pilot owner** supplies exact samples for one-to-one inbound reply, automated match, follow-up/template, bare and previewed links, photos/video, forwardable cards, WhatsApp broadcast/status and public web/portal ads. Obtain a qualified Dubai real-estate regulatory/legal review of which permit and QR rules apply, required wording and display, and restrictions on redistribution or media. Record allowed and blocked surfaces individually.
- [ ] **Agency compliance and listing owner** confirm the advertiser/license identity, property owner mandate or applicable marketing contract, listing/media usage rights, and permit scope for each approved surface. Verify the permit via DLD, compare the property and licensed advertiser, price and facts where available, and check the current status and expiry. Store source ID, last checked time, permit reference, official QR/verification reference if applicable, and evidence owner. Use approved media and wording only. [DLD permit service](https://dubailand.gov.ae/en/eservices/real-estate-ad-permit/), [DLD verification](https://dubailand.gov.ae/en/eservices/validate-real-estate-licenses-and-permits/)
- [ ] **Product owner** requires current inventory and approved evidence before send or publication. If the listing is stale, withdrawn, mismatched, has missing permission, or cannot be verified, suppress the listing output and send the inquiry to the agency agent without a promise of availability. Define rechecks and takedown ownership and follow the retention decision. [Listing freshness issue #18](https://github.com/dork7/vlm_agent/issues/18), [Data signoff issue #20](https://github.com/dork7/vlm_agent/issues/20)
- [ ] **Pilot owner and reviewer** sign a dated go/no-go per surface with reviewer and approver names, listing and permit evidence, copies of approved wording and media, any conditions, and next review date. Update the prototype allowlist only for signed-off surfaces. Keep the interim default in effect while any of those fields remain pending.
