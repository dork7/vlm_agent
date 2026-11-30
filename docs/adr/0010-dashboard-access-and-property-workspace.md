# Dashboard access and the property workspace

The dashboard originally opened as the first administrator to support the single-user loopback workflow. Non-loopback bindings now require HTTP Basic authentication. A reverse proxy that exposes a loopback binding must set `DASHBOARD_REQUIRE_LOGIN=true` and terminate HTTPS. Development preview remains available for legacy pages on loopback. Talk and every property operation require explicit credentials on any binding. Dashboard and Agent Bot POSTs reject cross-origin browser requests.

An installation has one shared agency inventory. Dashboard administrators operate its datasets, bots and customer calendar. Telegram decisions remain scoped to the linked Property Agent and that bot. The phone worker can search and request an Appointment for one configured Agent Bot through an authenticated service route. Phone decisions happen in the workspace.

Both channels use `appointments`, keyed by `botId` and `listingId`, with `scheduledFor` stored as an instant and `state` carrying the existing workflow. Phone requests use `customer.channel = "sip"` and a room-scoped deduplication key. Existing Telegram documents need no rewrite. The calendar groups instants in the signed-in operator's IANA timezone. Statuses are visible for both channels and location relay belongs to Telegram.
