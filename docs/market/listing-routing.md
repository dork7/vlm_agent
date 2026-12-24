# Listing-owner routing exercise (#34)

**Synthetic tabletop.** Agents, listings, schedules and deadlines are fictional. The roster outcomes are scripted expectations, replayed deterministically below. Buyer validation is pending. The referenced Agent Bots spec links one Property Agent to each bot. Property Finder publishes responsiveness criteria and RabetCRM advertises timed reassignments. These sources give context for the exercise. [Agent Bots spec](https://github.com/dork7/vlm_agent/blob/3c1cd7f187f4117f079182638f40bed5c906a318/.scratch/realestate-agent-bots/spec.md) · [SuperAgent criteria](https://www.propertyfinder.ae/partnerhub/super-agent/) · [RabetCRM UAE guide](https://rabetcrm.com/en/brochure/ae)

| Roster and input (Dubai time) | Listing owner | Named fallback and unavailable agent | Office queue | Owner routing with timed escalation |
| --- | --- | --- | --- | --- |
| A · Marina desk · `MAR-042`, 10:00 | A1 Mira, available and accepts at 10:01 | A2 Sami, desk lead on duty. A3 Noor is off shift. | A2 takes queue at 10:02, checks if A1 must host. | A1 takes ownership at 10:01. Suppress fallback notification. |
| B · Hills desk · `HIL-019`, 13:00 | B1 Noor, unavailable today | B2 Dana, authorized acting host and queue lead. B1 is excluded until next shift. | B2 claims from desk queue at 13:02. | Route immediately to B2, who accepts at 13:01. B1's stale acceptance is ignored. |
| C · JVC desk · `JVC-088`, 17:58 | C1 Tariq, marked on duty but silent | C2 Hana covers after 18:00. C3 Rami is unavailable. C4 Amal owns the escalation queue. | C4 receives and records the next action at 18:01. | Offer to C1, expire at 18:00, offer to C2. At 18:03 no acceptance, escalate to C4, who accepts at 18:04. |

Use direct owner routing without time boxes as a third comparison. A reaches A1 at 10:01, B goes directly to B2 at 13:01 because the owner is known absent, and C stays pending without acknowledgement until someone manually intervenes.

For timed owner routing, send only one active offer per inquiry. Start the 2-minute owner clock at assignment. For an unavailable, unverified or unmapped owner, go to an authorized fallback immediately. Allow that fallback 3 minutes, then send to the named duty manager or supervised queue. If no authorized person accepts, keep awaiting manual triage and keep the viewing pending. An acceptance assigns the inquiry only. Viewing confirmation and any later location share still require explicit authorized actions. A late, superseded or duplicate acceptance must leave the current owner and status unchanged.

Replay all three policies for each roster, plus a second copy of C's owner acceptance arriving at 18:04, an unknown listing ID, and B with B2 also unavailable. Record route sequence, first human acknowledgement time, wrong assignments, duplicates, manual checks and unowned time. A queue reduces roster upkeep and can absorb unknown owners but adds a lookup for restricted listings. Listing-owner routing favors listing knowledge, with more dependency on accurate shifts, permissions, owner mapping and clear expiries. Compare results using the same scripted timings and preserve any differences in assignment and hosting authority.

In a future authorized buyer session, ask who owns leads and hosting rights, which listing and shift record wins, who covers leave and after-hours, which timer starts on notification failure, and whether CRM assignment should override a bot. Record the named fallback, backup hours, escalation manager and who can confirm each listing. Buyer routing rules and coverage are unverified. Require recorded approval of a named fallback and confirmation authority before enabling a multi-agent pilot.

## Deterministic replay (#74)

`npm run replay:routing` replays all three policies on the rosters above with a fake clock ([simulator](../../src/market/routing-replay.ts), [tests](../../test/market/routing-replay.test.ts)). It is a simulation only. Production routing still links one Property Agent to each bot.

Replay assumptions. An agent who answers a direct offer does so 1 minute after it. A queue lead claims from the desk queue 2 minutes after arrival at the Marina and Hills desks and 3 minutes after at the JVC desk. C1 and C2 stay silent. B1 sends a stale acceptance at 13:03. The C duplicate is a second copy of C4's acceptance at 18:04. The unknown listing is `MAR-999` at the Marina desk. The window is 10 minutes, so a pending inquiry shows 10+ minutes unowned. A manual check is counted when the inquiry is still pending, or when the assignee is not an authorized host for the listing and must look up who can host. Late, stale or unoffered acceptances are counted as ignored. A wrong assignment would be an assignment to an unavailable or unauthorized agent.

| Case | Policy | Route sequence | First ack | Wrong | Duplicates | Ignored late or stale | Manual checks | Unowned time |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A · MAR-042, 10:00 | Office queue | 10:00 Marina desk queue → 10:02 A2 claimed | 10:02 | 0 | 0 | 0 | 1 | 2 min |
| A · MAR-042, 10:00 | Direct owner | 10:00 offer A1 → 10:01 A1 accepted | 10:01 | 0 | 0 | 0 | 0 | 1 min |
| A · MAR-042, 10:00 | Owner with timed escalation | 10:00 offer A1 (2m) → 10:01 A1 accepted | 10:01 | 0 | 0 | 0 | 0 | 1 min |
| B · HIL-019, 13:00 | Office queue | 13:00 Hills desk queue → 13:02 B2 claimed → 13:03 B1 late acceptance ignored (B1 excluded until next shift) | 13:02 | 0 | 0 | 1 | 0 | 2 min |
| B · HIL-019, 13:00 | Direct owner | 13:00 B1 known absent → 13:00 offer B2 → 13:01 B2 accepted → 13:03 B1 late acceptance ignored (B1 excluded until next shift) | 13:01 | 0 | 0 | 1 | 0 | 1 min |
| B · HIL-019, 13:00 | Owner with timed escalation | 13:00 owner B1 unavailable → 13:00 offer B2 (3m) → 13:01 B2 accepted → 13:03 B1 late acceptance ignored (B1 excluded until next shift) | 13:01 | 0 | 0 | 1 | 0 | 1 min |
| C · JVC-088, 17:58 | Office queue | 17:58 JVC desk queue → 18:01 C4 claimed | 18:01 | 0 | 0 | 0 | 1 | 3 min |
| C · JVC-088, 17:58 | Direct owner | 17:58 offer C1 → 18:08 still pending, needs manual intervention | none | 0 | 0 | 0 | 1 | 10+ min (pending) |
| C · JVC-088, 17:58 | Owner with timed escalation | 17:58 offer C1 (2m) → 18:00 C1 expired → 18:00 offer C2 (3m) → 18:03 C2 expired → 18:03 escalate to duty C4 → 18:04 C4 accepted | 18:04 | 0 | 0 | 0 | 1 | 6 min |
| C + duplicate acceptance at 18:04 | Office queue | 17:58 JVC desk queue → 18:01 C4 claimed → 18:04 C4 duplicate acceptance ignored | 18:01 | 0 | 1 | 0 | 1 | 3 min |
| C + duplicate acceptance at 18:04 | Direct owner | 17:58 offer C1 → 18:04 C4 acceptance ignored (second copy of C4's acceptance) → 18:08 still pending, needs manual intervention | none | 0 | 0 | 1 | 1 | 10+ min (pending) |
| C + duplicate acceptance at 18:04 | Owner with timed escalation | 17:58 offer C1 (2m) → 18:00 C1 expired → 18:00 offer C2 (3m) → 18:03 C2 expired → 18:03 escalate to duty C4 → 18:04 C4 accepted → 18:04 C4 duplicate acceptance ignored | 18:04 | 0 | 1 | 0 | 1 | 6 min |
| A · unknown MAR-999, 10:00 | Office queue | 10:00 Marina desk queue → 10:02 A2 claimed | 10:02 | 0 | 0 | 0 | 1 | 2 min |
| A · unknown MAR-999, 10:00 | Direct owner | 10:00 awaiting manual triage (unknown listing MAR-999) | none | 0 | 0 | 0 | 1 | 10+ min (pending) |
| A · unknown MAR-999, 10:00 | Owner with timed escalation | 10:00 unmapped listing MAR-999 → 10:00 offer A2 (3m) → 10:01 A2 accepted | 10:01 | 0 | 0 | 0 | 1 | 1 min |
| B with B2 also unavailable | Office queue | 13:00 Hills desk queue → 13:00 awaiting manual triage (no queue lead on duty) → 13:03 B1 acceptance ignored (B1 excluded until next shift) | none | 0 | 0 | 1 | 1 | 10+ min (pending) |
| B with B2 also unavailable | Direct owner | 13:00 B1 known absent → 13:00 awaiting manual triage (owner and fallback unavailable) → 13:03 B1 acceptance ignored (B1 excluded until next shift) | none | 0 | 0 | 1 | 1 | 10+ min (pending) |
| B with B2 also unavailable | Owner with timed escalation | 13:00 owner B1 unavailable → 13:00 fallback B2 unavailable → 13:00 awaiting manual triage (no authorized person available) → 13:03 B1 acceptance ignored (B1 excluded until next shift) | none | 0 | 0 | 1 | 1 | 10+ min (pending) |

The replay matches the scripted expectations in the first table. Owner routing acknowledges A and B one minute sooner than the queue and needs no hosting lookup. The queue acknowledges C three minutes sooner than timed escalation, but C4 still has to find a host. Direct owner routing leaves C and the unknown listing pending. Timed escalation routes the unknown listing to the named fallback at once. When B2 is also unavailable, all three policies leave the inquiry pending for manual triage. No policy produced a wrong assignment, and every duplicate or stale acceptance left the owner and status unchanged.
