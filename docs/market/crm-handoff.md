# CRM handoff contract (#29)

**Provisional v1 choice: operator-acknowledged CSV.** The restricted CSV queue and simulated CRM adapter below are synthetic designs. All identifiers are fictional. Evidence is limited to a read-only review of public documentation on 2026-12-03 and the fixtures below.

| Representative system | Evidence | Destination details to verify |
| --- | --- | --- |
| Close | Ante Digital describes one Strada broker's Close workflow. Close documents a Lead API. [Case study](https://antedigital.com/case-studies/aidan-doyle) · [Lead API](https://developer.close.com/api/resources/leads) | Tenant schema, lease/viewing model, user mapping, allowed test organization, access scopes and deduplication guarantees are unknown. |
| PropSpace | Broker plans advertise lead management, assignment, pooling and portal publishing. [Broker plans](https://www.propspace.com/pricing) | Supported lead import schema, writable fields, public write interface and sandbox access are unknown. |
| RabetCRM | Vendor describes lead routing and viewing tracking. [UAE product guide](https://rabetcrm.com/en/brochure/ae) · [Viewing tracking](https://rabetcrm.com/en/features/viewing-tracking) | Supported import schema, writable viewing object, API/webhook behavior and sandbox access are unknown. |

A **HubSpot developer test account** is an untested sandbox candidate outside the required representative set of Close, PropSpace and RabetCRM. An allowed sandbox comparison has yet to be run. Vendor docs describe test accounts and a batch upsert by a unique property. A disposable deal per synthetic viewing would require a test pipeline, a unique `vlm_viewing_ref` property and provisioned custom fields. Actual tenant permission, field limits, object and owner mapping, and account access are pending. [Developer test accounts](https://developers.hubspot.com/developer-platform-basics) · [Object upsert reference](https://developers.hubspot.com/docs/api-reference/legacy/crm/objects/objects/batch/upsert-objects)

| Meaning | Canonical CSV / JSON key | Validation and proposed test-account mapping |
| --- | --- | --- |
| Customer reference | `customer_ref` | Required opaque office-scoped ID, e.g. `cust-syn-071`; deal property `vlm_customer_ref`. |
| External listing ID | `external_listing_id` | Required source-qualified string, e.g. `stock:DXB-042`; deal property `vlm_external_listing_id`. Preserve leading zeros. |
| Inquiry source | `inquiry_source` | Required enum `portal`, `whatsapp`, `telegram`, `phone`, `other`; preserve initial attribution on updates. Map to `vlm_inquiry_source`. |
| Agent | `agent_ref` | Required assigned agent from approved office roster; unresolved ownership stays in manual review. Map to `vlm_agent_ref`; CRM owner assignment requires a verified mapping. |
| Consent reference | `consent_ref` | Required opaque link to separately controlled, current authorization for this export; missing, revoked or out of scope blocks export. Map to `vlm_consent_ref`. |
| Viewing status | `viewing_status` | Required enum `requested`, `confirmed`, `declined`, `cancelled`, `attended`, `no_show`, `unknown`. Carry `unknown` into manual review. Confirmed requires authoritative broker action. Keep location delivery out of the handoff. Map to `vlm_viewing_status`. |
| Record identity and order | `schema_version`, `office_ref`, `viewing_ref`, `revision` | Required. Key by office plus viewing; use composite `vlm_viewing_ref`, retain highest applied revision in `vlm_revision`. |

One UTF-8 CSV row per viewing revision. Preserve fields as text in the import preview and reject values outside approved ID or enum formats, including spreadsheet formulas. Exclude contact details, raw chat, private pins and credentials. Use a restricted queue and record operator acknowledgement plus destination record ID for each row. Compare the exact same fields and revisions in both lanes.

The referenced Agent Bots stores `requested`, `confirmed`, `declined` and `location-shared`. For this exercise `location-shared` maps to `confirmed` only when the prior broker decision is verifiable. Cancellation and attendance require separate authoritative evidence. "Keep location delivery out of the handoff" means no pin, address or delivery detail is exported, and location delivery never turns a viewing `confirmed` on its own. The location share still counts as its own revision, with the status the broker's decision allows. That revision carries no location data, and dropping it would lower the revision numbers of viewings already exported, which the receiver would treat as stale (#80). [Agent Bots spec](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/.scratch/realestate-agent-bots/spec.md)

```csv
schema_version,office_ref,viewing_ref,revision,customer_ref,external_listing_id,inquiry_source,agent_ref,consent_ref,viewing_status
1,office-syn-a,view-syn-007,2,cust-syn-071,stock:DXB-042,portal,agent-syn-02,consent-syn-071,confirmed
```

Synthetic adapter request and receipt. These describe an internal fixture, with no deployed endpoint or vendor payload.

```json
{
  "schema_version": 1,
  "office_ref": "office-syn-a",
  "viewing_ref": "view-syn-007",
  "revision": 2,
  "customer_ref": "cust-syn-071",
  "external_listing_id": "stock:DXB-042",
  "inquiry_source": "portal",
  "agent_ref": "agent-syn-02",
  "consent_ref": "consent-syn-071",
  "viewing_status": "confirmed"
}
```

```json
{
  "office_ref": "office-syn-a",
  "viewing_ref": "view-syn-007",
  "applied_revision": 2,
  "outcome": "applied",
  "destination_record_ref": "synthetic-crm-810",
  "retryable": false
}
```

Run the first row, a same-revision replay, a conflicting payload at the same revision, a stale requested revision, a row missing consent and a simulated lost receipt after a write. Expect one record, an unchanged replay receipt, manual review for the conflict, no regression on stale input, zero writes for missing consent, and a lookup by unique viewing key before retrying the uncertain write. A transport acknowledgement or batch success alone is insufficient: reconcile the specific record and revision before closing the handoff. Any concurrent writes or uncertain ordering need a single writer or verified revision protection.

Validate that the provisional CSV choice preserves all six fields and fits the desk's turnaround. Evaluate a test-account API only after owner approval and isolated access. Advance only if both lanes produce zero duplicate or unauthorized records, stale events never regress a viewing, and API trials reduce median operator time versus CSV across the same fixture runs. Confirm the chosen brokerage's real CRM system of record, permitted integration, reversible test writes and audit owner before proposing live use.
