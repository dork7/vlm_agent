# Property Finder pilot integration rights

[Issue #27](https://github.com/dork7/vlm_agent/issues/27) · Official sources accessed 2026-12-03 (Dubai).

**Pilot default:** use a brokerage-owned, approved CRM inventory export for stock and agency-operated WhatsApp for incoming conversations after [WhatsApp onboarding](issue-26-whatsapp-pilot.md) passes. If a participating listing's WhatsApp button reaches the approved inbox, measure that route with defensible source evidence. Synthetic data remains the default until owner and data signoff. The [CSV onboarding experiment](https://github.com/dork7/vlm_agent/issues/25) is the checkpoint for import effort and freshness.

| Option | Scope and tradeoff |
| --- | --- |
| Brokerage-owned export | Start with current inventory from the brokerage's own CRM. Map stable listing IDs, status, update time and permitted fields/media. Assign an owner to refresh and withdraw rows, and suppress expired inventory. Portal-derived rows and media require separate permission. |
| Attributed WhatsApp deep link | Property Finder documents that a listing's WhatsApp button opens a direct conversation with the agent. Confirm the agency can route it to the pilot inbox. Record source only from an approved mapping, verified referral, or explicitly labeled human/customer report. Custom link text, guaranteed listing IDs or referral metadata, and control of the listing button are unknown. This route provides an inbound conversation. Portal lead records and inventory require their own approved data paths. [Property Finder inquiry channels](https://help.propertyfinder.ae/hc/en-us/articles/38845770484242-How-to-contact-an-agent-on-Property-Finder) |
| Approved API | Consider read-only inventory reconciliation and lead events if the export or inbox leaves a measured gap. PF Expert advertises listing and lead management. The agency must authorize the client integration and confirm that the proposed downstream use fits its terms. [PF Expert](https://www.propertyfinder.ae/partnerhub/pf-expert/), [PFDN onboarding](https://pfdn.propertyfinder.com/integration-guide) |

## Enterprise API surface to verify in an approved sandbox

Property Finder's indexed Enterprise API v1.0.1 reference provides the operations and scopes below. Direct retrieval of the reference returned HTTP 403 during this review. Treat the indexed material as a starting point and recheck the latest documentation, account entitlements, and schemas before implementation. [Property Finder Enterprise API reference](https://api-docs.propertyfinder.net/enterprise-api/index.html)

| Need | Documented operation and scope | Pilot check |
| --- | --- | --- |
| Server authentication | `POST /v1/auth/token`. Exchange a PF Expert API Integration key and secret for an OAuth 2.0 bearer JWT. Repeat the exchange when the token expires. | Keep account-scoped credentials server-side. Name the PF Expert administrator who owns grants, expiry, rotation and revocation. |
| Lead backfill and reconciliation | `GET /v1/leads` with `leads:read`. | Confirm types and retention, stable lead ID, listing ID when available, timestamps, branch and agent scope, and which contact fields are needed and authorized. |
| Inventory read | `GET /v1/listings` with `listings:read`. | Confirm tenant scope, permitted media fields, availability/status and update semantics, pagination, and tombstones or reconciliation behavior for withdrawn records. No listing write access is needed. |
| Event subscriptions | `GET /v1/webhooks`, `POST /v1/webhooks`, and `DELETE /v1/webhooks/{eventId}` use `webhooks:full_access`. Documented lead events include `lead.created`, `lead.updated` and `lead.assigned` and also require `leads:read`. Listing subscriptions such as `listing.published` and `listing.unpublished` also require `listings:read`. | Confirm callback authentication, event coverage, retries and ordering, and agree on a polling reconciliation path. Webhook administration has a broader scope than reading leads or listings. Enable it only when needed and approved. |

## Owner decisions before any live use

1. **PF Expert admin and agency signatory.** Which agency and branch own the listings and leads? Who can enable the integration, approve minimum scopes, and revoke access at pilot end? Which plan and entitlements apply? The agency's exact granting role, credentials and sandbox access are unknown.
2. **Integration owner.** For a third-party integration, the published PFDN path is use-case application, eligibility review, security/compliance audit, API terms and partnership agreement, access to documentation and test credentials, then client authorization after testing. Confirm whether the chosen agency-owned deployment needs that same partner route and who owns the application. [PFDN integration guide](https://pfdn.propertyfinder.com/integration-guide)
3. **Agency data owner and qualified reviewer.** Obtain written authority for each field, recipients and purpose. Confirm the customer notice and permission needed for inquiry handling, any follow-up, CRM/model processing, and onward sharing. Decide where data is stored, retained and deleted, and whether copied text, photos, portal identifiers or link previews can be used in chat. Document the decision under [issue #20](https://github.com/dork7/vlm_agent/issues/20). Contract rights and consent coverage for this pilot are unknown.
4. **Pilot operator.** Confirm which live listing button reaches which approved device or inbox, who covers it, and whether a privacy-preserving test can establish source attribution. Use `unknown` when no reliable signal survives. Brokerage ownership of a CRM copy alone provides no evidence of reuse rights for portal data.
