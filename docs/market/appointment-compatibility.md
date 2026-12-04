# Appointment compatibility for issue #15

Keep the release calendar, SIP API and Agent Bot engine on `appointments`, using the Bot Appointment model. If the owner-scoped workflow is approved, put its reads, writes and indexes on a separate collection, proposed as `ownerAppointments`. Leave that workflow disabled until the rollout owner approves it. [Issue #15](https://github.com/dork7/vlm_agent/issues/15)

## Source revisions

- The checked-in release at `ef457b2` has one persisted Appointment type in [src/agents/types.ts](../../src/agents/types.ts). The [calendar](../../src/dashboard/properties.ts) reads `scheduledFor`, and the [SIP API](../../src/properties/voice-api.ts) exposes `startsAt` and `status` at the HTTP boundary while storing `scheduledFor` and `state`. The [Agent Bots prototype](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/src/agents/types.ts) already used the Bot fields, with the per-bot index. The deployed revision remains unverified.
- The owner-scoped `src/properties/store.ts` cited in the issue is absent from the release tree. The reviewed copy came from the local pre-release snapshot `3ceebc7fad3b0e1e2f51de1db89f146372385792` (file blob `734272c3d059a241f3c05c0f3d4a4047dd37be43`). Its calendar reads by signed-in user and month, its voice API resolves a user owner, and its store used the same `appointments` name. The mapping below records the schema and indexes from that snapshot.

## Stored fields

| Owner-scoped store | Bot store | Compatibility |
| --- | --- | --- |
| `_id` | `_id` | MongoDB ObjectId identifies a record in its collection. Preserve it in exports and carry the collection identity in any cross-collection reference. |
| `ownerId: ObjectId` | `botId: ObjectId` | User owner and Agent Bot are different entities. The release dashboard follows the shared-admin access model, while the snapshot scopes the calendar to its owner. A cross-model link needs an approved identity and access mapping. |
| `propertyId: ObjectId` | `listingId: ObjectId` | Owner property and Dataset Listing have distinct identities. Any cross-model link needs a verified property-to-Listing association. |
| `propertyName: string` | `listingSummary: string` | Both are historical display snapshots. The owner store copies the property name, while the Bot store creates a Listing summary from unit type and location. |
| `customer: string` | `customer.name: string or null` | The owner string is a display name. Channel and contact identity are separate in the Bot store. |
| `sourceRoom: string` | `customer.channel: string`, `customer.chatId: string` | The snapshot's SIP room corresponds to the release's `sip` channel and room-valued `chatId`. Telegram uses its own channel and chat identity. A room alone carries no Bot or Listing association. |
| `startsAt: Date` | `scheduledFor: Date` | The same BSON date instant can be displayed in each calendar's timezone. In the release SIP API, the JSON field `startsAt` is an ISO string. |
| `status` | `state` | Three values share names. The workflows and their remaining values differ, as shown below. |
| `createdAt: Date` | `createdAt: Date` | Preserve the creation instant. |
| No fields | `agentNotifiedAt: Date or null`, `locationPromptMessageId: number or null`, `decidedAt: Date or null`, `locationSharedAt: Date or null` | The snapshot records no notification, prompt or transition history. Preserve Bot-side history and keep unknown times unknown. |
| No fields | Optional `requestIds: string[]` and `delivery` | Preserve inbound replay identifiers and message delivery history on Bot records. The owner store deduplicates by owner, SIP room, property and time. |

## States and transitions

| Owner status | Bot state | Compatibility |
| --- | --- | --- |
| `requested` | `requested` | Both await a decision. Both allow confirmation or decline, and the owner store also allows cancellation. |
| `confirmed` | `confirmed` | Owner confirmation can lead to cancellation. Bot confirmation can lead to `location-shared` through Telegram. The release SIP dashboard offers confirm and decline for requested records. |
| `declined` | `declined` | Terminal in both workflows. |
| `cancelled` | — | Terminal owner status for a request or confirmed booking. Keep it distinct from decline. |
| — | `location-shared` | Terminal Bot state after a confirmed Telegram appointment has had its location sent. Preserve the state and its history. |

## Indexes and rollout

- The Bot store installs non-unique indexes on `{ botId: 1, state: 1, createdAt: -1 }` and `{ scheduledFor: 1 }`. Its SIP index requires a unique Bot, Listing, channel, chat and viewing time across all SIP states. `active_appointment_unique` enforces the same logical key for string-valued channels in `requested`, `confirmed` or `location-shared`. `appointment_inbound_booking_unique` also includes the inbound request ID and applies when `requestIds` has a string, including on declined bookings. Startup creates the replacement before removing `appointment_inbound_request_unique`, which applies across Listings and viewing times in the same Bot, channel and chat. An intact owner document falls outside the three partial indexes and the release calendar's `scheduledFor` range. A combined calendar or hybrid record needs its own access and read/write design. [MongoDB partial indexes](https://www.mongodb.com/docs/manual/core/index-partial/)
- The snapshot installs a non-unique month index `{ ownerId: 1, startsAt: 1 }` and a unique request index `{ ownerId: 1, sourceRoom: 1, propertyId: 1, startsAt: 1 }`. On a shared collection, all Bot records produce the same all-null index key. Building the index fails with multiple Bot records, and a preinstalled index rejects a second Bot record. On `ownerAppointments`, both owner indexes can retain their original definitions and the request key prevents duplicate owner bookings within that collection. Deduplication across workflows requires a separate identity decision. [MongoDB unique indexes](https://www.mongodb.com/docs/manual/core/index-unique/)
- Before enabling any owner rollout, the rollout owner should verify which writers and indexes exist on the target and whether there are owner records in `appointments`. If the old unfiltered owner index exists there, pause the rollout for an approved remediation. Deploy an owner implementation that binds exclusively to `ownerAppointments` and installs its indexes there before enabling it. Keep one writer per workflow. The default requires no backfill, aliases, dual writes or shared index changes. If existing owner records need to be made live, approve a separate copy and reconciliation plan before enabling owner writes and keep the source records until rollback and retention are settled.
- To roll back a future isolated owner rollout, disable its routes and workers, drain in-flight requests and restore release routing to the current calendar and engine. Keep `ownerAppointments` and its indexes intact so accepted owner bookings remain available for recovery or re-enable. Do not revert to a build that opens the owner store on `appointments`. If owner records were copied after separate approval, retain the source and destination and reconcile writes accepted after the cutover before handing ownership back to another writer.

## Repository evidence

The [focused MongoDB test](../../test/agents/appointment-compatibility.test.ts) seeds two owner records, a SIP request and a Telegram record in `appointments`, installs the former replay index and runs the real release initializer twice. It checks the calendar range, Bot state lookup and SIP mutation guard query, verifies SIP and Telegram uniqueness, and verifies that a single inbound message can book two different Listings. It exercises both orders of the shared-collection conflict and checks that `ownerAppointments` can enforce the original owner request key. The property-workspace, engine and Telegram suites cover the release entry points. These fixtures establish the compatibility decision for the checked-in release and the historical snapshot.

## Deployment evidence still needed

Obtain a dated, redacted inventory from the deployment owner before enabling any owner-scoped writer or planning a data copy:

- The deployed commit or image digest and running instances for the calendar/web service, Agent Bot workers and SIP worker/API in each target environment. Include enabled routes and channels, release routing to the SIP API, the database and collection namespace each reader and writer uses, whether any deployed or rollback build opens the historical owner store on `appointments`, and who can disable and drain each writer.
- The target MongoDB server version, feature compatibility version and topology, including collection shard keys where applicable. For both namespaces, capture collection existence, validators, and index names, key patterns, uniqueness and partial filters. Check for the old owner month and unique request indexes on `appointments` and for both generations of the Bot replay index.
- Aggregate counts by intact Bot, intact owner, hybrid and unrecognized shape in both namespaces, with counts by state/status and Bot channel. Obtain duplicate-group counts for the owner key, the SIP key across all SIP states, the Bot key in active states, and the Bot key plus each string inbound request ID. Bot and owner keys should be evaluated within their respective shapes. To assess a legacy unfiltered owner index, also count documents missing all four owner key fields and check for other colliding keys across the entire collection. Report counts and schema metadata with customer contents and credentials omitted.

The deployment owner still needs to decide whether the owner-scoped workflow should ship, who may see and change its appointments, whether historical owner records require a copy and reconciliation, and whether the same booking can ever be submitted through both workflows. A combined calendar or transfer also needs an explicit User–Agent Bot and Property–Listing association and decisions about cancellation and location history. The release calendar remains the default.
